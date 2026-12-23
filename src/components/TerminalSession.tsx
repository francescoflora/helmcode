import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { memo, useEffect, useRef, useState } from "react";

import { openTerminalLink } from "../lib/opener";
import { decodePtyData, onSessionData, onSessionExit } from "../lib/ptyEvents";
import { api } from "../lib/tauri";
import { createTerminalLinkHandler, createTerminalLinkProvider } from "../lib/terminalLinks";
import { createTerminalTransport } from "../lib/terminalTransport";
import { currentTerminalTheme, terminalFont } from "../terminalTheme";
import type { TerminalTab } from "../types";
import { AgentLoading } from "./AgentLoading";

type Props = {
  tab: TerminalTab;
  active: boolean;
  onExit: (id: string) => void;
  onNotify?: (message: string) => void;
};

export const TerminalSession = memo(function TerminalSession({ tab, active, onExit, onNotify }: Props) {
  const [loading, setLoading] = useState(tab.kind === "agent");
  const hostRef = useRef<HTMLDivElement | null>(null);
  const applySizeRef = useRef<((focus: boolean) => boolean) | null>(null);
  const onExitRef = useRef(onExit);
  const onNotifyRef = useRef(onNotify);
  const activeRef = useRef(active);
  activeRef.current = active;
  onExitRef.current = onExit;
  onNotifyRef.current = onNotify;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let tooltip: HTMLDivElement | null = null;
    let tooltipTarget: HTMLSpanElement | null = null;
    const hideLinkTooltip = () => {
      if (tooltip) tooltip.hidden = true;
    };
    const showLinkTooltip = (event: MouseEvent, target: string) => {
      const container = term.element;
      if (!container || !tooltip || !tooltipTarget) return;
      tooltipTarget.textContent = target;
      tooltip.hidden = false;
      const bounds = container.getBoundingClientRect();
      const tipBounds = tooltip.getBoundingClientRect();
      const margin = 8;
      const maxLeft = Math.max(margin, bounds.width - tipBounds.width - margin);
      const left = Math.min(Math.max(margin, event.clientX - bounds.left), maxLeft);
      const aboveTop = event.clientY - bounds.top - tipBounds.height - 12;
      const belowTop = event.clientY - bounds.top + 18;
      const maxTop = Math.max(margin, bounds.height - tipBounds.height - margin);
      const top = aboveTop >= margin ? aboveTop : Math.min(belowTop, maxTop);
      tooltip.style.left = `${Math.round(left)}px`;
      tooltip.style.top = `${Math.round(top)}px`;
    };
    const activateLink = (target: string) => {
      hideLinkTooltip();
      void openTerminalLink(target).catch((error: unknown) => {
        onNotifyRef.current?.(String(error));
      });
    };

    const term = new Terminal({
      theme: currentTerminalTheme(),
      fontFamily: terminalFont,
      fontSize: 14,
      fontWeight: "normal",
      fontWeightBold: "bold",
      lineHeight: 1,
      letterSpacing: 0,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      convertEol: false,
    });
    term.options.linkHandler = createTerminalLinkHandler(term, {
      onActivate: activateLink,
      onHover: showLinkTooltip,
      onLeave: hideLinkTooltip,
    });
    const linkProviderSubscription = term.registerLinkProvider(
      createTerminalLinkProvider(term, {
        onActivate: activateLink,
        onHover: showLinkTooltip,
        onLeave: hideLinkTooltip,
      }),
    );
    const fit = new FitAddon();
    term.loadAddon(fit);

    try {
      const unicode = new Unicode11Addon();
      term.loadAddon(unicode);
      term.unicode.activeVersion = "11";
    } catch {
      /* fallback Unicode di default di xterm */
    }

    term.open(host);
    if (term.element) {
      tooltip = document.createElement("div");
      tooltip.className = "xterm-hover terminal-link-tooltip";
      tooltip.hidden = true;
      tooltipTarget = document.createElement("span");
      tooltipTarget.className = "terminal-link-tooltip-target";
      const hint = document.createElement("span");
      hint.className = "terminal-link-tooltip-hint";
      hint.textContent = "Ctrl + click per aprire";
      tooltip.append(tooltipTarget, hint);
      term.element.appendChild(tooltip);
    }
    const scrollSubscription = term.onScroll(hideLinkTooltip);
    host.addEventListener("mousedown", hideLinkTooltip);
    host.addEventListener("mouseleave", hideLinkTooltip);
    window.addEventListener("blur", hideLinkTooltip);
    // Right click belongs to the running program (opencode and other TUIs draw
    // their own context menu); never let the WebView show its host menu here.
    const suppressContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    host.addEventListener("contextmenu", suppressContextMenu, true);
    // xterm turns Ctrl+V into ^V and cancels the browser event; let the native
    // paste reach its hidden textarea instead.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type === "keydown" && event.ctrlKey && !event.altKey && !event.metaKey && event.code === "KeyV") return false;
      return true;
    });
    // Update only the renderer palette. Keep the PTY, scrollback and input focus intact.
    const updateTheme = () => { term.options.theme = currentTerminalTheme(); };
    window.addEventListener("helmcode-theme-changed", updateTheme);
    const transport = createTerminalTransport(
      (data) => api.ptyWrite(tab.id, data),
      (rows, cols) => api.ptyResize(tab.id, rows, cols),
    );

    let webgl: WebglAddon | null = null;
    const releaseWebgl = () => {
      if (!webgl) return;
      const addon = webgl;
      webgl = null;
      try {
        addon.dispose();
      } catch {
        /* noop */
      }
    };

    const loadWebgl = () => {
      if (webgl || !host) return;
      if (typeof WebGL2RenderingContext === "undefined") return;
      if (host.clientWidth < 20 || host.clientHeight < 20) return;
      let addon: WebglAddon;
      try {
        addon = new WebglAddon();
      } catch {
        return;
      }
      webgl = addon;
      addon.onContextLoss(() => {
        if (webgl !== addon) return;
        webgl = null;
        try {
          addon.dispose();
        } catch {
          /* noop */
        }
      });
      try {
        term.loadAddon(addon);
      } catch {
        releaseWebgl();
      }
    };

    let disposed = false;
    let exited = false;
    let waitingForOutput = tab.kind === "agent";
    setLoading(waitingForOutput);

    // ConPTY sends setup/ANSI sequences before the agent draws any interface.
    // Wait for parsed, visible content rather than the creation of the process,
    // and dispose the listener immediately once ready.
    let readySubscription: { dispose(): void } | null = null;
    if (waitingForOutput) {
      readySubscription = term.onWriteParsed(() => {
        if (disposed || !waitingForOutput) return;
        const buffer = term.buffer.active;
        for (let row = 0; row < term.rows; row++) {
          if (buffer.getLine(buffer.baseY + row)?.translateToString(true).trim()) {
            waitingForOutput = false;
            readySubscription?.dispose();
            readySubscription = null;
            setLoading(false);
            if (activeRef.current) term.focus();
            break;
          }
        }
      });
    }

    const applySize = (focus: boolean) => {
      if (disposed) return false;
      if (host.clientWidth < 20 || host.clientHeight < 20) return false;
      try {
        fit.fit();
        transport.resize(term.rows, term.cols);
        if (focus && activeRef.current && !waitingForOutput) term.focus();
        return true;
      } catch {
        return false;
      }
    };
    applySizeRef.current = applySize;

    if (!applySize(false)) {
      try {
        term.resize(120, 30);
      } catch {
        /* xterm verrà ridimensionato quando il pannello sarà visibile */
      }
    }
    loadWebgl();

    const dataSubscription = term.onData((data) => {
      if (disposed) return;
      transport.write(data);
    });
    let resizeFrame = 0;
    const observer = new ResizeObserver(() => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        applySize(false);
        loadWebgl();
      });
    });
    observer.observe(host);

    let dprMedia: MediaQueryList | null = null;
    const handleDprChange = () => {
      applySize(false);
      loadWebgl();
      try {
        term.clearTextureAtlas();
      } catch {
        /* noop */
      }
      term.refresh(0, term.rows - 1);
      watchDpr();
    };
    const watchDpr = () => {
      if (dprMedia) {
        dprMedia.removeEventListener("change", handleDprChange);
      }
      dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprMedia.addEventListener("change", handleDprChange);
    };
    watchDpr();

    const unlisteners: Array<() => void> = [];
    const timers: number[] = [];
    const releaseEvents = () => unlisteners.splice(0).forEach((unlisten) => unlisten());

    void (async () => {
      try {
        const dataListener = await onSessionData(tab.id, (payload) => {
          if (disposed || exited) return;
          term.write(decodePtyData(payload.data));
        });
        if (disposed) { dataListener(); return; }
        unlisteners.push(dataListener);
        const exitListener = await onSessionExit(tab.id, () => {
          if (disposed || exited) return;
          exited = true;
          transport.dispose();
          waitingForOutput = false;
          setLoading(false);
          term.write("\r\n\x1b[38;5;244m[processo terminato]\x1b[0m\r\n");
          releaseEvents();
          onExitRef.current(tab.id);
        });
        if (disposed || exited) {
          exitListener();
          return;
        }
        unlisteners.push(exitListener);

        const rows = term.rows;
        const cols = term.cols;
        await api.ptyCreate(tab.id, rows, cols, tab.agent ?? null);
        if (disposed) {
          void api.ptyClose(tab.id).catch(() => undefined);
          return;
        }
        if (exited) return;
        transport.start(rows, cols);

        const delay = 100;
        timers.push(
          window.setTimeout(() => {
            if (disposed) return;
            if (tab.kind === "task" && tab.command) {
              transport.write(`\r${tab.command}\r`);
            } else if (tab.kind === "shell") {
              transport.write(" \b");
            }
          }, delay),
        );

        if (activeRef.current) {
          timers.push(window.setTimeout(() => applySize(true), 80));
        }
      } catch (error) {
        transport.dispose();
        releaseEvents();
        if (!disposed) {
          exited = true;
          waitingForOutput = false;
          setLoading(false);
          term.write(`\r\n\x1b[31m[errore terminale: ${String(error)}]\x1b[0m\r\n`);
          onExitRef.current(tab.id);
        }
      }
    })();

    return () => {
      disposed = true;
      window.removeEventListener("helmcode-theme-changed", updateTheme);
      window.removeEventListener("blur", hideLinkTooltip);
      host.removeEventListener("mousedown", hideLinkTooltip);
      host.removeEventListener("mouseleave", hideLinkTooltip);
      host.removeEventListener("contextmenu", suppressContextMenu, true);
      tooltip?.remove();
      tooltip = null;
      tooltipTarget = null;
      transport.dispose();
      timers.forEach((timer) => window.clearTimeout(timer));
      releaseEvents();
      dataSubscription.dispose();
      readySubscription?.dispose();
      readySubscription = null;
      scrollSubscription.dispose();
      linkProviderSubscription.dispose();
      observer.disconnect();
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      dprMedia?.removeEventListener("change", handleDprChange);
      releaseWebgl();
      void api.ptyClose(tab.id).catch(() => undefined);
      term.dispose();
      applySizeRef.current = null;
    };
  }, [tab.id]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => {
      applySizeRef.current?.(true);
    }, 70);
    return () => window.clearTimeout(timer);
  }, [active, tab.id, loading]);

  return (
    <div className="terminal-session px-4 py-3" aria-busy={loading}>
      <div ref={hostRef} className="h-full w-full overflow-hidden" aria-hidden={loading || undefined} inert={loading} />
      {loading && <AgentLoading />}
    </div>
  );
});
