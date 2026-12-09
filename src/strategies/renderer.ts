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
/** Where the viewer fetches the document (a `url` source on its own origin), answered here. */
const DOCUMENT_PATH = "/__quicklook/document.json";
/** After the last `viewer.painted`, how long nothing new must be drawn before the picture is taken. */
const SETTLE_MS = 300;
const MAX_VIEWPORT_EDGE = 4096;
const MAX_TITLE_LENGTH = 512;

/**
 * Chromium as the HTML strategy runs it: no environment of its own, and every connection sent to a proxy that does not
 * exist. The two origins above are answered by request interception before anything reaches the network.
 */
const BROWSER_ARGS = [
  "--disable-dev-shm-usage",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-extensions",
  "--disable-sync",
  "--no-pings",
  "--proxy-server=127.0.0.1:9",
  "--proxy-bypass-list=<-loopback>",
];

export interface NormalizedDocumentInput {
  format: QuicklookDocumentFormat;
  /** The document as JSON text, checked and measured once. */
  json: string;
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
  let executablePath: string | undefined;

  const pool = new BrowserPool<Browser>({
    concurrency,
    idleCloseMs,
    launch: async () => {
      if (!executablePath) throw new QuicklookDependencyError("Chromium or Chrome is required to draw documents.");
      try {
        return await chromium.launch({ executablePath, headless: true, timeout: timeoutMs, env: {}, args: BROWSER_ARGS });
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
      executablePath = runtime.chromium.path;
      viewerRoot ??= resolveViewerRoot(options.viewerDir);
      const root = viewerRoot;
      return pool.use((browser) => drawInViewer(browser, root, input, request.viewport, timeoutMs));
    },
    dispose: () => pool.dispose(),
  };
}

/**
 * The viewer's built site: the directory a host names, or the pinned `@dvina/artifact-renderer-viewer` package's `dist`.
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
  if (input.format === "artboard" && !isRecord(document.board)) {
    throw new QuicklookInputError("An artboard document needs its board: { board: { frames, items, ... } }.");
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
    json,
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
      if (url.origin !== VIEWER_ORIGIN) return route.abort("blockedbyclient");
      if (url.pathname === DOCUMENT_PATH) {
        return route.fulfill({ status: 200, contentType: "application/json", body: input.json });
      }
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
 * Speaks the viewer protocol from Node through the host page: on `viewer.ready` it sends `viewer.init`, answers each
 * request with `no-handler`, and resolves once the document has painted and nothing more was drawn for SETTLE_MS.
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
    let settleTimer: NodeJS.Timeout | undefined;
    let done = false;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(settleTimer);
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
            host: { name: "quicklook", origin: HOST_ORIGIN, sdkVersion: "quicklook", editorRequests: 1 },
          });
          return;
        case "viewer.widget-request":
          // A thumbnail answers nothing: no user, no mentions, no assets beyond the document itself.
          await post("viewer.widget-response", {
            requestId: String(payload.requestId),
            error: { code: "no-handler", message: "Not answered while drawing a thumbnail." },
          });
          return;
        case "viewer.painted":
          if (payload.documentId !== documentId) return;
          clearTimeout(settleTimer);
          settleTimer = setTimeout(() => {
            void thumbnailState(page).then((state) => {
              if (state === "failed") finish(new QuicklookUnsupportedError(`The viewer has nothing to draw for this ${input.format}.`));
              else if (state === "pending") settleTimer = setTimeout(() => finish(), SETTLE_MS);
              else finish();
            });
          }, SETTLE_MS);
          return;
        case "viewer.unsupported":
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

/** The viewer's own thumbnail mark, for the formats that set one (3D): `ready`, `failed`, `pending`, or none. */
async function thumbnailState(page: Page): Promise<string | undefined> {
  const frame = page.frames().find((candidate) => candidate.url().startsWith(VIEWER_ORIGIN));
  return frame
    ?.evaluate(() => (globalThis as unknown as { document: { querySelector(s: string): { getAttribute(n: string): string | null } | null } }).document.querySelector("[data-viewer-thumbnail]")?.getAttribute("data-viewer-thumbnail") ?? undefined)
    .catch(() => undefined);
}

/**
 * The document as the viewer opens it. Today a `url` source on the viewer's origin, the read-only snapshot the
 * viewer already takes; once the renderer's static mode lands this is where the inline source goes.
 */
export function viewerDocument(documentId: string, input: NormalizedDocumentInput) {
  return {
    id: documentId,
    name: input.title,
    format: input.format,
    mimeType: "application/json",
    source: { kind: "url", url: `${VIEWER_ORIGIN}${DOCUMENT_PATH}` },
    renderOptions: {
      thumbnail: true,
      editor: { readOnly: true, title: input.title },
      ...(input.language ? { language: input.language } : {}),
    },
  };
}

/** The host page: the viewer in a frame filling the window, and a relay of messages between it and Node. */
function hostPage(instanceId: string, themeMode: "light" | "dark"): string {
  const src = new URL(`${VIEWER_ORIGIN}/index.html`);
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
