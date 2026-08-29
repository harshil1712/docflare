/**
 * Document ingestion as a durable Cloudflare Workflow.
 *
 * One bounded-memory step per phase; per-page OCR steps get their own retry
 * policy, so a flaky vision call never re-runs the whole document — and a
 * Worker restart resumes from the last completed step.
 *
 * Upload route: store original in R2 → INGESTION.create({ params }) → return
 * "indexing" within milliseconds. This workflow does the rest.
 */

import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { WORKFLOW, R2_PATHS, METADATA_PATH } from "../lib/config";
import { classifyDocument, extractPageText, assembleMarkdown } from "../lib/pdf-extract";
import { extractPageImage } from "../lib/pdf-images";
import { transcribePage } from "../lib/vision";
import { triggerAISearchSync } from "../lib/ai-search-sync";

export interface IngestionParams {
	originalKey: string;
	markdownKey: string;
	fileName: string;
	uploadedAt: number;
}

/** Small, JSON-serializable step payloads only — never image bytes. */
interface RoutingResult {
	pdfType: string;
	pageCount: number;
	confidence: number;
	pagesNeedingOcr: number[];
	nativePages: { page: number; markdown: string }[];
	ocrPagesTruncated: boolean;
}

interface PageOcrResult {
	page: number;
	markdown: string;
	note?: string;
}

export class DocumentIngestion extends WorkflowEntrypoint<Env, IngestionParams> {
	async run(event: WorkflowEvent<IngestionParams>, step: WorkflowStep) {
		const { originalKey, markdownKey, fileName } = event.payload;

		// ---- Phase 1: classify + native extraction (pure WASM, ~ms) ----
		const routing = await step.do<RoutingResult>(
			"classify-extract",
			{
				retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
				timeout: "1 minute",
			},
			async () => {
				const object = await this.env.DOCS_BUCKET.get(originalKey);
				if (!object) {
					throw new NonRetryableError(`original not found: ${originalKey}`);
				}
				const bytes = new Uint8Array(await object.arrayBuffer());
				const routed = await classifyDocument(bytes);
				return {
					pdfType: routed.pdfType,
					pageCount: routed.pageCount,
					confidence: routed.confidence,
					pagesNeedingOcr: routed.pagesNeedingOcr,
					nativePages: routed.nativePages,
					ocrPagesTruncated: routed.ocrPagesTruncated,
				};
			},
		);

		// ---- Phase 2: one OCR step per scanned page (bounded memory, own retries) ----
		const ocrResults: PageOcrResult[] = [];
		for (const pageNum of routing.pagesNeedingOcr) {
			const result = await step.do<PageOcrResult>(
				`ocr-page-${pageNum}`,
				{
					retries: WORKFLOW.ocrStep.retries,
					timeout: WORKFLOW.ocrStep.timeout,
				},
				async () => {
					// Re-fetch per step: only this page's image is ever in memory.
					const object = await this.env.DOCS_BUCKET.get(originalKey);
					if (!object) {
						throw new NonRetryableError(`original not found: ${originalKey}`);
					}
					const bytes = new Uint8Array(await object.arrayBuffer());

					const { image, reason } = await extractPageImage(bytes, pageNum);
					if (!image) {
						// Flagged but no reachable pixels — try native text, else note it.
						const text = await extractPageText(bytes, pageNum);
						if (text.trim()) {
							return { page: pageNum, markdown: text, note: "flagged for OCR but native text was found" };
						}
						return { page: pageNum, markdown: "", note: reason ?? "no extractable page image" };
					}

					const { text } = await transcribePage(this.env.AI, image);
					if (!text.trim()) {
						// Empty transcription from a successful call — retryable signal.
						throw new Error(`vision model returned empty transcription for page ${pageNum}`);
					}
					return { page: pageNum, markdown: text };
				},
			);
			ocrResults.push(result);
		}

		// ---- Phase 3: assemble + persist ----
		const outcome = await step.do(
			"finalize",
			{
				retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
				timeout: "1 minute",
			},
			async () => {
				const markdown = assembleMarkdown(routing.nativePages, ocrResults);

				if (!markdown.trim()) {
					await this.writeStatus(markdownKey, "failed", {
						error: "No readable text extracted from PDF.",
					});
					return { status: "failed" as const };
				}

				const hasOcr = ocrResults.some((r) => !r.note);
				await this.env.DOCS_BUCKET.put(markdownKey, markdown, {
					httpMetadata: { contentType: "text/markdown; charset=utf-8" },
					customMetadata: {
						originalName: fileName,
						uploadedAt: String(event.payload.uploadedAt),
						status: "indexing",
						method: hasOcr ? "vision-ocr" : "native",
					},
				});
				return { status: "ok" as const };
			},
		);

		if (outcome.status !== "ok") {
			return outcome;
		}

		// ---- Phase 4: index (trigger sync, wait out indexing lag, then flip status) ----
		await step.do(
			"trigger-sync",
			{
				retries: { limit: 3, delay: "30 seconds", backoff: "linear" },
				timeout: "2 minutes",
			},
			async () => {
				await triggerAISearchSync(
					this.env as unknown as Env & {
						CLOUDFLARE_ACCOUNT_ID?: string;
						AI_SEARCH_API_TOKEN?: string;
					},
				);
			},
		);
		// AI Search syncs asynchronously — give indexing a window before
		// declaring the document searchable. (Sleeps are free: they don't count
		// against the step limit and the instance hibernates.)
		await step.sleep("wait-for-indexing", WORKFLOW.indexingSettleDelay);
		await step.do(
			"mark-indexed",
			{ retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
			async () => {
				await this.writeStatus(markdownKey, "indexed", {});
			},
		);

		return { status: "indexed" as const };
	}

	private async writeStatus(
		markdownKey: string,
		status: string,
		extra: Record<string, unknown>,
	) {
		const metadataKey = `${METADATA_PATH}${markdownKey.replace(R2_PATHS.documents, "")}.json`;
		await this.env.DOCS_BUCKET.put(
			metadataKey,
			JSON.stringify({ status, indexedAt: Date.now(), ...extra }),
			{ httpMetadata: { contentType: "application/json" } },
		);
	}
}
