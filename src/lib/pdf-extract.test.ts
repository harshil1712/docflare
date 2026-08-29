import { describe, expect, it } from "vitest";
import { classifyDocument, extractPageText, assembleMarkdown } from "./pdf-extract";
import { extractPageImage } from "./pdf-images";

/**
 * Hand-built PDF fixtures (structurally identical to what pdf-inspector sees
 * in production): a text PDF with real text operators, and a scanned PDF
 * whose only page content is a full-page JPEG XObject (DCTDecode).
 */

// Minimal valid JPEG — DCTDecode bytes pass through extraction untouched.
const TINY_JPEG_B64 =
	"/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a" +
	"HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA" +
	"AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

/** Build a PDF from object bodies with exact xref offsets. */
function assemblePdf(objs: (string | Uint8Array)[]): Uint8Array {
	const chunks: Uint8Array[] = [];
	const offsets: number[] = [];
	let pos = 0;
	const push = (s: string) => {
		const b = Buffer.from(s, "latin1");
		chunks.push(new Uint8Array(b));
		pos += b.length;
	};

	push("%PDF-1.4\n");
	objs.forEach((body, idx) => {
		offsets.push(pos);
		const header = `${idx + 1} 0 obj\n`;
		const footer = "\nendobj\n";
		push(header);
		if (typeof body === "string") push(body);
		else {
			chunks.push(body);
			pos += body.length;
		}
		push(footer);
	});

	const xrefPos = pos;
	let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
	for (const off of offsets) xref += `${String(off).padStart(10, "0")} 00000 n \n`;
	xref += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
	push(xref);

	return new Uint8Array(Buffer.concat(chunks));
}

function buildTextPdf(): Uint8Array {
	const content =
		"BT /F1 12 Tf 72 720 Td (Hello from a text-based test PDF) Tj 0 -18 Td (Second line of content) Tj ET";
	return assemblePdf([
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
		`<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	]);
}

function buildScannedPdf(): Uint8Array {
	const jpeg = Buffer.from(TINY_JPEG_B64, "base64");
	const stream = "q 612 0 0 300 0 400 cm /Im1 Do Q";
	const imageObject = new Uint8Array(
		Buffer.concat([
			Buffer.from(
				`<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
				"latin1",
			),
			jpeg,
			Buffer.from("\nendstream", "latin1"),
		]),
	);
	return assemblePdf([
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		imageObject,
	]);
}

describe("classifyDocument", () => {
	it("routes text PDFs entirely to native extraction", async () => {
		const routing = await classifyDocument(buildTextPdf());

		expect(routing.pdfType).toBe("TextBased");
		expect(routing.pagesNeedingOcr).toEqual([]);
		expect(routing.nativePages).toHaveLength(1);
		expect(routing.nativePages[0].markdown).toContain("text-based test PDF");
	});

	it("routes scanned PDFs to the OCR list with no native pages", async () => {
		const routing = await classifyDocument(buildScannedPdf());

		expect(routing.pdfType).toBe("Scanned");
		expect(routing.pagesNeedingOcr).toEqual([1]);
		expect(routing.nativePages).toEqual([]);
	});
});

describe("extractPageImage", () => {
	it("extracts the embedded JPEG of a scanned page byte-identical", async () => {
		const { image, reason } = await extractPageImage(buildScannedPdf(), 1);

		expect(reason).toBeUndefined();
		expect(image).not.toBeNull();
		expect(image!.mime).toBe("image/jpeg");
		expect(image!.bytes).toBeInstanceOf(Uint8Array);
		expect(Buffer.from(image!.bytes).equals(Buffer.from(TINY_JPEG_B64, "base64"))).toBe(true);
	});

	it("returns a reason for pages without images", async () => {
		const { image, reason } = await extractPageImage(buildTextPdf(), 1);

		expect(image).toBeNull();
		expect(reason).toBeTruthy();
	});
});

describe("extractPageText (fallback for flagged pages without pixels)", () => {
	it("extracts native text when present", async () => {
		const text = await extractPageText(buildTextPdf(), 1);
		expect(text).toContain("text-based test PDF");
	});
});

describe("assembleMarkdown", () => {
	it("interleaves native and OCR pages in page order", () => {
		const native = [{ page: 1, markdown: "First page text" }];
		const ocr = [{ page: 2, markdown: "OCR'd second page" }];

		const md = assembleMarkdown(native, ocr);

		expect(md).toContain("### Page 1");
		expect(md.indexOf("First page text")).toBeLessThan(md.indexOf("OCR'd second page"));
		expect(md).toContain("### Page 2");
	});

	it("returns bare markdown for a single native page one document", () => {
		const md = assembleMarkdown([{ page: 1, markdown: "Just text" }], []);
		expect(md).toBe("Just text");
	});

	it("drops empty pages but keeps the sequence", () => {
		const md = assembleMarkdown(
			[{ page: 1, markdown: "text" }],
			[{ page: 2, markdown: "" }],
		);
		expect(md).toContain("### Page 1");
		expect(md).not.toContain("### Page 2");
	});
});

// Vision transcription is exercised through the workflow's env.AI binding in
// production; its unit behavior (reasoning_effort=none, message shape) is covered
// by the live certificate test documented in blog/MIGRATION.md.
