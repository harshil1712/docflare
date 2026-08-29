export const MODELS = {
  generation: "@cf/nvidia/nemotron-3-120b-a12b",
} as const;

/** AI Search instance name (configured in Cloudflare dashboard) */
export const AI_SEARCH_INSTANCE = "docsflare-search" as const;

/** R2 path prefixes */
export const R2_PATHS = {
  /** Original uploaded PDFs (excluded from AI Search indexing) */
  originals: "originals/",
  /** Extracted markdown files (indexed by AI Search) */
  documents: "documents/",
} as const;

/** Metadata keys for status tracking */
export const METADATA_PATH = "meta/";

/** Maximum file size per upload (50 MB) */
export const MAX_FILE_SIZE = 50 * 1024 * 1024;

/** Maximum number of files per upload */
export const MAX_FILE_COUNT = 10;

/** AI Search configuration */
export const AI_SEARCH = {
  /** Maximum number of search results to retrieve */
  maxResults: 8,
  /** Minimum relevance score threshold (0.0 - 1.0) */
  scoreThreshold: 0.15,
  /** Maximum messages to persist in chat history */
  maxPersistedMessages: 200,
} as const;

/** Extraction configuration */
export const EXTRACTION = {
  /** Workers AI vision model used to OCR scanned pages */
  visionModel: "@cf/google/gemma-4-26b-a4b-it",
  /** Max tokens for vision transcription — reasoning models burn budget fast, so headroom is required */
  visionMaxTokens: 16384,
  /** Disable reasoning for transcription tasks (a reasoning pass adds latency, not accuracy) */
  visionReasoningEffort: "none" as const,
  /** Safety cap: max scanned pages OCR'd per document */
  maxOcrPages: 20,
  /** Memory guard: skip raw-pixel decoding beyond this many pixels (≈ an A4 page at 400dpi RGB) */
  maxRawPixels: 30_000_000,
} as const;

/** Workflow (durable ingestion) configuration */
export const WORKFLOW = {
  /** Per-page OCR step: retries + timeout */
  ocrStep: {
    retries: { limit: 3, delay: "10 seconds", backoff: "exponential" as const },
    timeout: "5 minutes",
  },
  /** Wait for AI Search indexing after triggering sync, before declaring "indexed" */
  indexingSettleDelay: "45 seconds",
} as const;

/** Timeout configuration (in milliseconds) */
export const TIMEOUTS = {
  /** Document indexing window - how long to show "indexing" status */
  indexingWindowMs: 90_000,
  /** Delayed indexing window - when to mark as "delayed" */
  delayedWindowMs: 10 * 60_000,
  /** Document polling interval while documents are pending */
  documentPollIntervalMs: 30_000,
} as const;
