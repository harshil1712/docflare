/**
 * PDF extraction primitives — fully in-Worker, no containers, no fallback backends.
 * These are the composable pieces the ingestion workflow drives as durable steps:
 *
 * 1. classifyDocument (pdf-inspector WASM, ~1ms): TextBased / Scanned / Mixed
 *    + the per-page OCR routing list.
 * 2. extractNativePages: text pages' markdown (native WASM extraction, 0ms).
 * 3. pdf-images.extractPageImage: one scanned page's embedded image (pdf-lib).
 * 4. vision.transcribePage: Workers AI vision model OCRs it (Cloudflare GPUs).
 *
 * The old monolithic extractTextFromPDF ran all of this inside one request —
 * it is now the DocumentIngestion workflow (src/workflows/ingestion.ts), one
 * bounded-memory step per phase.
 */

import wasmModule from "@firecrawl/pdf-inspector-wasm/pdf_inspector_wasm_bg.wasm";
import { classifyPdf, processPdf, initSync } from "@firecrawl/pdf-inspector-wasm";
import { EXTRACTION } from "./config";

/**
 * Initialize the WASM classifier. The static .wasm import is bundler-native on
 * Workers (no runtime codegen — workerd forbids it). In node/vitest the
 * specifier is aliased (vitest.config) to a stub exporting the wasm file path,
 * so we read the bytes and hand them to initSync.
 */
async function initWasm() {
	if (typeof wasmModule === "string") {
		const { readFile } = await import("node:fs/promises");
		initSync({ module: await readFile(wasmModule) });
	} else {
		initSync({ module: wasmModule });
	}
}

let wasmReady: Promise<void> | null = null;
export function ensureWasm(): Promise<void> {
	wasmReady ??= initWasm();
	return wasmReady;
}

export interface DocumentRouting {
	/** Document-level classification from pdf-inspector */
	pdfType: string;
	pageCount: number;
	confidence: number;
	/** 1-indexed page numbers that need OCR (router's verdict, from processPdf) */
	pagesNeedingOcr: number[];
	/**
	 * Text pages' markdown, split by page. For mixed documents this covers the
	 * non-scanned pages; for pure text documents, every page.
	 */
	nativePages: { page: number; markdown: string }[];
	/** True when the document had more OCR pages than the safety cap allows */
	ocrPagesTruncated: boolean;
}

/**
 * Classify the document and split out the text pages' native markdown.
 * One WASM pass (processPdf) does both; classifyPdf adds doc-level typing.
 */
export async function classifyDocument(pdfBytes: Uint8Array): Promise<DocumentRouting> {
	await ensureWasm();

	const classification = classifyPdf(pdfBytes);
	const native = processPdf(pdfBytes, { includePageMarkers: true });

	const ocrPages = native.pagesNeedingOcr;
	const capped = ocrPages.slice(0, EXTRACTION.maxOcrPages);
	const ocrSet = new Set(capped);

	// Split the full native markdown into per-page chunks on the page markers
	// processPdf emits (<!-- Page N -->) when includePageMarkers is on.
	const nativePages: { page: number; markdown: string }[] = [];
	const markdown = native.markdown ?? "";
	if (markdown.trim()) {
		const parts = markdown.split(/<!--\s*Page\s+(\d+)\s*-->/);
		// split with a capturing group alternates [before, n1, text1, n2, text2, ...]
		if (parts.length === 1) {
			nativePages.push({ page: 1, markdown: markdown.trim() });
		} else {
			for (let i = 1; i < parts.length; i += 2) {
				const page = Number(parts[i]);
				if (ocrSet.has(page)) continue; // OCR pages: markdown comes from vision
				const text = (parts[i + 1] ?? "").trim();
				if (text) nativePages.push({ page, markdown: text });
			}
		}
	}

	return {
		pdfType: classification.pdfType,
		pageCount: classification.pageCount,
		confidence: classification.confidence,
		pagesNeedingOcr: capped,
		nativePages,
		ocrPagesTruncated: ocrPages.length > capped.length,
	};
}

/**
 * Native text extraction for a single flagged page — the fallback when a page
 * is marked for OCR but has no reachable pixels (classifier over-flagging or
 * unsupported image encoding).
 */
export async function extractPageText(pdfBytes: Uint8Array, pageNum: number): Promise<string> {
	await ensureWasm();
	const perPage = processPdf(pdfBytes, { pages: [pageNum] });
	return perPage.markdown ?? "";
}

/** Assemble the final document markdown in page order. */
export function assembleMarkdown(
	nativePages: { page: number; markdown: string }[],
	ocrPages: { page: number; markdown: string; note?: string }[],
): string {
	const pages = [
		...nativePages.map((p) => ({ ...p, source: "native" as const, note: undefined })),
		...ocrPages.map((p) => ({ ...p, source: "vision-ocr" as const })),
	].sort((a, b) => a.page - b.page);

	if (pages.length === 0) return "";
	if (pages.length === 1 && pages[0].page === 1 && pages[0].source === "native") {
		return pages[0].markdown.trim();
	}

	return pages
		.map((p) => `### Page ${p.page}\n\n${p.markdown.trim()}`)
		.filter((s) => s.replace(/###\s+Page\s+\d+\s*\n*/g, "").trim().length > 0)
		.join("\n\n");
}
