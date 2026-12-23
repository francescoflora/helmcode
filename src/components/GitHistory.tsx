import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { autoFitGitColumns, DESCRIPTION_MIN_WIDTH, GIT_COLUMN_BOUNDS, resizeColumnWidth } from "../lib/gitColumns";
import { GIT_HISTORY_ROW_HEIGHT, gitHistoryViewport, graphColumnWidth, LANE_WIDTH, layoutCommitGraph, laneColor, type GraphRow } from "../lib/gitGraph";
import { api } from "../lib/tauri";
import type { GitCommitFile, GitLog } from "../types";
import { CommitDiff } from "./CommitDiff";
import { FileTypeIcon } from "./FileTypeIcon";
import { CloudIcon, CopyIcon, GitBranchIcon, RefreshIcon, TagIcon, TargetIcon } from "./Icons";

const PAGE_SIZE = 300;
const MAX_COMMITS = 2000;
const ROW_HEIGHT = 30;
const HEADER_HEIGHT = 30;
const laneStroke = (lane: number) => `var(--git-lane-${lane % 12}, ${laneColor(lane)})`;
type Props = {
  workspace: string;
  version: number;
  refreshToken: number;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onRefreshStart?: () => void;
  onCherryPick: (hash: string) => void | Promise<void>;
  onNotify: (message: string) => void;
};
type SelectedFile = { hash: string; shortHash: string; path: string; oldPath: string | null };
type RefKind = "head" | "local" | "remote" | "tag";
type CommitMenu = { hash: string; shortHash: string; x: number; y: number };
type ColumnHandle = "graph" | "description" | "date" | "author" | "hash";
type CustomWidths = { graph?: number; description?: number; date?: number; author?: number; hash?: number };
type DragState = { handle: ColumnHandle; startX: number; startWidth: number; currentWidth: number; pinnedDescription?: number };

const SANS_FONT = '11px "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif';
const MONO_FONT = '11px "Cascadia Code", "Consolas", ui-monospace, monospace';
// Column widths last for the app session, even when the Git view is unmounted.
let sessionWidths: CustomWidths = {};
let measureContext: CanvasRenderingContext2D | null | undefined;

function measureText(text: string, mono = false): number {
  if (measureContext === undefined) measureContext = document.createElement("canvas").getContext("2d");
  if (!measureContext) return text.length * 7;
  measureContext.font = mono ? MONO_FONT : SANS_FONT;
  return measureContext.measureText(text).width;
}

const shortDate = new Intl.DateTimeFormat("it-IT", { dateStyle: "medium", timeStyle: "short" });
const longDate = new Intl.DateTimeFormat("it-IT", { dateStyle: "full", timeStyle: "long" });

function refLabel(value: string, remotes: string[]): { label: string; kind: RefKind } {
  if (value.startsWith("HEAD -> ")) return { label: value.slice(8), kind: "head" };
  if (value.startsWith("tag: ")) return { label: value.slice(5), kind: "tag" };
  if (remotes.some((remote) => value.startsWith(`${remote}/`))) return { label: value, kind: "remote" };
  return { label: value, kind: "local" };
}

function RefIcon({ kind }: { kind: RefKind }) {
  const className = "git-ref-icon";
  if (kind === "head") return <TargetIcon className={className} />;
  if (kind === "remote") return <CloudIcon className={className} />;
  if (kind === "tag") return <TagIcon className={className} />;
  return <GitBranchIcon className={className} />;
}

export function GitHistory({ workspace, version, refreshToken, busy, onBusyChange, onRefreshStart, onCherryPick, onNotify }: Props) {
  const [log, setLog] = useState<GitLog | null>(null);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [expandedHeight, setExpandedHeight] = useState(0);
  const [files, setFiles] = useState<GitCommitFile[] | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [selected, setSelected] = useState<SelectedFile | null>(null);
  const [menu, setMenu] = useState<CommitMenu | null>(null);
  const [customWidths, setCustomWidths] = useState<CustomWidths>(() => sessionWidths);
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 600 });
  const filesRequest = useRef(0);
  const logRequest = useRef(0);
  const drag = useRef<DragState | null>(null);
  const descriptionRef = useRef<HTMLSpanElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLDivElement | null>(null);
  const expandedPanelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    sessionWidths = customWidths;
  }, [customWidths]);

  useEffect(() => () => { document.body.classList.remove("resizing"); }, []);
  useEffect(() => () => onBusyChange(false), [onBusyChange]);

  useEffect(() => {
    const request = ++logRequest.current;
    let cancelled = false;
    setLoading(true);
    onBusyChange(true);
    setError(null);
    api.gitLog(workspace, limit)
      .then((value) => { if (!cancelled) setLog(value); })
      .catch((reason: unknown) => { if (!cancelled) setError(String(reason)); })
      .finally(() => {
        if (cancelled || request !== logRequest.current) return;
        setLoading(false);
        onBusyChange(false);
      });
    return () => { cancelled = true; };
  }, [workspace, version, refreshToken, limit, reload, onBusyChange]);

  useEffect(() => {
    if (!menu) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setMenu(null);
    };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [menu]);

  const layout = useMemo(() => layoutCommitGraph(log?.commits ?? []), [log]);
  // Format commit dates once per log load instead of calling Intl.DateTimeFormat per row on every render.
  const formattedDates = useMemo(() => {
    const shortLabels: string[] = new Array(layout.rows.length);
    const longLabels: string[] = new Array(layout.rows.length);
    for (let index = 0; index < layout.rows.length; index++) {
      const value = layout.rows[index].commit.date;
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) {
        shortLabels[index] = value;
        longLabels[index] = value;
      } else {
        shortLabels[index] = shortDate.format(parsed);
        longLabels[index] = longDate.format(parsed);
      }
    }
    return { short: shortLabels, long: longLabels };
  }, [layout]);
  const autoWidths = useMemo(() => autoFitGitColumns(
    layout.rows.map((row) => row.commit),
    formattedDates.short,
    measureText,
  ), [layout, formattedDates]);
  const autoGraphWidth = graphColumnWidth(layout.lanes);
  const graphWidth = Math.max(autoGraphWidth, customWidths.graph ?? 0);
  const dateWidth = customWidths.date ?? autoWidths.date;
  const authorWidth = customWidths.author ?? autoWidths.author;
  const hashWidth = customWidths.hash ?? autoWidths.hash;
  const tableStyle = useMemo(() => ({
    "--git-graph-width": `${graphWidth}px`,
    "--git-description-min": `${DESCRIPTION_MIN_WIDTH}px`,
    "--git-description-width": `${customWidths.description ?? DESCRIPTION_MIN_WIDTH}px`,
    "--git-description-max": customWidths.description === undefined ? "1fr" : `${customWidths.description}px`,
    "--git-date-width": `${dateWidth}px`,
    "--git-author-width": `${authorWidth}px`,
    "--git-hash-width": `${hashWidth}px`,
  } as CSSProperties), [graphWidth, customWidths.description, dateWidth, authorWidth, hashWidth]);
  const commitCount = log?.commits.length ?? 0;
  const remotes = useMemo(() => log?.remotes ?? [], [log]);
  const expandedIndex = useMemo(
    () => (expanded ? layout.rows.findIndex((row) => row.commit.hash === expanded) : -1),
    [expanded, layout.rows],
  );

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    let frame = 0;
    const sync = () => {
      frame = 0;
      const nextTop = list.scrollTop;
      const nextHeight = list.clientHeight || 600;
      setViewport((current) => current.scrollTop === nextTop && current.height === nextHeight ? current : { scrollTop: nextTop, height: nextHeight });
    };
    const onScroll = () => { if (!frame) frame = window.requestAnimationFrame(sync); };
    const observer = new ResizeObserver(sync);
    observer.observe(list);
    list.addEventListener("scroll", onScroll, { passive: true });
    sync();
    return () => {
      observer.disconnect();
      list.removeEventListener("scroll", onScroll);
      window.cancelAnimationFrame(frame);
    };
  }, [commitCount, selected]);

  useLayoutEffect(() => {
    const panel = expandedPanelRef.current;
    if (!panel || expandedIndex < 0) {
      setExpandedHeight(0);
      return;
    }
    const measure = () => {
      const next = Math.round(panel.getBoundingClientRect().height);
      setExpandedHeight((current) => current === next ? current : next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    measure();
    return () => observer.disconnect();
  }, [expandedIndex, files, filesLoading, filesError]);

  const windowSlice = useMemo(
    () => gitHistoryViewport(layout.rows.length, viewport.scrollTop - HEADER_HEIGHT, viewport.height, expandedIndex, expandedHeight, GIT_HISTORY_ROW_HEIGHT),
    [layout.rows.length, viewport.scrollTop, viewport.height, expandedIndex, expandedHeight],
  );

  const descriptionWidth = () => descriptionRef.current?.getBoundingClientRect().width || DESCRIPTION_MIN_WIDTH;

  function minimumWidth(handle: ColumnHandle): number {
    if (handle === "graph") return autoGraphWidth;
    if (handle === "description") return DESCRIPTION_MIN_WIDTH;
    return GIT_COLUMN_BOUNDS[handle].min;
  }

  function columnWidth(handle: ColumnHandle): number {
    if (handle === "graph") return graphWidth;
    if (handle === "description") return descriptionWidth();
    if (handle === "date") return dateWidth;
    if (handle === "author") return authorWidth;
    return hashWidth;
  }

  function pinDescription() {
    setCustomWidths((current) => current.description === undefined
      ? { ...current, description: Math.round(descriptionWidth()) }
      : current);
  }

  function resizeBy(handle: ColumnHandle, delta: number) {
    const width = resizeColumnWidth(columnWidth(handle), delta, minimumWidth(handle));
    pinDescription();
    setCustomWidths((current) => ({ ...current, [handle]: width }));
  }

  function beginResize(event: ReactPointerEvent<HTMLSpanElement>, handle: ColumnHandle) {
    if (event.button !== 0) return;
    const startWidth = columnWidth(handle);
    const pinnedDescription = customWidths.description === undefined ? Math.round(descriptionWidth()) : undefined;
    if (pinnedDescription !== undefined && tableRef.current) {
      tableRef.current.style.setProperty("--git-description-width", `${pinnedDescription}px`);
      tableRef.current.style.setProperty("--git-description-max", `${pinnedDescription}px`);
    }
    drag.current = { handle, startX: event.clientX, startWidth, currentWidth: startWidth, pinnedDescription };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
    document.body.classList.add("resizing");
  }

  function moveResize(event: ReactPointerEvent<HTMLSpanElement>) {
    const state = drag.current;
    if (!state) return;
    const width = resizeColumnWidth(state.startWidth, event.clientX - state.startX, minimumWidth(state.handle));
    state.currentWidth = width;
    const table = tableRef.current;
    if (!table) return;
    if (state.handle === "description") {
      table.style.setProperty("--git-description-width", `${width}px`);
      table.style.setProperty("--git-description-max", `${width}px`);
    } else {
      table.style.setProperty(`--git-${state.handle}-width`, `${width}px`);
    }
  }

  function commitDragResize() {
    const state = drag.current;
    if (!state) return;
    drag.current = null;
    document.body.classList.remove("resizing");
    setCustomWidths((current) => ({
      ...current,
      ...(state.pinnedDescription !== undefined && current.description === undefined ? { description: state.pinnedDescription } : {}),
      [state.handle]: state.currentWidth,
    }));
  }

  function endResize(event: ReactPointerEvent<HTMLSpanElement>) {
    commitDragResize();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  const resizer = (handle: ColumnHandle, label: string) => (
    <span role="separator" aria-orientation="vertical" aria-label={label} title={`${label} · doppio click per autofit`} tabIndex={0}
      className="git-col-resizer"
      onPointerDown={(event) => beginResize(event, handle)}
      onPointerMove={moveResize}
      onPointerUp={endResize}
      onPointerCancel={endResize}
      onLostPointerCapture={commitDragResize}
      onDoubleClick={(event) => { event.preventDefault(); setCustomWidths({}); }}
      onKeyDown={(event: ReactKeyboardEvent<HTMLSpanElement>) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        resizeBy(handle, event.key === "ArrowLeft" ? -16 : 16);
      }} />
  );

  async function copyHash(hash: string) {
    try {
      await navigator.clipboard.writeText(hash);
      onNotify("Hash copiato");
    } catch {
      onNotify("Impossibile copiare l'hash");
    }
  }

  const toggleCommit = useCallback((hash: string) => {
    setExpanded((current) => {
      if (current === hash) return null;
      setFiles(null);
      setFilesError(null);
      setFilesLoading(true);
      const request = ++filesRequest.current;
      api.gitCommitFiles(workspace, hash)
        .then((result) => { if (request === filesRequest.current) setFiles(result); })
        .catch((reason: unknown) => { if (request === filesRequest.current) setFilesError(String(reason)); })
        .finally(() => { if (request === filesRequest.current) setFilesLoading(false); });
      return hash;
    });
  }, [workspace]);

  const openCommitMenu = useCallback((hash: string, shortHash: string, x: number, y: number) => {
    setMenu({ hash, shortHash, x, y });
  }, []);

  const visibleRows = layout.rows.slice(windowSlice.start, windowSlice.end);

  return <section className="git-history" role="region" aria-label="Grafo Git">
    <header className="git-history-header">
      <GitBranchIcon className="h-4.5 w-4.5 text-[var(--accent)]" />
      <span className="git-history-title">Grafo dei commit</span>
      <span className="git-history-count">{commitCount} commit · tutti i branch e tag</span>
      <button type="button" className="icon-button ml-auto" onClick={() => { onRefreshStart?.(); setReload((value) => value + 1); }} aria-label="Ricarica grafo Git" aria-busy={busy || loading} title="Ricarica grafo Git">
        <RefreshIcon className={`h-4 w-4 ${busy || (loading && !log) ? "animate-spin-reverse" : ""}`} />
      </button>
    </header>
    {error && <div role="alert" className="git-history-error">{error}</div>}
    {selected ? <CommitDiff key={`${selected.hash}:${selected.path}`} workspace={workspace} hash={selected.hash} shortHash={selected.shortHash} path={selected.path} oldPath={selected.oldPath} onBack={() => setSelected(null)} />
      : loading && !log ? <div className="git-history-empty" role="status">Lettura cronologia Git…</div>
      : !log || commitCount === 0 ? <div className="git-history-empty">Nessun commit da mostrare.</div>
      : <div ref={listRef} className="scroll-area git-history-list" tabIndex={0} aria-label="Commit del repository" style={{ overflowAnchor: "none" }}>
        <div ref={tableRef} className="git-history-table" role="table" aria-rowcount={commitCount} style={tableStyle}>
          <div className="git-history-table-header" role="row">
            <span role="columnheader">Grafo{resizer("graph", "Ridimensiona la colonna Grafo")}</span>
            <span role="columnheader" ref={descriptionRef}>Descrizione{resizer("description", "Ridimensiona la colonna Descrizione")}</span>
            <span role="columnheader">Data{resizer("date", "Ridimensiona la colonna Data")}</span>
            <span role="columnheader">Autore{resizer("author", "Ridimensiona la colonna Autore")}</span>
            <span role="columnheader">Commit{resizer("hash", "Ridimensiona la colonna Commit")}</span>
          </div>
          {windowSlice.topSpacer > 0 && <div aria-hidden="true" style={{ height: windowSlice.topSpacer }} />}
          {visibleRows.map((row, offset) => {
            const index = windowSlice.start + offset;
            return <Fragment key={row.commit.hash}>
              <CommitRow
                row={row}
                rowIndex={index + 1}
                width={graphWidth}
                remotes={remotes}
                shortDateLabel={formattedDates.short[index]}
                longDateLabel={formattedDates.long[index]}
                expanded={expanded === row.commit.hash}
                onSelect={toggleCommit}
                onContextMenu={openCommitMenu}
              />
              {expanded === row.commit.hash && <div ref={expandedPanelRef} className="git-commit-files" role="region" aria-label="File modificati dal commit">
                {filesLoading ? <div className="git-commit-files-state" role="status">Lettura file del commit…</div>
                  : filesError ? <div role="alert" className="git-commit-files-state is-error">{filesError}</div>
                  : !files || files.length === 0 ? <div className="git-commit-files-state">Nessun file modificato in questo commit.</div>
                  : files.map((file) => <button type="button" key={file.path} className="git-commit-file" onClick={() => setSelected({ hash: row.commit.hash, shortHash: row.commit.shortHash, path: file.path, oldPath: file.oldPath })} title={`Confronta ${file.path} con il commit precedente`}>
                    <span className={`git-commit-file-status is-${file.status.toLowerCase()}`}>{file.status}</span>
                    <FileTypeIcon path={file.path} className="h-[16px] w-[16px] shrink-0" />
                    <span className="git-commit-file-path">{file.path}</span>
                    {file.oldPath && <span className="git-commit-file-old">{file.oldPath}</span>}
                  </button>)}
              </div>}
            </Fragment>;
          })}
          {windowSlice.bottomSpacer > 0 && <div aria-hidden="true" style={{ height: windowSlice.bottomSpacer }} />}
        </div>
      </div>}
    {!selected && log?.truncated && <div className="git-history-more">
      <button type="button" disabled={loading} onClick={() => setLimit((value) => Math.min(MAX_COMMITS, value + PAGE_SIZE))}>Carica altri commit</button>
    </div>}
    {menu && <>
      <div className="commit-context-backdrop" onClick={() => setMenu(null)} onContextMenu={(event) => { event.preventDefault(); setMenu(null); }} />
      <div className="explorer-context-menu" role="menu" aria-label={`Azioni per il commit ${menu.shortHash}`} style={{ left: menu.x, top: menu.y }}>
        <button type="button" role="menuitem" onClick={() => { const hash = menu.hash; setMenu(null); void copyHash(hash); }}>
          <CopyIcon className="h-4 w-4" />
          <span>Copia hash</span>
        </button>
        <button type="button" role="menuitem" onClick={() => { const hash = menu.hash; setMenu(null); void onCherryPick(hash); }}>
          <GitBranchIcon className="h-4 w-4" />
          <span>Cherry-pick sul branch corrente</span>
        </button>
      </div>
    </>}
  </section>;
}

const CommitRow = memo(function CommitRow({ row, rowIndex, width, remotes, shortDateLabel, longDateLabel, expanded, onSelect, onContextMenu }: {
  row: GraphRow; rowIndex: number; width: number; remotes: string[]; shortDateLabel: string; longDateLabel: string; expanded: boolean;
  onSelect: (hash: string) => void;
  onContextMenu: (hash: string, shortHash: string, x: number, y: number) => void;
}) {
  const { commit } = row;
  return <div className={`git-history-row ${expanded ? "is-expanded" : ""}`} role="row" aria-rowindex={rowIndex} tabIndex={0} aria-expanded={expanded}
    onClick={() => onSelect(commit.hash)}
    onContextMenu={(event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      onContextMenu(commit.hash, commit.shortHash, event.clientX, event.clientY);
    }}
    onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(commit.hash); } }}
    title={`${commit.hash}\n${commit.author} <${commit.email}>\n${longDateLabel}`}>
    <span className="git-history-graph" role="cell"><GraphCell row={row} width={width} /></span>
    <span className="git-history-description" role="cell">
      <span className="git-history-subject-text">{commit.subject}</span>
      {commit.refs.map((value) => {
        const ref = refLabel(value, remotes);
        return <span key={value} className={`git-ref is-${ref.kind}`} title={ref.label}><RefIcon kind={ref.kind} /><span>{ref.label}</span></span>;
      })}
      {commit.unpushed && <span className="git-ref is-unpushed" title="Commit locale non ancora inviato al remoto">da inviare</span>}
    </span>
    <span className="git-history-date" role="cell">{shortDateLabel}</span>
    <span className="git-history-author" role="cell">{commit.author}</span>
    <span className="git-history-hash" role="cell">{commit.shortHash}</span>
  </div>;
});

function GraphCell({ row, width }: { row: GraphRow; width: number }) {
  const x = (lane: number) => 12 + lane * LANE_WIDTH;
  return <svg width={width} height={ROW_HEIGHT} viewBox={`0 0 ${width} ${ROW_HEIGHT}`} aria-hidden="true">
    {row.start.map((hash, lane) => {
      if (hash === null) return null;
      if (hash === row.commit.hash) {
        return lane === row.column
          ? <line key={`start-${lane}`} x1={x(lane)} y1={0} x2={x(lane)} y2={ROW_HEIGHT / 2} stroke={laneStroke(lane)} strokeWidth={1.7} strokeLinecap="round" />
          : <path key={`start-${lane}`} d={`M ${x(lane)} 0 L ${x(row.column)} ${ROW_HEIGHT / 2}`} stroke={laneStroke(lane)} strokeWidth={1.7} strokeLinecap="round" fill="none" />;
      }
      if (row.end[lane] === hash) return <line key={`lane-${lane}`} x1={x(lane)} y1={0} x2={x(lane)} y2={ROW_HEIGHT} stroke={laneStroke(lane)} strokeWidth={1.7} />;
      return null;
    })}
    {row.edges.map((edge, index) => edge.to === edge.from
      ? <line key={`edge-${index}`} x1={x(edge.from)} y1={ROW_HEIGHT / 2} x2={x(edge.to)} y2={ROW_HEIGHT} stroke={laneStroke(edge.to)} strokeWidth={1.7} strokeLinecap="round" />
      : <path key={`edge-${index}`} d={`M ${x(edge.from)} ${ROW_HEIGHT / 2} C ${x(edge.from)} ${ROW_HEIGHT * 0.76}, ${x(edge.to)} ${ROW_HEIGHT * 0.74}, ${x(edge.to)} ${ROW_HEIGHT}`} stroke={laneStroke(edge.to)} strokeWidth={1.7} fill="none" strokeLinecap="round" />)}
    <circle cx={x(row.column)} cy={ROW_HEIGHT / 2} r={4} fill="var(--color-canvas)" stroke={laneStroke(row.column)} strokeWidth={2} />
  </svg>;
}
