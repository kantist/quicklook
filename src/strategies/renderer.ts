import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, normalize, resolve, sep } from "node:path";

import { createViewerMessage, VIEWER_CHANNEL } from "@dvina/artifact-renderer-protocol";
import mime from "mime-types";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

import { QuicklookDependencyError, QuicklookInputError, QuicklookRenderError, QuicklookTimeoutError, QuicklookUnsupportedError } from "../errors.js";
import { BrowserPool, type BrowserPoolState } from "../runtime/browser-pool.js";

import type {
  QuicklookDocumentFormat,
  QuicklookDocumentInput,
  QuicklookDocumentTheme,
  QuicklookRendererOptions,
  RuntimeCapabilities,
} from "../types.js";

export const DOCUMENT_FORMATS: readonly QuicklookDocumentFormat[] = ["canvas", "artboard", "insight"];

export const DEFAULT_RENDERER_CONCURRENCY = 1;
export const DEFAULT_RENDERER_IDLE_CLOSE_MS = 30_000;
export const DEFAULT_RENDERER_TIMEOUT_MS = 15_000;

/** The viewer is served on an origin of its own and the host page on another, as the app embeds it: a cross-origin frame. */
const HOST_ORIGIN = "http://host.quicklook.localhost";
const VIEWER_ORIGIN = "http://viewer.quicklook.localhost";
/** The insight presentations the viewer draws (`InsightPresentation` of `@dvina/artifact-renderer-core`). */
export const INSIGHT_PRESENTATIONS = [
  "Table",
  "Number",
  "Line",
  "Area",
  "VerticalBar",
  "HorizontalBar",
  "StackedBar",
  "Pie",
  "Donut",
  "Map",
  "Radar",
  "PolarArea",
  "Scatter",
] as const;
const MAX_VIEWPORT_EDGE = 4096;
const MAX_TITLE_LENGTH = 512;

const BROWSER_ARGS = [
  "--disable-dev-shm-usage",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-extensions",
  "--disable-sync",
  "--no-pings",
];
/**
 * With no network origin allowed, Chromium runs as the HTML strategy runs it: every connection goes to a proxy that
 * does not exist. The two origins above are answered by request interception before anything reaches the network.
 */
const OFFLINE_ARGS = ["--proxy-server=127.0.0.1:9", "--proxy-bypass-list=<-loopback>"];

export interface NormalizedDocumentInput {
  format: QuicklookDocumentFormat;
  /** The saved document, checked: a canvas or artboard snapshot, or an insight's render options. */
  document: Record<string, unknown>;
  title: string;
  theme: QuicklookDocumentTheme;
  language?: string;
  viewport?: { width: number; height: number };
}

export interface RendererDrawRequest {
  viewport: { width: number; height: number };
}

export interface RendererStrategy {
  readonly id: "renderer";
  /** Draws the document in the viewer and returns the PNG of the viewport. */
  draw(input: NormalizedDocumentInput, request: RendererDrawRequest, runtime: RuntimeCapabilities): Promise<Buffer>;
  readonly state: BrowserPoolState;
  dispose(): Promise<void>;
}

/**
 * Canvas pages, Artboards and Insights, which are not files: drawn by the artifact renderer's viewer, the same code the
 * user sees, in a shared headless Chromium. quicklook is a minimal host of the viewer protocol: it starts the viewer
 * with the theme and size, gives it the document read only (no live source, nothing answered), waits for
 * `viewer.painted` and takes the picture. Chromium starts on the first document and closes after `idleCloseMs`.
 */
export function createRendererStrategy(options: QuicklookRendererOptions = {}): RendererStrategy {
  const concurrency = options.concurrency ?? DEFAULT_RENDERER_CONCURRENCY;
  const idleCloseMs = options.idleCloseMs ?? DEFAULT_RENDERER_IDLE_CLOSE_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RENDERER_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new QuicklookInputError("renderer.timeoutMs must be a positive integer.");
  const networkOrigins = normalizeNetworkOrigins(options.networkOrigins);
  const args = networkOrigins.size > 0 ? BROWSER_ARGS : [...BROWSER_ARGS, ...OFFLINE_ARGS];
  let executablePath: string | undefined;

  const pool = new BrowserPool<Browser>({
    concurrency,
    idleCloseMs,
    launch: async () => {
      if (!executablePath) throw new QuicklookDependencyError("Chromium or Chrome is required to draw documents.");
      try {
        return await chromium.launch({ executablePath, headless: true, timeout: timeoutMs, env: {}, args });
      } catch (error) {
        throw new QuicklookDependencyError("Chromium could not be started to draw documents.", { cause: error as Error });
      }
    },
  });

  let viewerRoot: string | undefined;

  return {
    id: "renderer",
    get state() {
      return pool.state;
    },
    async draw(input, request, runtime) {
      if (!runtime.chromium.available || !runtime.chromium.path) {
        throw new QuicklookDependencyError("Chromium or Chrome is required to draw documents.");
      }
      if (input.format === "insight" && input.document.presentation === "Map" && networkOrigins.size === 0) {
        // Offline, a map draws its background and a few faint points, no land or labels: a picture worse than none.
        throw new QuicklookUnsupportedError("An insight map needs its tile server: allow it in renderer.networkOrigins.");
      }
      executablePath = runtime.chromium.path;
      viewerRoot ??= resolveViewerRoot(options.viewerDir);
      const root = viewerRoot;
      return pool.use((browser) => drawInViewer(browser, root, input, request.viewport, timeoutMs, networkOrigins));
    },
    dispose: () => pool.dispose(),
  };
}

function normalizeNetworkOrigins(origins: readonly string[] | undefined): Set<string> {
  const allowed = new Set<string>();
  for (const origin of origins ?? []) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new QuicklookInputError(`renderer.networkOrigins: ${origin} is not a URL.`);
    }
    if (url.protocol !== "https:" || url.origin !== origin.replace(/\/$/, "")) {
      throw new QuicklookInputError(`renderer.networkOrigins: ${origin} must be an https origin, such as https://tiles.openfreemap.org.`);
    }
    allowed.add(url.origin);
  }
  return allowed;
}

/**
 * The viewer's built site (`viewerRoot` of `@dvina/artifact-renderer-viewer`): the directory a host names, or the
 * installed package's `dist`.
 */
export function resolveViewerRoot(viewerDir?: string): string {
  let root = viewerDir;
  if (!root) {
    try {
      const manifest = createRequire(import.meta.url).resolve("@dvina/artifact-renderer-viewer/package.json");
      root = join(dirname(manifest), "dist");
    } catch {
      throw new QuicklookDependencyError(
        "The artifact viewer is required to draw documents: install @dvina/artifact-renderer-viewer or set renderer.viewerDir.",
      );
    }
  }
  if (!existsSync(join(root, "index.html"))) {
    throw new QuicklookDependencyError(`The artifact viewer build was not found at ${root} (no index.html).`);
  }
  return resolve(root);
}

export function normalizeDocumentInput(input: QuicklookDocumentInput, maxInputBytes: number): NormalizedDocumentInput {
  if (!isRecord(input)) throw new QuicklookInputError("The document input must be an object.");
  if (!DOCUMENT_FORMATS.includes(input.format)) {
    throw new QuicklookInputError(`format must be one of ${DOCUMENT_FORMATS.join(", ")}.`);
  }
  const document = input.document;
  if (!isRecord(document)) throw new QuicklookInputError("document must be a JSON object.");
  if (input.format === "canvas" && !Array.isArray(document.blocks)) {
    throw new QuicklookInputError("A canvas document needs its blocks: { blocks: [...] }.");
  }
  if (input.format === "artboard") {
    if (!isRecord(document.board)) throw new QuicklookInputError("An artboard document needs its board: { board: { frames, items, ... } }.");
    if (document.images !== undefined && (!isRecord(document.images) || !Object.values(document.images).every((url) => typeof url === "string"))) {
      throw new QuicklookInputError("An artboard's images map file ids to addresses: { [fileId]: url }.");
    }
  }
  if (input.format === "insight") {
    if (!INSIGHT_PRESENTATIONS.includes(document.presentation as never)) {
      throw new QuicklookInputError(`An insight needs its presentation, one of ${INSIGHT_PRESENTATIONS.join(", ")}.`);
    }
    if (!isRecord(document.result) || !isRecord(document.result.loadResponse)) {
      throw new QuicklookInputError("An insight needs its rows inline: result, Cube's serialized ResultSet ({ loadResponse, ... }).");
    }
    if (document.query !== undefined) throw new QuicklookInputError("An insight thumbnail draws inline rows only, never a query.");
  }

  let json: string;
  try {
    json = JSON.stringify(document);
  } catch (error) {
    throw new QuicklookInputError("document is not serializable as JSON.", { cause: error as Error });
  }
  if (Buffer.byteLength(json) > maxInputBytes) {
    throw new QuicklookInputError(`document is larger than ${maxInputBytes} bytes.`);
  }

  if (input.title !== undefined && (typeof input.title !== "string" || input.title.length > MAX_TITLE_LENGTH)) {
    throw new QuicklookInputError(`title must be a string of at most ${MAX_TITLE_LENGTH} characters.`);
  }
  if (input.language !== undefined && (typeof input.language !== "string" || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(input.language))) {
    throw new QuicklookInputError("language must be a BCP 47 tag such as tr or en-US.");
  }

  return {
    format: input.format,
    document,
    title: input.title?.trim() || input.format,
    theme: normalizeTheme(input.theme),
    language: input.language,
    viewport: input.viewport === undefined ? undefined : normalizeViewport(input.viewport),
  };
}

function normalizeTheme(theme: QuicklookDocumentInput["theme"]): QuicklookDocumentTheme {
  if (theme === undefined) return { mode: "light" };
  if (theme === "light" || theme === "dark") return { mode: theme };
  if (!isRecord(theme) || (theme.mode !== "light" && theme.mode !== "dark")) {
    throw new QuicklookInputError('theme must be "light", "dark" or { mode, tokens?, variables? }.');
  }
  const tokens = theme.tokens;
  if (tokens !== undefined && (!isRecord(tokens) || !Object.values(tokens).every((value) => typeof value === "string"))) {
    throw new QuicklookInputError("theme.tokens must map token names to strings.");
  }
  const variables = theme.variables;
  if (variables !== undefined && (!isRecord(variables) || !Object.values(variables).every((value) => typeof value === "string"))) {
    throw new QuicklookInputError("theme.variables must map CSS custom properties to strings.");
  }
  return { mode: theme.mode, ...(tokens ? { tokens } : {}), ...(variables ? { variables } : {}) };
}

function normalizeViewport(viewport: unknown): { width: number; height: number } {
  const valid = (value: unknown) => Number.isInteger(value) && (value as number) > 0 && (value as number) <= MAX_VIEWPORT_EDGE;
  if (!isRecord(viewport) || !valid(viewport.width) || !valid(viewport.height)) {
    throw new QuicklookInputError(`viewport must be { width, height } in whole pixels, at most ${MAX_VIEWPORT_EDGE}.`);
  }
  return { width: viewport.width as number, height: viewport.height as number };
}

/** What the host page posts to Node: each message the viewer frame sent it. */
type ViewerEvent = { channel?: unknown; instanceId?: unknown; type?: unknown; payload?: Record<string, unknown> };

async function drawInViewer(
  browser: Browser,
  viewerRoot: string,
  input: NormalizedDocumentInput,
  viewport: { width: number; height: number },
  timeoutMs: number,
  networkOrigins: ReadonlySet<string>,
): Promise<Buffer> {
  const instanceId = randomUUID();
  const documentId = randomUUID();
  let context: BrowserContext | undefined;

  try {
    context = await browser.newContext({
      viewport,
      screen: viewport,
      deviceScaleFactor: 1,
      colorScheme: input.theme.mode,
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === HOST_ORIGIN && url.pathname === "/") {
        return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: hostPage(instanceId, input.theme.mode) });
      }
      // Only what the host allowed leaves the machine (an insight map's tiles); the document itself is inline.
      if (networkOrigins.has(url.origin)) return route.continue();
      if (url.origin !== VIEWER_ORIGIN) return route.abort("blockedbyclient");
      const file = await readViewerFile(viewerRoot, url.pathname);
      return file
        ? route.fulfill({ status: 200, contentType: file.contentType, body: file.body })
        : route.fulfill({ status: 404, body: "" });
    });
    // Nothing live: a document that would open a socket finds none.
    await context.routeWebSocket(/.*/, (socket) => socket.close());

    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    page.setDefaultNavigationTimeout(timeoutMs);
    const paint = paintWaiter(page, instanceId, documentId, input, timeoutMs);
    // A failure before the page is open is still awaited below, never left unhandled.
    paint.done.catch(() => undefined);
    await page.exposeFunction("__quicklookReceive", paint.receive);
    await page.goto(`${HOST_ORIGIN}/`, { waitUntil: "domcontentloaded" });
    await paint.done;

    return await page.screenshot({ type: "png", animations: "disabled", caret: "hide" });
  } catch (error) {
    if (error instanceof QuicklookUnsupportedError || error instanceof QuicklookRenderError || error instanceof QuicklookDependencyError) {
      throw error;
    }
    throw new QuicklookRenderError("Failed to draw the document in the viewer.", { cause: error as Error });
  } finally {
    await context?.close().catch(() => undefined);
  }
}

/**
 * Speaks the viewer protocol from Node through the host page (docs/headless.md of the artifact renderer): on
 * `viewer.ready` it sends `viewer.init`, answers any request with `no-handler`, and resolves at the first
 * `viewer.painted` after `viewer.document-loaded`, which the viewer posts only once the document is drawn as it will
 * stay (fonts, pictures, the chart's render, the map's tiles).
 */
function paintWaiter(
  page: Page,
  instanceId: string,
  documentId: string,
  input: NormalizedDocumentInput,
  timeoutMs: number,
): { done: Promise<void>; receive: (event: ViewerEvent) => void } {
  let receive: (event: ViewerEvent) => void = () => undefined;
  const done = new Promise<void>((resolve, reject) => {
    let initSent = false;
    let loaded = false;
    let done = false;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve();
    };
    const deadline = setTimeout(
      () => finish(new QuicklookTimeoutError(`The viewer did not draw the ${input.format} within ${timeoutMs} ms.`)),
      timeoutMs,
    );
    const post = (type: string, payload: object) =>
      page
        .evaluate(
          (m) => (globalThis as { __quicklookPost?: (m: unknown) => void }).__quicklookPost?.(m),
          // The pinned protocol's types may predate a format the viewer build knows: the message is built, not checked.
          createViewerMessage({ instanceId, type, payload } as never) as object,
        )
        .catch(() => undefined);

    const onEvent = async (event: ViewerEvent) => {
      if (done || event.channel !== VIEWER_CHANNEL || event.instanceId !== instanceId) return;
      const payload = event.payload ?? {};
      switch (event.type) {
        case "viewer.ready":
          if (initSent) return;
          initSent = true;
          await post("viewer.init", {
            document: viewerDocument(documentId, input),
            theme: input.theme,
            host: { name: "quicklook", origin: HOST_ORIGIN, sdkVersion: "quicklook" },
          });
          return;
        case "viewer.widget-request":
          // An inline document asks nothing; should a viewer ask anyway, a thumbnail has no user, mentions or assets.
          await post("viewer.widget-response", {
            requestId: String(payload.requestId),
            error: { code: "no-handler", message: "Not answered while drawing a thumbnail." },
          });
          return;
        case "viewer.document-loaded":
          if (payload.documentId === documentId) loaded = true;
          return;
        case "viewer.painted":
          if (loaded && payload.documentId === documentId) finish();
          return;
        case "viewer.unsupported":
          if (payload.documentId !== undefined && payload.documentId !== documentId) return;
          finish(new QuicklookUnsupportedError(`The viewer cannot draw this ${input.format}: ${String(payload.message ?? payload.reason)}`));
          return;
        case "viewer.error":
          if (payload.documentId !== undefined && payload.documentId !== documentId) return;
          if (payload.recoverable === true) return;
          finish(new QuicklookRenderError(`The viewer failed to draw the ${input.format}: ${String(payload.message)} (${String(payload.code)}).`));
          return;
        case "viewer.telemetry":
          // A viewer that does not know the format refuses the whole init as an invalid message.
          if (initSent && payload.name === "viewer.parent-message.ignored") {
            finish(new QuicklookUnsupportedError(`This viewer build does not accept the ${input.format} format (it refused the init).`));
          }
          return;
        default:
          return;
      }
    };

    receive = (event) => void onEvent(event);
    page.on("crash", () => finish(new QuicklookRenderError("The viewer page crashed.")));
  });
  return { done, receive: (event) => receive(event) };
}

/**
 * The document as the viewer opens it headless: inline, nothing fetched and nothing asked, drawn as a card's picture
 * (`thumbnail`: a chart without its reading aids or animation, a map without its panel).
 */
export function viewerDocument(documentId: string, input: NormalizedDocumentInput) {
  const options =
    input.format === "insight"
      ? { insight: input.document }
      : { editor: { readOnly: true, title: input.title, snapshot: input.document } };
  return {
    id: documentId,
    name: input.title,
    format: input.format,
    source: { kind: "inline" },
    renderOptions: { thumbnail: true, ...(input.language ? { language: input.language } : {}), ...options },
  };
}

/** The host page: the viewer in a frame filling the window, and a relay of messages between it and Node. */
function hostPage(instanceId: string, themeMode: "light" | "dark"): string {
  const src = new URL(`${VIEWER_ORIGIN}/`);
  src.searchParams.set("instanceId", instanceId);
  src.searchParams.set("parentOrigin", HOST_ORIGIN);
  src.searchParams.set("themeMode", themeMode);
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden;background:${themeMode === "dark" ? "#000" : "#fff"}}iframe{display:block;border:0;width:100%;height:100%}</style></head>
<body><iframe id="viewer" src="${src.href}"></iframe><script>
const frame = document.getElementById("viewer");
window.__quicklookPost = (message) => frame.contentWindow.postMessage(message, ${JSON.stringify(VIEWER_ORIGIN)});
window.addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow || event.origin !== ${JSON.stringify(VIEWER_ORIGIN)}) return;
  window.__quicklookReceive(event.data);
});
</script></body></html>`;
}

async function readViewerFile(root: string, pathname: string): Promise<{ body: Buffer; contentType: string } | undefined> {
  let relative: string;
  try {
    relative = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
  } catch {
    return undefined;
  }
  const path = normalize(join(root, relative));
  if (path !== root && !path.startsWith(root.endsWith(sep) ? root : root + sep)) return undefined;
  const file = await readFileIfAny(path);
  // As the viewer is served (docs/headless.md): a path that names no file of the build falls back to index.html, a
  // missing asset (a path with an extension) is a 404.
  if (file || /\.[A-Za-z0-9]+$/.test(relative)) return file;
  return readFileIfAny(join(root, "index.html"));
}

async function readFileIfAny(path: string): Promise<{ body: Buffer; contentType: string } | undefined> {
  try {
    if (!(await stat(path)).isFile()) return undefined;
    return { body: await readFile(path), contentType: mime.contentType(path.split(sep).at(-1) ?? "") || "application/octet-stream" };
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
