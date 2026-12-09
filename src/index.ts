export { createQuicklook } from "./quicklook.js";
// Strategies a host adds for files only it can draw (`createQuicklook({ strategies: [...] })`); not defaults.
export { createArchiveStrategy, readZipSummary, zipPosterSvg, type ZipSummary } from "./strategies/archive.js";
export {
  DEFAULT_RENDERER_CONCURRENCY,
  DEFAULT_RENDERER_IDLE_CLOSE_MS,
  DEFAULT_RENDERER_TIMEOUT_MS,
  DOCUMENT_FORMATS,
} from "./strategies/renderer.js";
export { createViewerStrategy, type ViewerStrategyOptions, type ViewerThumbnailFormat } from "./strategies/viewer.js";

export {
  QuicklookDependencyError,
  QuicklookError,
  QuicklookInputError,
  QuicklookRenderError,
  QuicklookTimeoutError,
  QuicklookUnsupportedError,
} from "./errors.js";

export type {
  NormalizedQuicklookLimits,
  NormalizedQuicklookRequest,
  ProbeFailureReason,
  ProbeInput,
  ProbeResult,
  QuicklookBinaryOptions,
  QuicklookBatchResult,
  QuicklookDocumentFormat,
  QuicklookDocumentInput,
  QuicklookDocumentRequest,
  QuicklookDocumentTheme,
  QuicklookFit,
  QuicklookInput,
  QuicklookInstance,
  QuicklookLimits,
  QuicklookMetadata,
  QuicklookOptions,
  QuicklookOutputFormat,
  QuicklookPageSelection,
  QuicklookRendererOptions,
  QuicklookRequest,
  QuicklookResult,
  QuicklookSizeRequest,
  QuicklookSourceKind,
  QuicklookStrategy,
  ResolvedInput,
  RuntimeBinaryCapability,
  RuntimeCapabilities,
  StrategyRenderContext,
  StrategyRenderBatchResult,
  StrategyRenderResult,
} from "./types.js";
