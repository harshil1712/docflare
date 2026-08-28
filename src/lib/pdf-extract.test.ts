import { describe, expect, it, vi } from "vitest";
import { extractTextFromPDF } from "./pdf-extract";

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
	// Object 5 = image XObject: header string + raw JPEG bytes + stream close,
	// pre-concatenated because the stream is binary.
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

function mockEnv() {
	return {
		AI: {
			run: vi.fn(async () => ({
				choices: [{ message: { content: "INVOICE #42\n\nTotal: $9.99" } }],
				usage: { total_tokens: 120 },
			})),
			toMarkdown: vi.fn(async () => [{ format: "markdown", data: "" }]),
		},
	} as unknown as Parameters<typeof extractTextFromPDF>[0];
}

describe("extractTextFromPDF", () => {
	it("extracts text-layer PDFs natively with zero model calls", async () => {
		const env = mockEnv();
		const bytes = buildTextPdf();
		const result = await extractTextFromPDF(env, bytes.buffer as ArrayBuffer, "text.pdf");

		expect(result.method).toBe("native");
		expect(result.hasContent).toBe(true);
		expect(result.markdown).toContain("text-based test PDF");
		expect(result.classification?.pdfType).toBe("TextBased");
		expect(env.AI.run).not.toHaveBeenCalled();
		expect(env.AI.toMarkdown).not.toHaveBeenCalled();
	});

	it("routes scanned PDFs to vision OCR via the AI binding", async () => {
		const env = mockEnv();
		const bytes = buildScannedPdf();
		const result = await extractTextFromPDF(env, bytes.buffer as ArrayBuffer, "scan.pdf");

		expect(result.method).toBe("vision-ocr");
		expect(result.markdown).toContain("INVOICE #42");
		expect(env.AI.run).toHaveBeenCalledTimes(1);
		expect(result.pages?.[0]?.source).toBe("vision-ocr");
		expect(result.classification?.pdfType).toBe("Scanned");
	});
});
