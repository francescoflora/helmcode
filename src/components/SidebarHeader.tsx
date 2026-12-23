import type { ActivityView, SearchScope } from "../types";
import { CollapseAllIcon, FilePlusIcon, FolderPickerIcon, RefreshIcon } from "./Icons";

type Props = {
  view: ActivityView;
  searchScope: SearchScope;
  canSearchFile: boolean;
  searchFileName: string | null;
  onSearchScopeChange: (scope: SearchScope) => void;
  onCreate: (kind: "file" | "folder") => void;
  onRefresh: () => void;
  onCollapseAll: () => void;
};

const labels: Record<ActivityView, string> = {
  explorer: "Esplora file",
  search: "Cerca",
  git: "Git e branch",
  build: "Build e problemi",
};

export function SidebarHeader({ view, searchScope, canSearchFile, searchFileName, onSearchScopeChange, onCreate, onRefresh, onCollapseAll }: Props) {
  return (
    <div className="sidebar-header">
      <span>
        {labels[view]}
      </span>
      <div className="ml-auto flex items-center gap-1">
        {view === "search" && (
          <div className="search-scope" role="group" aria-label="Ambito di ricerca">
            <button type="button" className={`search-scope-button ${searchScope === "file" ? "is-active" : ""}`} aria-pressed={searchScope === "file"} disabled={!canSearchFile} title={canSearchFile ? `Cerca in ${searchFileName}` : "Apri un file modificabile per cercare al suo interno"} onClick={() => onSearchScopeChange("file")}>File corrente</button>
            <button type="button" className={`search-scope-button ${searchScope === "project" ? "is-active" : ""}`} aria-pressed={searchScope === "project"} onClick={() => onSearchScopeChange("project")}>Progetto</button>
          </div>
        )}
        {view === "explorer" && (
          <>
            <button type="button" className="icon-button" title="Nuovo file" aria-label="Nuovo file" onClick={() => onCreate("file")}><FilePlusIcon className="h-[18px] w-[18px]" /></button>
            <button
              type="button"
              onClick={() => onCreate("folder")}
              title="Nuova cartella"
              aria-label="Nuova cartella"
              className="icon-button"
            >
              <FolderPickerIcon className="h-[18px] w-[18px]" />
            </button>
            <button
              type="button"
              onClick={onRefresh}
              title="Aggiorna esploratore"
              aria-label="Aggiorna esploratore"
              className="icon-button"
            >
              <RefreshIcon className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onCollapseAll}
              title="Comprimi tutte le cartelle"
              aria-label="Comprimi tutte le cartelle"
              className="icon-button"
            >
              <CollapseAllIcon className="h-4 w-4" />
            </button>
          </>
        )}
        {view === "build" && (
          <button
            type="button"
            onClick={onRefresh}
            title="Rileggi task del workspace"
            aria-label="Rileggi task del workspace"
            className="icon-button"
          >
            <RefreshIcon className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>
  );
}
