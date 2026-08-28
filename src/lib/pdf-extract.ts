/**
 * PDF text extraction — three in-Worker strategies, no containers:
 *
 * 1. Classify (pdf-inspector WASM, ~1ms): TextBased / Scanned / Mixed, per page.
 * 2. Text pages: native extraction (pdf-inspector WASM, in-Worker, 0ms).
 *    Thin results fall back to env.AI.toMarkdown() (network call, no container).
 * 3. Scanned pages: extract the embedded page image (pdf-lib) and OCR it with a
 *    Workers AI vision model (inference on Cloudflare GPUs — stays in-account).
 *
 * Replaces the old two-strategy flow that shipped scanned PDFs to a RapidOCR
 * Sandbox container.
 */

import wasmModule from "@firecrawl/pdf-inspector-wasm/pdf_inspector_wasm_bg.wasm";
import { classifyPdf, processPdf, initSync } from "@firecrawl/pdf-inspector-wasm";
import { EXTRACTION } from "./config";
import { extractPageImages } from "./pdf-images";
import { transcribePage } from "./vision";

// Initialize the WASM classifier. Under workerd/vite the import is a
// WebAssembly.Module; under vitest/node it resolves to an asset URL string
// (root-relative like "/node_modules/..." or a file URL).
if (typeof wasmModule === "string") {
	const { readFile } = await import("node:fs/promises");
	const { fileURLToPath } = await import("node:url");
	const { resolve } = await import("node:path");
	const wasmPath = wasmModule.startsWith("file:")
		? fileURLToPath(wasmModule)
		: resolve(process.cwd(), wasmModule.startsWith("/") ? "." + wasmModule : wasmModule);
	const wasmBytes = await readFile(wasmPath);
	initSync({ module: wasmBytes });
} else {
	initSync({ module: wasmModule });
}

export interface PageExtraction {
	page: number;
	source: "native" | "toMarkdown" | "vision-ocr";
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
	method: "native" | "toMarkdown" | "vision-ocr";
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
		if (!isSubstantial(markdown)) {
			// Thin native output: try toMarkdown() before giving up (still no container).
			const fallback = await tryToMarkdown(env.AI, pdfBytes, fileName);
			if (fallback && isSubstantial(fallback)) {
				markdown = fallback;
				method = "toMarkdown";
			}
		}
		pages.push({ page: 0, source: method });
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

		// Label by what actually produced the pages; toMarkdown only wins if it
		// replaced the content because everything above came up thin.
		method = ocrResults.some((r) => r.source === "vision-ocr") ? "vision-ocr" : "native";
		if (!isSubstantial(markdown)) {
			const fallback = await tryToMarkdown(env.AI, pdfBytes, fileName);
			if (fallback && isSubstantial(fallback)) {
				markdown = fallback;
				method = "toMarkdown";
			}
		}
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

/**
 * Whole-document PDF → markdown via Workers AI toMarkdown().
 * Kept as a no-container fallback for text PDFs the native extractor can't read.
 */
async function tryToMarkdown(ai: Ai, pdfBytes: ArrayBuffer, fileName: string): Promise<string | null> {
	try {
		const results = await ai.toMarkdown([
			{
				name: fileName,
				blob: new Blob([pdfBytes], { type: "application/pdf" }),
			},
		]);
		const result = results[0];
		if (!result || result.format === "error") return null;
		return result.data;
	} catch {
		return null;
	}
}

/** Substantial = beyond metadata/headers, above the configured threshold. */
function isSubstantial(markdown: string | null): boolean {
	if (!markdown) return false;
	const stripped = markdown
		.replace(/###\s+Page\s+\d+/g, "")
		.replace(/<!--\s*Page\s+\d+\s*-->/g, "")
		.trim();
	return stripped.length >= EXTRACTION.minContentLength;
}
