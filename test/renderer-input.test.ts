import assert from "node:assert/strict";
import test from "node:test";

import { createQuicklook, QuicklookDependencyError, QuicklookInputError } from "../src/index.ts";
import { documentViewport } from "../src/quicklook.ts";
import { normalizeDocumentInput, resolveViewerRoot, viewerDocument } from "../src/strategies/renderer.ts";
import { normalizeRequest } from "../src/utils/limits.ts";

import type { QuicklookDocumentInput } from "../src/index.ts";

const MB = 1024 * 1024;
const canvas = { format: "canvas", document: { blocks: [{ type: "p", children: [{ text: "Hi" }] }] } } as const;

function rejects(input: unknown, pattern: RegExp) {
  assert.throws(() => normalizeDocumentInput(input as QuicklookDocumentInput, MB), (error: Error) => {
    assert.ok(error instanceof QuicklookInputError, `expected an input error, got ${error.name}`);
    assert.match(error.message, pattern);
    return true;
  });
}

test("accepts the three formats with their documents", () => {
  const page = normalizeDocumentInput(canvas, MB);
  assert.equal(page.format, "canvas");
  assert.equal(page.json, JSON.stringify(canvas.document));
  assert.deepEqual(page.theme, { mode: "light" });
  assert.equal(page.title, "canvas");

  const board = normalizeDocumentInput({ format: "artboard", document: { board: { frames: [] } }, theme: "dark", title: " Plan " }, MB);
  assert.deepEqual(board.theme, { mode: "dark" });
  assert.equal(board.title, "Plan");

  const insight = normalizeDocumentInput(
    { format: "insight", document: { rows: [] }, theme: { mode: "dark", variables: { "--chart-1": "#f00" } }, language: "tr" },
    MB,
  );
  assert.deepEqual(insight.theme, { mode: "dark", variables: { "--chart-1": "#f00" } });
  assert.equal(insight.language, "tr");
});

test("refuses an unknown format or a document that is not an object", () => {
  rejects({ format: "pdf", document: {} }, /format must be one of canvas, artboard, insight/);
  rejects({ document: {} }, /format/);
  rejects({ format: "insight", document: null }, /JSON object/);
  rejects({ format: "insight", document: [1, 2] }, /JSON object/);
  rejects({ format: "insight", document: "{}" }, /JSON object/);
  rejects(null, /must be an object/);
});

test("refuses a canvas without blocks and an artboard without a board", () => {
  rejects({ format: "canvas", document: { board: {} } }, /blocks/);
  rejects({ format: "artboard", document: { blocks: [] } }, /board/);
  rejects({ format: "artboard", document: { board: [] } }, /board/);
});

test("refuses a document over the input limit or one that is not JSON", () => {
  const big = { blocks: [{ text: "x".repeat(2 * MB) }] };
  rejects({ format: "canvas", document: big }, /larger than/);
  const cyclic: Record<string, unknown> = { blocks: [] };
  cyclic.self = cyclic;
  rejects({ format: "canvas", document: cyclic }, /serializable/);
  rejects({ format: "insight", document: { n: 1n } }, /serializable/);
});

test("refuses a bad theme, title, language or viewport", () => {
  rejects({ ...canvas, theme: "sepia" }, /theme/);
  rejects({ ...canvas, theme: { mode: "dim" } }, /theme/);
  rejects({ ...canvas, theme: { mode: "dark", tokens: { surface: 1 } } }, /tokens/);
  rejects({ ...canvas, theme: { mode: "dark", variables: [] } }, /variables/);
  rejects({ ...canvas, title: 42 }, /title/);
  rejects({ ...canvas, title: "x".repeat(600) }, /title/);
  rejects({ ...canvas, language: "türkçe" }, /language/);
  rejects({ ...canvas, viewport: { width: 0, height: 100 } }, /viewport/);
  rejects({ ...canvas, viewport: { width: 5000, height: 100 } }, /viewport/);
  rejects({ ...canvas, viewport: { width: 10.5, height: 100 } }, /viewport/);
});

test("hands the viewer a read-only thumbnail of a snapshot on its own origin", () => {
  const document = viewerDocument("doc-1", normalizeDocumentInput({ ...canvas, title: "Plan", language: "en" }, MB));
  assert.equal(document.format, "canvas");
  assert.equal(document.name, "Plan");
  assert.equal(document.source.kind, "url");
  assert.match(document.source.url, /^http:\/\/viewer\.quicklook\.localhost\//);
  assert.deepEqual(document.renderOptions, { thumbnail: true, editor: { readOnly: true, title: "Plan" }, language: "en" });
});

test("lays a document out about twice the picture's size, in its proportions", () => {
  assert.deepEqual(documentViewport(normalizeRequest({ size: { maxEdge: 512 } })), { width: 1024, height: 768 });
  assert.deepEqual(documentViewport(normalizeRequest({ size: { maxEdge: 128 } })), { width: 800, height: 600 });
  assert.deepEqual(documentViewport(normalizeRequest({ size: { maxEdge: 2048 } })), { width: 1600, height: 1200 });
  assert.deepEqual(documentViewport(normalizeRequest({ size: { width: 600, height: 300 } })), { width: 1200, height: 600 });
});

test("finds the pinned viewer package, and refuses a directory without a build", () => {
  assert.match(resolveViewerRoot(), /@dvina\/artifact-renderer-viewer\/dist$/);
  assert.throws(() => resolveViewerRoot("/nonexistent/viewer"), QuicklookDependencyError);
});

test("generateDocument checks the input before it needs a browser", async () => {
  const quicklook = createQuicklook({ binaries: { chromium: false } });
  await assert.rejects(quicklook.generateDocument({ format: "pdf" } as never), QuicklookInputError);
  await assert.rejects(quicklook.generateDocument(canvas, { size: { maxEdge: 0 } }), QuicklookInputError);
  await quicklook.dispose();
});

test("generateDocument without Chromium is a dependency error, and starts nothing", async () => {
  const quicklook = createQuicklook({ binaries: { chromium: false } });
  await assert.rejects(quicklook.generateDocument(canvas), (error: Error) => {
    assert.ok(error instanceof QuicklookDependencyError);
    assert.match(error.message, /Chromium/);
    return true;
  });
  await quicklook.dispose();
});

test("dispose with no document drawn does nothing", async () => {
  const quicklook = createQuicklook();
  await quicklook.dispose();
  await quicklook.dispose();
});
