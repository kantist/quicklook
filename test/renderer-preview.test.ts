import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { setTimeout as sleep } from "node:timers/promises";

import sharp from "sharp";

import { createQuicklook, QuicklookRenderError, QuicklookTimeoutError, QuicklookUnsupportedError } from "../src/index.ts";

import { detectRuntimeCapabilities } from "../src/runtime/detect.ts";
import { createRendererStrategy, normalizeDocumentInput } from "../src/strategies/renderer.ts";

import type { QuicklookDocumentFormat, QuicklookInstance } from "../src/index.ts";

// The artifact viewer does not draw canvas, artboard or insight documents in a static mode yet: until it does, a stub
// viewer that speaks the same protocol stands in for it. The pinned viewer package is checked as it is today.
const STUB_VIEWER = fileURLToPath(new URL("./fixtures/stub-viewer", import.meta.url));
const fixture = async (name: string) =>
  JSON.parse(await readFile(new URL(`./fixtures/renderer/${name}.json`, import.meta.url), "utf8")) as Record<string, unknown>;

async function withChromium(context: test.TestContext, viewerDir?: string): Promise<QuicklookInstance | undefined> {
  const quicklook = createQuicklook({ renderer: { viewerDir, timeoutMs: 8_000, idleCloseMs: 200 } });
  if (!(await quicklook.getRuntimeCapabilities()).chromium.available) {
    context.skip("Chromium is not available in this environment.");
    return undefined;
  }
  context.after(() => quicklook.dispose());
  return quicklook;
}

/** The mean brightness of a picture, 0 (black) to 255 (white). */
async function brightness(buffer: Buffer): Promise<number> {
  const { channels } = await sharp(buffer).removeAlpha().stats();
  return channels.reduce((sum, channel) => sum + channel.mean, 0) / channels.length;
}

for (const format of ["canvas", "artboard", "insight"] as QuicklookDocumentFormat[]) {
  test(`draws a ${format} through the viewer protocol`, async (context) => {
    const quicklook = await withChromium(context, STUB_VIEWER);
    if (!quicklook) return;

    const result = await quicklook.generateDocument(
      { format, document: await fixture(format), title: `Sample ${format}` },
      { size: { maxEdge: 512 }, format: "webp" },
    );
    assert.equal(result.strategy, "renderer");
    assert.equal(result.sourceKind, "document");
    assert.equal(result.mimeType, "image/webp");
    assert.equal(result.width, 512);
    assert.equal(result.height, 384);
    // Something was drawn: not a blank page.
    const { channels } = await sharp(result.buffer).stats();
    assert.ok(channels.some((channel) => channel.stdev > 5), "the picture is not one flat colour");
  });
}

test("draws the dark theme darker than the light one", async (context) => {
  const quicklook = await withChromium(context, STUB_VIEWER);
  if (!quicklook) return;
  const document = await fixture("canvas");
  const light = await quicklook.generateDocument({ format: "canvas", document, theme: "light" }, { format: "png" });
  const dark = await quicklook.generateDocument({ format: "canvas", document, theme: { mode: "dark" } }, { format: "png" });
  assert.ok((await brightness(light.buffer)) > 200);
  assert.ok((await brightness(dark.buffer)) < 60);
});

test("draws in a box of the asked proportions", async (context) => {
  const quicklook = await withChromium(context, STUB_VIEWER);
  if (!quicklook) return;
  const result = await quicklook.generateDocument(
    { format: "insight", document: await fixture("insight") },
    { size: { width: 400, height: 200, fit: "cover" }, format: "png" },
  );
  assert.equal(result.width, 400);
  assert.equal(result.height, 200);
});

test("answers the viewer's requests with no-handler and still draws", async (context) => {
  const quicklook = await withChromium(context, STUB_VIEWER);
  if (!quicklook) return;
  const result = await quicklook.generateDocument({ format: "canvas", document: { stub: "ask", blocks: [] } });
  assert.equal(result.strategy, "renderer");
});

test("the viewer reaches no network", async (context) => {
  const quicklook = await withChromium(context, STUB_VIEWER);
  if (!quicklook) return;
  // The stub fails the render if its fetch of an outside address gets through.
  const result = await quicklook.generateDocument({ format: "canvas", document: { stub: "network", blocks: [] } }, { format: "png" });
  assert.equal(result.mimeType, "image/png");
});

test("a viewer that never paints times out", async (context) => {
  const quicklook = createQuicklook({ renderer: { viewerDir: STUB_VIEWER, timeoutMs: 1_000, idleCloseMs: 100 } });
  if (!(await quicklook.getRuntimeCapabilities()).chromium.available) return context.skip("Chromium is not available in this environment.");
  context.after(() => quicklook.dispose());
  await assert.rejects(quicklook.generateDocument({ format: "canvas", document: { stub: "never-paint", blocks: [] } }), QuicklookTimeoutError);
});

test("a viewer error is a render error", async (context) => {
  const quicklook = await withChromium(context, STUB_VIEWER);
  if (!quicklook) return;
  await assert.rejects(quicklook.generateDocument({ format: "insight", document: { stub: "fail" } }), (error: Error) => {
    assert.ok(error instanceof QuicklookRenderError && !(error instanceof QuicklookTimeoutError));
    assert.match(error.message, /Stub failure/);
    return true;
  });
});

test("the pinned viewer package refuses a format it does not know yet, as unsupported", async (context) => {
  const quicklook = await withChromium(context);
  if (!quicklook) return;
  // @dvina/artifact-renderer-viewer 0.0.70 predates the canvas format; once a release draws it, this test changes.
  await assert.rejects(quicklook.generateDocument({ format: "canvas", document: await fixture("canvas") }), QuicklookUnsupportedError);
});

test("shares one Chromium across documents, closes it when idle and starts it again", async (context) => {
  const runtime = await detectRuntimeCapabilities();
  if (!runtime.chromium.available) return context.skip("Chromium is not available in this environment.");
  const renderer = createRendererStrategy({ viewerDir: STUB_VIEWER, concurrency: 2, idleCloseMs: 300, timeoutMs: 8_000 });
  context.after(() => renderer.dispose());
  const input = normalizeDocumentInput({ format: "insight", document: await fixture("insight") }, 1024 * 1024);
  const viewport = { width: 800, height: 600 };

  assert.equal(renderer.state.running, false, "nothing starts before the first document");
  await Promise.all([1, 2, 3, 4].map(() => renderer.draw(input, { viewport }, runtime)));
  assert.equal(renderer.state.launches, 1);
  assert.equal(renderer.state.running, true);

  await sleep(500);
  assert.equal(renderer.state.running, false, "closed after the idle time");

  await renderer.draw(input, { viewport }, runtime);
  assert.equal(renderer.state.launches, 2);
  await renderer.dispose();
  assert.equal(renderer.state.running, false);
});
