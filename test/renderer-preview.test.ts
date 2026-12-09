import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import sharp from "sharp";

import { createQuicklook, QuicklookRenderError, QuicklookTimeoutError, QuicklookUnsupportedError } from "../src/index.ts";
import { detectRuntimeCapabilities } from "../src/runtime/detect.ts";
import { createRendererStrategy, normalizeDocumentInput, resolveViewerRoot } from "../src/strategies/renderer.ts";

import type { QuicklookDocumentInput, QuicklookInstance, QuicklookRendererOptions } from "../src/index.ts";

// Real documents are drawn by the artifact renderer's viewer build (@dvina/artifact-renderer-viewer, its headless
// mode). The protocol stub only misbehaves on purpose, for the error paths.
const STUB_VIEWER = fileURLToPath(new URL("./fixtures/stub-viewer", import.meta.url));
const fixture = async (name: string) =>
  JSON.parse(await readFile(new URL(`./fixtures/renderer/${name}.json`, import.meta.url), "utf8")) as Record<string, Record<string, unknown>>;

function viewerBuilt(): boolean {
  try {
    resolveViewerRoot();
    return true;
  } catch {
    return false;
  }
}

async function setup(
  context: test.TestContext,
  options: QuicklookRendererOptions = {},
  needs: { viewer?: boolean } = { viewer: true },
): Promise<QuicklookInstance | undefined> {
  const quicklook = createQuicklook({ renderer: { timeoutMs: 15_000, idleCloseMs: 200, ...options } });
  if (!(await quicklook.getRuntimeCapabilities()).chromium.available) {
    context.skip("Chromium is not available in this environment.");
    return undefined;
  }
  if (needs.viewer && !viewerBuilt()) {
    context.skip("The artifact viewer is not built (pnpm --filter @dvina/artifact-renderer-viewer build).");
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

async function assertDrawn(buffer: Buffer) {
  const { channels } = await sharp(buffer).stats();
  assert.ok(channels.some((channel) => channel.stdev > 5), "the picture is not one flat colour");
}

async function samples(): Promise<Array<[string, QuicklookDocumentInput]>> {
  const results = await fixture("insight-results");
  return [
    ["canvas", { format: "canvas", document: await fixture("canvas"), title: "Q3 plan" }],
    ["artboard", { format: "artboard", document: await fixture("artboard"), title: "Onboarding" }],
    ["insight line", { format: "insight", document: { presentation: "Line", result: results.sales! } }],
    ["insight donut", { format: "insight", document: { presentation: "Donut", result: results.byCity! } }],
    ["insight table", { format: "insight", document: { presentation: "Table", result: results.sales! } }],
    ["insight number", { format: "insight", document: { presentation: "Number", result: results.total! } }],
  ];
}

test("draws canvas, artboard and insight documents with the real viewer", async (context) => {
  const quicklook = await setup(context);
  if (!quicklook) return;
  for (const [name, input] of await samples()) {
    const result = await quicklook.generateDocument(input, { size: { maxEdge: 512 }, format: "webp" });
    assert.equal(result.strategy, "renderer", name);
    assert.equal(result.sourceKind, "document", name);
    assert.equal(result.mimeType, "image/webp", name);
    assert.deepEqual([result.width, result.height], [512, 384], name);
    await assertDrawn(result.buffer);
  }
});

test("draws the dark theme darker than the light one", async (context) => {
  const quicklook = await setup(context);
  if (!quicklook) return;
  const document = await fixture("canvas");
  const light = await quicklook.generateDocument({ format: "canvas", document, theme: "light" }, { format: "png" });
  const dark = await quicklook.generateDocument({ format: "canvas", document, theme: { mode: "dark" } }, { format: "png" });
  assert.ok((await brightness(light.buffer)) > 200);
  assert.ok((await brightness(dark.buffer)) < 60);
});

test("draws in a box of the asked proportions", async (context) => {
  const quicklook = await setup(context);
  if (!quicklook) return;
  const results = await fixture("insight-results");
  const result = await quicklook.generateDocument(
    { format: "insight", document: { presentation: "VerticalBar", result: results.byCity! } },
    { size: { width: 400, height: 200, fit: "cover" }, format: "png" },
  );
  assert.deepEqual([result.width, result.height], [400, 200]);
});

test("refuses a map while the page is offline: it would draw no land", async (context) => {
  const quicklook = await setup(context);
  if (!quicklook) return;
  const results = await fixture("insight-results");
  await assert.rejects(
    quicklook.generateDocument({ format: "insight", document: { presentation: "Map", result: results.geo! } }),
    (error: Error) => error instanceof QuicklookUnsupportedError && /networkOrigins/.test(error.message),
  );
});

test("draws a map with its tile server allowed", { skip: process.env.QUICKLOOK_NETWORK_TESTS !== "1" && "set QUICKLOOK_NETWORK_TESTS=1 (reaches tiles.openfreemap.org)" }, async (context) => {
  const quicklook = await setup(context, { networkOrigins: ["https://tiles.openfreemap.org"] });
  if (!quicklook) return;
  const results = await fixture("insight-results");
  const result = await quicklook.generateDocument({ format: "insight", document: { presentation: "Map", result: results.geo! } });
  await assertDrawn(result.buffer);
});

test("refuses network origins that are not https origins", () => {
  assert.throws(() => createRendererStrategy({ networkOrigins: ["http://tiles.example.com"] }), /https origin/);
  assert.throws(() => createRendererStrategy({ networkOrigins: ["https://tiles.example.com/v1"] }), /https origin/);
  assert.throws(() => createRendererStrategy({ networkOrigins: ["tiles"] }), /not a URL/);
});

// Error paths, with the protocol stub.

const stub = (context: test.TestContext, options: QuicklookRendererOptions = {}) =>
  setup(context, { viewerDir: STUB_VIEWER, timeoutMs: 3_000, ...options }, {});
const named = (title: string): QuicklookDocumentInput => ({ format: "canvas", document: { blocks: [] }, title });

test("takes the picture only at a paint after document-loaded", async (context) => {
  const quicklook = await stub(context);
  if (!quicklook) return;
  const started = Date.now();
  await quicklook.generateDocument(named("paint-before-load"));
  assert.ok(Date.now() - started >= 300, "the paint before the load was not taken");
});

test("answers the viewer's requests with no-handler", async (context) => {
  const quicklook = await stub(context);
  if (!quicklook) return;
  const result = await quicklook.generateDocument(named("ask"));
  assert.equal(result.strategy, "renderer");
});

test("the page reaches no network", async (context) => {
  const quicklook = await stub(context);
  if (!quicklook) return;
  await quicklook.generateDocument(named("network"));
});

test("a viewer that never paints times out", async (context) => {
  const quicklook = await stub(context, { timeoutMs: 1_000 });
  if (!quicklook) return;
  await assert.rejects(quicklook.generateDocument(named("never-paint")), QuicklookTimeoutError);
});

test("a viewer error is a render error, a refusal unsupported", async (context) => {
  const quicklook = await stub(context);
  if (!quicklook) return;
  await assert.rejects(quicklook.generateDocument(named("fail")), (error: Error) => {
    assert.ok(error instanceof QuicklookRenderError && !(error instanceof QuicklookTimeoutError));
    assert.match(error.message, /Stub failure/);
    return true;
  });
  await assert.rejects(quicklook.generateDocument(named("unsupported")), QuicklookUnsupportedError);
  await assert.rejects(quicklook.generateDocument(named("refuse-init")), /does not accept the canvas format/);
});

test("shares one Chromium across documents, closes it when idle and starts it again", async (context) => {
  const runtime = await detectRuntimeCapabilities();
  if (!runtime.chromium.available) return context.skip("Chromium is not available in this environment.");
  const renderer = createRendererStrategy({ viewerDir: STUB_VIEWER, concurrency: 2, idleCloseMs: 300, timeoutMs: 8_000 });
  context.after(() => renderer.dispose());
  const input = normalizeDocumentInput(named("idle"), 1024 * 1024);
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
