import type { GitCommit } from "../types";

export type GraphEdge = { from: number; to: number };
export type GraphRow = {
  commit: GitCommit;
  column: number;
  start: (string | null)[];
  end: (string | null)[];
  edges: GraphEdge[];
};
export type GraphLayout = { rows: GraphRow[]; lanes: number };

export const GRAPH_COLORS = [
  "#6cb6ff", "#9bd6bd", "#c792ea", "#dfc38c", "#e99595", "#7ec8a9",
  "#f2a7d8", "#8fd3f4", "#b9e88f", "#f0b37e", "#a9b8f5", "#d6a6f2",
];

export const LANE_WIDTH = 18;
export const GIT_HISTORY_ROW_HEIGHT = 31;

export type HistoryViewport = {
  start: number;
  end: number;
  topSpacer: number;
  bottomSpacer: number;
};

/** Compute the visible slice of commits while accounting for an optional expanded files block. */
export function gitHistoryViewport(
  totalRows: number,
  scrollTop: number,
  viewportHeight: number,
  expandedIndex = -1,
  expandedHeight = 0,
  rowHeight = GIT_HISTORY_ROW_HEIGHT,
  overscan = 15,
): HistoryViewport {
  if (totalRows <= 0) return { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0 };
  const safeTop = Math.max(0, scrollTop);
  const safeHeight = Math.max(rowHeight, viewportHeight);
  const hasExpanded = expandedIndex >= 0 && expandedIndex < totalRows && expandedHeight > 0;
  const expandedTop = (expandedIndex + 1) * rowHeight;

  const rowAtOffset = (y: number): number => {
    if (!hasExpanded || y < expandedTop) return Math.floor(y / rowHeight);
    if (y < expandedTop + expandedHeight) return expandedIndex;
    return Math.floor((y - expandedHeight) / rowHeight);
  };

  const firstVisible = Math.min(totalRows - 1, Math.max(0, rowAtOffset(safeTop)));
  const lastVisible = Math.min(totalRows - 1, Math.max(firstVisible, rowAtOffset(safeTop + safeHeight)));
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(totalRows, lastVisible + 1 + overscan);
  const topSpacer = start * rowHeight + (hasExpanded && expandedIndex < start ? expandedHeight : 0);
  const bottomSpacer = (totalRows - end) * rowHeight + (hasExpanded && expandedIndex >= end ? expandedHeight : 0);
  return { start, end, topSpacer, bottomSpacer };
}

export const laneColor = (lane: number) => GRAPH_COLORS[lane % GRAPH_COLORS.length];

/** Width needed to draw every lane with its node and a small right margin. */
export function graphColumnWidth(lanes: number): number {
  const count = Math.max(1, Math.floor(lanes));
  return Math.max(40, Math.ceil(12 + (count - 1) * LANE_WIDTH + 4 + 8));
}

/** Assign a stable lane to every commit, following parents into the rows below. */
export function layoutCommitGraph(commits: GitCommit[]): GraphLayout {
  const lanes: (string | null)[] = [];
  const rows: GraphRow[] = [];
  let width = 1;
  for (const commit of commits) {
    const start = [...lanes];
    let column = lanes.indexOf(commit.hash);
    if (column === -1) {
      column = lanes.indexOf(null);
      if (column === -1) { column = lanes.length; lanes.push(commit.hash); }
      else lanes[column] = commit.hash;
    } else {
      for (let index = column + 1; index < lanes.length; index++) {
        if (lanes[index] === commit.hash) lanes[index] = null;
      }
    }
    lanes[column] = null;
    const edges: GraphEdge[] = [];
    for (const parent of commit.parents) {
      let target = lanes.indexOf(parent);
      if (target === -1) {
        if (lanes[column] === null) target = column;
        else {
          target = lanes.indexOf(null);
          if (target === -1) { target = lanes.length; lanes.push(parent); }
        }
        lanes[target] = parent;
      }
      edges.push({ from: column, to: target });
    }
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    const end = [...lanes];
    width = Math.max(width, start.length, end.length, column + 1, ...edges.map((edge) => edge.to + 1));
    rows.push({ commit, column, start, end, edges });
  }
  return { rows, lanes: width };
}
