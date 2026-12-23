import type { IBuffer, IBufferRange, ILink, ILinkHandler, ILinkProvider, Terminal } from "@xterm/xterm";

export type TerminalLinkMatch = {
  start: number;
  end: number;
  text: string;
};

type LinkCallbacks = {
  onActivate: (target: string) => void;
  onHover?: (event: MouseEvent, target: string) => void;
  onLeave?: () => void;
};

const BARE_FILE_EXTENSIONS =
  "md|mdx|markdown|txt|pdf|html|htm|json|jsonc|toml|yaml|yml|xml|csv|ts|tsx|jsx|mjs|cjs|rs|py|java|kt|cs|cpp|hpp|css|scss|svg|png|jpg|jpeg|gif|webp|sql|ini|cfg|conf|lock";

const PATH_SUFFIX = "(?:#L\\d+(?:C\\d+)?(?:-L?\\d+(?:C\\d+)?)?|:\\d+(?::\\d+)?|\\(\\d+(?:,\\d+)?\\))?";

const URL_PATTERN = /\b(?:https?|file):\/\/[^\s<>"'`]+/gi;
const QUOTED_WINDOWS_PATH_PATTERN = new RegExp(
  `(["'\`])([A-Za-z]:[\\\\/][^"'\`\\r\\n]+?${PATH_SUFFIX})\\1`,
  "g",
);
const WINDOWS_PATH_PATTERN = /(?<![A-Za-z0-9_])([A-Za-z]:[\\/][^\s<>"'`]+)/g;
const HOME_PATH_PATTERN = /(?<![A-Za-z0-9_~])(~[\\/][^\s<>"'`]+)/g;
const DOT_RELATIVE_PATH_PATTERN = /(?<![A-Za-z0-9_.])(\.\.?[\\/][^\s<>"'`]+)/g;
const SUBDIR_FILE_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_./\\\\:@=-])([A-Za-z0-9._-]+(?:[\\\\/][A-Za-z0-9._-]+)+\\.[A-Za-z][A-Za-z0-9]{0,9}${PATH_SUFFIX})(?![A-Za-z0-9_])`,
  "g",
);
const BARE_FILE_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_./\\\\:@=-])([A-Za-z0-9][A-Za-z0-9._-]*\\.(?:${BARE_FILE_EXTENSIONS})${PATH_SUFFIX})(?![A-Za-z0-9_])`,
  "gi",
);

const ALLOWED_SCHEME_PATTERN = /^(?:https?|file):/i;
const ANY_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]{1,}:/i;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;

function hasUnbalancedClosing(text: string, open: string, close: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === open) depth++;
    else if (ch === close) depth--;
  }
  return depth < 0;
}

function trimTrailingDelimiters(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === "." || ch === "," || ch === ";" || ch === "!" || ch === "?" || ch === "'" || ch === '"' || ch === "`" || ch === ">") {
      end--;
      continue;
    }
    if (ch === ":" && !/:\d+$/.test(raw.slice(0, end))) {
      end--;
      continue;
    }
    if (ch === ")" && hasUnbalancedClosing(raw.slice(0, end), "(", ")")) {
      end--;
      continue;
    }
    if (ch === "]" && hasUnbalancedClosing(raw.slice(0, end), "[", "]")) {
      end--;
      continue;
    }
    if (ch === "}" && hasUnbalancedClosing(raw.slice(0, end), "{", "}")) {
      end--;
      continue;
    }
    break;
  }
  return raw.slice(0, end);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 32) return true;
  }
  return false;
}

export function isSupportedTerminalLink(raw: string): boolean {
  const value = raw.trim();
  if (!value || hasControlChar(value)) return false;
  if (ALLOWED_SCHEME_PATTERN.test(value)) return true;
  if (WINDOWS_DRIVE_PATTERN.test(value)) return true;
  if (ANY_SCHEME_PATTERN.test(value)) return false;
  if (value.startsWith("\\\\") || value.startsWith("//")) return false;
  return true;
}

export function shouldActivateTerminalLink(
  event: Pick<MouseEvent, "button" | "ctrlKey" | "metaKey" | "altKey">,
  hasSelection: boolean,
): boolean {
  return event.button === 0 && (event.ctrlKey || event.metaKey) && !event.altKey && !hasSelection;
}

function overlaps(matches: TerminalLinkMatch[], start: number, end: number): boolean {
  return matches.some((item) => start < item.end && end > item.start);
}

export function findLinksInLine(line: string): TerminalLinkMatch[] {
  if (!line) return [];
  const matches: TerminalLinkMatch[] = [];

  const collect = (pattern: RegExp, groupIndex: number, trim: boolean) => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(line)) !== null) {
      const captured = match[groupIndex];
      if (!captured) continue;
      const offsetInMatch = groupIndex === 0 ? 0 : match[0].indexOf(captured);
      const start = match.index + Math.max(0, offsetInMatch);
      const text = trim ? trimTrailingDelimiters(captured) : captured.trim();
      const end = start + text.length;
      if (text.length < 2 || !isSupportedTerminalLink(text)) continue;
      if (overlaps(matches, start, end)) continue;
      matches.push({ start, end, text });
    }
  };

  collect(URL_PATTERN, 0, true);
  collect(QUOTED_WINDOWS_PATH_PATTERN, 2, false);
  collect(WINDOWS_PATH_PATTERN, 1, true);
  collect(HOME_PATH_PATTERN, 1, true);
  collect(DOT_RELATIVE_PATH_PATTERN, 1, true);
  collect(SUBDIR_FILE_PATTERN, 1, true);
  collect(BARE_FILE_PATTERN, 1, true);

  matches.sort((left, right) => left.start - right.start);
  return matches;
}

type CellPosition = { startX: number; endX: number; y: number };

type LogicalLine = {
  text: string;
  positions: CellPosition[];
  startRow: number;
  endRow: number;
};

function readLogicalLine(buffer: IBuffer, bufferLineNumber: number): LogicalLine | null {
  const targetIndex = bufferLineNumber - 1;
  const targetLine = buffer.getLine(targetIndex);
  if (!targetLine) return null;

  let startIndex = targetIndex;
  while (startIndex > 0 && buffer.getLine(startIndex)?.isWrapped) {
    startIndex--;
  }

  let endIndex = targetIndex;
  while (endIndex + 1 < buffer.length && buffer.getLine(endIndex + 1)?.isWrapped) {
    endIndex++;
  }

  let text = "";
  const positions: CellPosition[] = [];
  for (let rowIndex = startIndex; rowIndex <= endIndex; rowIndex++) {
    const line = buffer.getLine(rowIndex);
    if (!line) continue;
    const isLast = rowIndex === endIndex;
    const limit = isLast ? line.translateToString(true).length : line.length;
    let produced = 0;
    for (let col = 0; col < line.length; col++) {
      const cell = line.getCell(col);
      if (!cell) break;
      const width = cell.getWidth();
      if (width === 0) continue;
      const chars = cell.getChars() || " ";
      if (isLast && produced >= limit) break;
      for (let i = 0; i < chars.length; i++) {
        positions.push({ startX: col + 1, endX: col + width, y: rowIndex + 1 });
      }
      text += chars;
      produced += chars.length;
    }
  }

  return {
    text,
    positions,
    startRow: startIndex + 1,
    endRow: endIndex + 1,
  };
}

function rangeForMatch(logical: LogicalLine, match: TerminalLinkMatch): IBufferRange | null {
  const start = logical.positions[match.start];
  const end = logical.positions[match.end - 1];
  if (!start || !end) return null;
  return {
    start: { x: start.startX, y: start.y },
    end: { x: end.endX, y: end.y },
  };
}

export function createTerminalLinkHandler(
  term: Pick<Terminal, "hasSelection">,
  callbacks: LinkCallbacks,
): ILinkHandler {
  return {
    allowNonHttpProtocols: true,
    activate(event, text) {
      if (!shouldActivateTerminalLink(event, term.hasSelection())) return;
      if (!isSupportedTerminalLink(text)) return;
      event.preventDefault();
      callbacks.onActivate(text);
    },
    hover(event, text) {
      if (!isSupportedTerminalLink(text)) return;
      callbacks.onHover?.(event, text);
    },
    leave() {
      callbacks.onLeave?.();
    },
  };
}

export function createTerminalLinkProvider(
  term: Pick<Terminal, "buffer" | "hasSelection">,
  callbacks: LinkCallbacks,
): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      const logical = readLogicalLine(term.buffer.active, bufferLineNumber);
      if (!logical) {
        callback(undefined);
        return;
      }
      const links: ILink[] = [];
      for (const match of findLinksInLine(logical.text)) {
        const range = rangeForMatch(logical, match);
        if (!range) continue;
        if (range.end.y < bufferLineNumber || range.start.y > bufferLineNumber) continue;
        links.push({
          range,
          text: match.text,
          activate(event, text) {
            if (!shouldActivateTerminalLink(event, term.hasSelection())) return;
            if (!isSupportedTerminalLink(text)) return;
            event.preventDefault();
            callbacks.onActivate(text);
          },
          hover(event, text) {
            callbacks.onHover?.(event, text);
          },
          leave() {
            callbacks.onLeave?.();
          },
        });
      }
      callback(links.length ? links : undefined);
    },
  };
}
