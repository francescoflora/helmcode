import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/terminalLinks.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const {
  createTerminalLinkHandler,
  createTerminalLinkProvider,
  findLinksInLine,
  isSupportedTerminalLink,
  shouldActivateTerminalLink,
} = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

function makeBuffer(rows) {
  const lines = rows.map(({ text, isWrapped = false }) => {
    const chars = [...text];
    return {
      isWrapped,
      length: chars.length,
      translateToString(trimRight) {
        return trimRight ? text.replace(/\s+$/, "") : text;
      },
      getCell(col) {
        if (col < 0 || col >= chars.length) return undefined;
        return {
          getWidth: () => 1,
          getChars: () => chars[col],
        };
      },
    };
  });
  return {
    length: lines.length,
    getLine: (index) => lines[index],
  };
}

test("detects file:// URLs, http(s) URLs, Windows paths, and workspace-relative markdown files", () => {
  assert.deepEqual(
    findLinksInLine("Apri [plan.md](file:///C:/Users/franc/.gemini/brain/plan.md#L10-L20).").map((m) => m.text),
    ["plan.md", "file:///C:/Users/franc/.gemini/brain/plan.md#L10-L20"],
  );
  assert.deepEqual(
    findLinksInLine("File: C:\\Users\\franc\\.gemini\\brain\\walkthrough.md, pronto.").map((m) => m.text),
    ["C:\\Users\\franc\\.gemini\\brain\\walkthrough.md"],
  );
  assert.deepEqual(
    findLinksInLine('Creato "C:\\Users\\franc\\My Notes\\report.md" e docs/design.md:12:4').map((m) => m.text),
    ["C:\\Users\\franc\\My Notes\\report.md", "docs/design.md:12:4"],
  );
  assert.deepEqual(
    findLinksInLine("Vedi https://en.wikipedia.org/wiki/Rust_(programming_language) e ~/.gemini/plan.md!").map((m) => m.text),
    ["https://en.wikipedia.org/wiki/Rust_(programming_language)", "~/.gemini/plan.md"],
  );
});

test("avoids false positives on code expressions and version numbers", () => {
  assert.deepEqual(findLinksInLine("console.log(term.open) v0.3.4 1/2"), []);
});

test("validates safe link schemes and requires Ctrl+click without selection", () => {
  assert.equal(isSupportedTerminalLink("file:///C:/Users/franc/plan.md"), true);
  assert.equal(isSupportedTerminalLink("https://example.com"), true);
  assert.equal(isSupportedTerminalLink("C:\\Users\\franc\\plan.md"), true);
  assert.equal(isSupportedTerminalLink("docs/design.md"), true);
  assert.equal(isSupportedTerminalLink("javascript:alert(1)"), false);
  assert.equal(isSupportedTerminalLink("data:text/html,hi"), false);
  assert.equal(isSupportedTerminalLink("\\\\server\\share\\plan.md"), false);

  assert.equal(shouldActivateTerminalLink({ button: 0, ctrlKey: true, metaKey: false, altKey: false }, false), true);
  assert.equal(shouldActivateTerminalLink({ button: 0, ctrlKey: false, metaKey: false, altKey: false }, false), false);
  assert.equal(shouldActivateTerminalLink({ button: 0, ctrlKey: true, metaKey: false, altKey: false }, true), false);
  assert.equal(shouldActivateTerminalLink({ button: 2, ctrlKey: true, metaKey: false, altKey: false }, false), false);
});

test("OSC 8 link handler enables non-http protocols and activates only on Ctrl+click", () => {
  const opened = [];
  const hovered = [];
  let left = 0;
  const handler = createTerminalLinkHandler(
    { hasSelection: () => false },
    {
      onActivate: (target) => opened.push(target),
      onHover: (_event, target) => hovered.push(target),
      onLeave: () => left++,
    },
  );
  assert.equal(handler.allowNonHttpProtocols, true);

  let prevented = false;
  handler.activate(
    { button: 0, ctrlKey: false, metaKey: false, altKey: false, preventDefault: () => { prevented = true; } },
    "file:///C:/Users/franc/plan.md",
  );
  assert.deepEqual(opened, []);
  assert.equal(prevented, false);

  handler.activate(
    { button: 0, ctrlKey: true, metaKey: false, altKey: false, preventDefault: () => { prevented = true; } },
    "file:///C:/Users/franc/plan.md",
  );
  assert.deepEqual(opened, ["file:///C:/Users/franc/plan.md"]);
  assert.equal(prevented, true);

  handler.activate(
    { button: 0, ctrlKey: true, metaKey: false, altKey: false, preventDefault: () => {} },
    "javascript:alert(1)",
  );
  assert.deepEqual(opened, ["file:///C:/Users/franc/plan.md"]);

  handler.hover({}, "file:///C:/Users/franc/plan.md");
  handler.hover({}, "javascript:alert(1)");
  handler.leave();
  assert.deepEqual(hovered, ["file:///C:/Users/franc/plan.md"]);
  assert.equal(left, 1);
});

test("link provider resolves wrapped links across multiple terminal rows", () => {
  const buffer = makeBuffer([
    { text: "Link: file:///C:/Users/franc/.gemini/", isWrapped: false },
    { text: "brain/plan.md done", isWrapped: true },
  ]);
  const opened = [];
  const provider = createTerminalLinkProvider(
    { buffer: { active: buffer }, hasSelection: () => false },
    { onActivate: (target) => opened.push(target) },
  );

  let links;
  provider.provideLinks(2, (result) => { links = result; });
  assert.equal(links?.length, 1);
  assert.equal(links[0].text, "file:///C:/Users/franc/.gemini/brain/plan.md");
  assert.deepEqual(links[0].range, {
    start: { x: 7, y: 1 },
    end: { x: 13, y: 2 },
  });

  links[0].activate(
    { button: 0, ctrlKey: true, metaKey: false, altKey: false, preventDefault: () => {} },
    links[0].text,
  );
  assert.deepEqual(opened, ["file:///C:/Users/franc/.gemini/brain/plan.md"]);
});
