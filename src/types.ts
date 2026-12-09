export type QuicklookOutputFormat = "webp" | "png";

export type QuicklookSourceKind = "image" | "video" | "pdf" | "office" | "html" | "text" | "epub" | "document" | "unknown";

export type QuicklookFit = "contain" | "cover";

export type ProbeFailureReason =
  | "unsupported_format"
  | "missing_dependency"
  | "input_too_large"
  | "invalid_input";

export interface QuicklookPathInput {
  path: string;
  filename?: string;
  mimeType?: string;
}

export interface QuicklookBufferInput {
  buffer: Buffer;
  filename: string;
  mimeType?: string;
}

export interface QuicklookStreamInput {
  stream: ReadableStream<Uint8Array> | NodeJS.ReadableStream;
  filename: string;
  mimeType?: string;
  size?: number;
}

export type QuicklookInput = QuicklookPathInput | QuicklookBufferInput | QuicklookStreamInput;

export type QuicklookSizeRequest = { maxEdge: number } | { width: number; height: number; fit?: QuicklookFit };

export type QuicklookPageSelection = number | readonly number[] | "all";

export interface QuicklookRequest {
  size?: QuicklookSizeRequest;
  format?: QuicklookOutputFormat;
  page?: QuicklookPageSelection;
  noUpscale?: boolean;
  /**
   * Lets an HTML input run its scripts. Only for HTML the caller built itself and guards with its own
   * Content-Security-Policy; an uploaded page never runs any. Files and the network stay closed either way.
   */
  trustedHtmlScripts?: boolean;
}

export interface QuicklookMetadata {
  page?: number;
  pageCount?: number;
  durationMs?: number;
}

export interface QuicklookResult {
  buffer: Buffer;
  mimeType: "image/webp" | "image/png";
  width: number;
  height: number;
  strategy: string;
  sourceKind: QuicklookSourceKind;
  meta?: QuicklookMetadata;
}

export interface QuicklookBatchResult {
  items: QuicklookResult[];
  meta?: QuicklookMetadata;
}

export interface ProbeResult {
  supported: boolean;
  sourceKind: QuicklookSourceKind;
  strategyId?: string;
  mimeType?: string;
  extension?: string;
  reason?: ProbeFailureReason;
  details?: string;
}

export interface RuntimeBinaryCapability {
  name: string;
  available: boolean;
  path?: string;
  version?: string;
  disabled?: boolean;
}

export interface RuntimeCapabilities {
  ffmpeg: RuntimeBinaryCapability;
  pdftocairo: RuntimeBinaryCapability;
  pdftoppm: RuntimeBinaryCapability;
  libreoffice: RuntimeBinaryCapability;
  chromium: RuntimeBinaryCapability;
  /** libheif's decoder (`heif-dec`, or `heif-convert` before libheif 1.17), for HEIC and HEIF photos. */
  heif: RuntimeBinaryCapability;
}

export interface QuicklookBinaryOptions {
  ffmpeg?: string | false;
  pdftocairo?: string | false;
  pdftoppm?: string | false;
  libreoffice?: string | false;
  chromium?: string | false;
  heif?: string | false;
}

export interface QuicklookLimits {
  timeoutMs?: number;
  maxInputBytes?: number;
}

export interface NormalizedQuicklookLimits {
  timeoutMs: number;
  maxInputBytes: number;
}

export type NormalizedQuicklookSizeRequest =
  | { mode: "max-edge"; maxEdge: number }
  | { mode: "box"; width: number; height: number; fit: QuicklookFit };

export interface NormalizedQuicklookRequest {
  size: NormalizedQuicklookSizeRequest;
  format: QuicklookOutputFormat;
  page: number;
  noUpscale: boolean;
  trustedHtmlScripts: boolean;
}

export interface ResolvedInput {
  inputKind: "path" | "buffer" | "stream";
  path: string;
  filename: string;
  declaredMimeType?: string;
  detectedMimeType?: string;
  mimeType?: string;
  extension?: string;
  sourceKind: QuicklookSourceKind;
  sizeInBytes: number;
}

export interface ProbeInput {
  inputKind: "path" | "buffer" | "stream";
  path?: string;
  filename: string;
  declaredMimeType?: string;
  detectedMimeType?: string;
  mimeType?: string;
  extension?: string;
  sourceKind: QuicklookSourceKind;
  sizeInBytes?: number;
}

export interface StrategyRenderContext {
  input: ResolvedInput;
  request: NormalizedQuicklookRequest;
  runtime: RuntimeCapabilities;
  workDir: string;
  limits: NormalizedQuicklookLimits;
}

export interface StrategyRenderResult {
  path?: string;
  buffer?: Buffer;
  sourceKind?: QuicklookSourceKind;
  meta?: QuicklookMetadata;
}

export interface StrategyRenderBatchResult {
  items: StrategyRenderResult[];
  meta?: QuicklookMetadata;
}

export interface QuicklookStrategy {
  id: string;
  priority: number;
  match(input: ProbeInput | ResolvedInput, runtime: RuntimeCapabilities): Promise<number | null> | number | null;
  render(context: StrategyRenderContext): Promise<StrategyRenderResult>;
  renderBatch?(context: StrategyRenderContext, pageSelection: readonly number[] | "all"): Promise<StrategyRenderBatchResult>;
}

/** A document the artifact renderer draws (no file): a Canvas page, an Artboard, an Insight. */
export type QuicklookDocumentFormat = "canvas" | "artboard" | "insight";

/** The viewer's theme (`ViewerTheme` of `@dvina/artifact-renderer-core`). */
export interface QuicklookDocumentTheme {
  mode: "light" | "dark";
  /** The viewer's own tokens: `surface`, `surfaceMuted`, `text`, `accent`. */
  tokens?: Record<string, string>;
  /** CSS custom properties the viewer sets (an editor's design tokens: `--background`, `--primary`, `--chart-1` …). */
  variables?: Record<string, string>;
}

export interface QuicklookDocumentInput {
  format: QuicklookDocumentFormat;
  /**
   * The saved document, inline and read only (docs/headless.md of the artifact renderer):
   * - canvas: `{ blocks: [...] }` (Plate's value);
   * - artboard: `{ board, images? }` (`images`: `{ [fileId]: url }`; data: URLs keep the page offline);
   * - insight: `{ presentation, result, pivot?, chartOptions?, identifier? }` (`result`: Cube's serialized ResultSet).
   */
  document: Record<string, unknown>;
  title?: string;
  /** `"light"` (default), `"dark"`, or the viewer theme with tokens. */
  theme?: "light" | "dark" | QuicklookDocumentTheme;
  /** BCP 47 (`"tr"`, `"en"`): the viewer's own words. */
  language?: string;
  /** The window the viewer lays the document out in, in CSS pixels. Default: from the requested size (4:3 for `maxEdge`). */
  viewport?: { width: number; height: number };
}

/** As a file request, without pages or HTML scripts: one picture per document. */
export type QuicklookDocumentRequest = Pick<QuicklookRequest, "size" | "format" | "noUpscale">;

export interface QuicklookRendererOptions {
  /** The viewer's built site (its `index.html` and assets). Default: the installed `@dvina/artifact-renderer-viewer` package's `dist`. */
  viewerDir?: string;
  /** Documents drawn at once in the one shared Chromium. Default 1. */
  concurrency?: number;
  /** Chromium closes this long after its last document. Default 30 000 ms. */
  idleCloseMs?: number;
  /** From opening the viewer to its paint. Default 15 000 ms. */
  timeoutMs?: number;
  /**
   * https origins the viewer page may reach. None by default: the page is offline (an inline document needs nothing).
   * An insight map draws its tiles from them: `["https://tiles.openfreemap.org"]` for the viewer's default tiles.
   */
  networkOrigins?: string[];
}

export interface QuicklookOptions {
  binaries?: QuicklookBinaryOptions;
  limits?: QuicklookLimits;
  strategies?: QuicklookStrategy[];
  /** The `renderer` strategy (documents through the artifact viewer). Chromium starts only on the first document. */
  renderer?: QuicklookRendererOptions;
}

export interface NormalizedQuicklookOptions {
  binaries: QuicklookBinaryOptions;
  limits: NormalizedQuicklookLimits;
  strategies: QuicklookStrategy[];
}

export interface QuicklookInstance {
  generate(input: QuicklookInput, request?: QuicklookRequest): Promise<QuicklookBatchResult>;
  probe(input: QuicklookInput): Promise<ProbeResult>;
  getRuntimeCapabilities(): Promise<RuntimeCapabilities>;
  /** Draws a renderer document (canvas, artboard, insight) through the artifact viewer. */
  generateDocument(input: QuicklookDocumentInput, request?: QuicklookDocumentRequest): Promise<QuicklookResult>;
  /** Closes the renderer's Chromium if it is open; later documents start it again. */
  dispose(): Promise<void>;
}
