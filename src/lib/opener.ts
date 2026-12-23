import { api, isTauri } from "./tauri";

export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauri()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

export async function revealInExplorer(absolutePath: string): Promise<void> {
  if (!isTauri()) return;
  await api.revealInExplorer(absolutePath);
}

export async function openTerminalLink(target: string): Promise<void> {
  if (!isTauri()) {
    if (/^https?:\/\//i.test(target)) window.open(target, "_blank", "noopener,noreferrer");
    return;
  }
  await api.openTerminalLink(target);
}
