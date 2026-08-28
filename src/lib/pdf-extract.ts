/**
 * PDF text extraction — fully in-Worker, no containers, no fallback backends:
 *
 * 1. Classify (pdf-inspector WASM, ~1ms): TextBased / Scanned / Mixed, per page.
 * 2. Text pages: native extraction (pdf-inspector WASM, in-Worker, 0ms).
 * 3. Scanned pages: extract the embedded page image (pdf-lib) and OCR it with a
 *    Workers AI vision model (inference on Cloudflare GPUs — stays in-account).
 *
 * Replaces the old two-strategy flow that shipped scanned PDFs to a RapidOCR
 * Sandbox container. Pages whose pixels can't be reached (unsupported image
 * encodings) get a note, not a fallback service.
 */

import { classifyPdf, processPdf, initSync } from "@firecrawl/pdf-inspector-wasm";
import { EXTRACTION } from "./config";
import { extractPageImages } from "./pdf-images";
import { transcribePage } from "./vision";

/**
 * Initialize the WASM classifier per runtime:
 * - Cloudflare Workers: dynamic-import the .wasm (wrangler bundles it as a Module)
 * - Node/vitest: read the wasm file from node_modules and feed bytes to initSync
 *   (vite ≥8 treats static .wasm imports as WASM-ESM instances, which breaks tests)
 */
let wasmReady: Promise<void> | null = null;

function ensureWasm(): Promise<void> {
	wasmReady ??= (async () => {
		const isWorkers =
			typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
		if (isWorkers) {
			const wasm = await import("@firecrawl/pdf-inspector-wasm/pdf_inspector_wasm_bg.wasm");
			initSync({ module: wasm as unknown as WebAssembly.Module });
		} else {
			const { readFile } = await import("node:fs/promises");
			const { createRequire } = await import("node:module");
			const wasmPath = createRequire(import.meta.url).resolve(
				"@firecrawl/pdf-inspector-wasm/pdf_inspector_wasm_bg.wasm",
			);
			initSync({ module: await readFile(wasmPath) });
		}
	})();
	return wasmReady;
}

export interface PageExtraction {
	page: number;
	source: "native" | "vision-ocr";
	note?: string;
}

export interface PDFExtractionResult {
	fileName: string;
	markdown: string;
	/** Number of characters in the extracted text */
	length: number;
	/** Whether the extraction returned meaningful content */
	hasContent: boolean;
	/** Which extraction strategy produced the final markdown */
	method: "native" | "vision-ocr";
	/** Per-page provenance (present when the document needed routing) */
	pages?: PageExtraction[];
	/** Document-level classification from pdf-inspector */
	classification?: {
		pdfType: string;
		pageCount: number;
		confidence: number;
	};
	/** Wall-clock timing per stage (ms) */
	timing?: { classifyMs: number; extractMs: number; ocrMs: number; totalMs: number };
}

interface ExtractionEnv {
	AI: Ai;
}

export async function extractTextFromPDF(
	env: ExtractionEnv,
	pdfBytes: ArrayBuffer,
	fileName: string,
): Promise<PDFExtractionResult> {
	await ensureWasm();
	const bytes = new Uint8Array(pdfBytes);
	const t0 = Date.now();

	// ---- 1. Classify: document type + per-page OCR routing (pure WASM) ----
	const classification = classifyPdf(bytes);
	const classifyMs = Date.now() - t0;

	// ---- 2. Native extraction pass: text pages + the 1-indexed OCR list ----
	const t1 = Date.now();
	const native = processPdf(bytes, { includePageMarkers: true });
	const extractMs = Date.now() - t1;

	const pages: PageExtraction[] = [];
	let markdown = "";
	let method: PDFExtractionResult["method"] = "native";
	let ocrMs = 0;

	if (native.pagesNeedingOcr.length === 0) {
		// Pure text PDF — extraction happened entirely in-Worker.
		markdown = native.markdown ?? "";
		pages.push({ page: 0, source: "native" });
	} else {
		// Mixed or scanned: OCR the flagged pages via vision, extract text pages natively.
		const { images, unsupported } = await extractPageImages(bytes);
		const ocrPages = native.pagesNeedingOcr.slice(0, EXTRACTION.maxOcrPages);

		const ocrResults = await Promise.all(
			ocrPages.map(async (pageNum): Promise<{ page: number; markdown: string; source: PageExtraction["source"]; note?: string }> => {
				const image = images.get(pageNum);
				if (!image) {
					// Flagged for OCR but pixels aren't reachable (unsupported encoding).
					const fallback = processPdf(bytes, { pages: [pageNum] });
					const text = fallback.markdown ?? "";
					return {
						page: pageNum,
						markdown: text,
						source: "native",
						note: text.trim()
							? "flagged for OCR but native text was found"
							: `no extractable page image${unsupported.find((u) => u.page === pageNum) ? ` (${unsupported.find((u) => u.page === pageNum)?.reason})` : ""}`,
					};
				}
				const p0 = Date.now();
				const { text } = await transcribePage(env.AI, image);
				ocrMs += Date.now() - p0;
				return { page: pageNum, markdown: text, source: "vision-ocr" };
			}),
		);

		const ocrSet = new Set(ocrPages);
		for (let p = 1; p <= native.pageCount; p++) {
			if (ocrSet.has(p)) continue;
			const perPage = processPdf(bytes, { pages: [p] });
			if (perPage.markdown?.trim()) {
				pages.push({ page: p, source: "native" });
				markdown += `### Page ${p}\n\n${perPage.markdown}\n\n`;
			}
		}

		for (const result of ocrResults) {
			pages.push({ page: result.page, source: result.source, note: result.note });
			markdown += `### Page ${result.page}\n\n${result.markdown}\n\n`;
		}

		// Label by what actually produced the pages.
		method = ocrResults.some((r) => r.source === "vision-ocr") ? "vision-ocr" : "native";
	}

	markdown = markdown.trim();

	return {
		fileName,
		markdown,
		length: markdown.length,
		hasContent: markdown.length > 0,
		method,
		pages,
		classification: {
			pdfType: classification.pdfType,
			pageCount: classification.pageCount,
			confidence: classification.confidence,
		},
		timing: {
			classifyMs,
			extractMs,
			ocrMs,
			totalMs: Date.now() - t0,
		},
	};
}
