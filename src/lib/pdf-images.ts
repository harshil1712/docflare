/**
 * Extract embedded page images from a PDF, in the browser/Worker-friendly way.
 *
 * Scanned PDFs store each page's "content" as an embedded image XObject:
 *   - /DCTDecode  → the raw bytes ARE a JPEG  → pass through as-is
 *   - /FlateDecode (DeviceRGB/DeviceGray 8bpc) → raw pixels → wrapped into a PNG
 *     (pdf-lib decodes the zlib stream for us; we add PNG containers + CRC32)
 * Anything else (JPX, JBIG2, CCITT, masks) → reported as unsupported (PoC scope).
 */
import {
  PDFArray,
  PDFDocument,
  PDFDict,
  PDFName,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
} from "pdf-lib";

export interface PageImage {
  page: number; // 1-indexed
  mime: "image/jpeg" | "image/png";
  bytes: Uint8Array;
  width: number;
  height: number;
}

export interface ExtractionResult {
  images: Map<number, PageImage>; // by 1-indexed page
  unsupported: { page: number; reason: string }[];
}

// ---------- CRC32 (for PNG chunks) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** Wrap raw 8-bit RGB (3 B/px) or Gray (1 B/px) pixels into a PNG. */
async function wrapPng(pixels: Uint8Array, width: number, height: string | number, colorType: 0 | 2): Promise<Uint8Array> {
  const w = Number(width);
  const stride = w * (colorType === 2 ? 3 : 1);
  // Prepend PNG scanline filter byte (0 = None) to each row.
  const raw = new Uint8Array((stride + 1) * Number(height));
  for (let y = 0; y < Number(height); y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const compressed = await new Response(
    new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate")),
  ).arrayBuffer();

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, Number(height));
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType; // 0 = gray, 2 = rgb
  return new Uint8Array([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], // PNG signature
    ...pngChunk("IHDR", ihdr),
    ...pngChunk("IDAT", new Uint8Array(compressed)),
    ...pngChunk("IEND", new Uint8Array(0)),
  ]);
}

// ---------- filter / colorspace helpers ----------

function filterNames(dict: PDFDict): string[] {
  const f = dict.get(PDFName.of("Filter"));
  const name = (x: unknown): string => String(x).replace(/^\//, "");
  if (f instanceof PDFName) return [name(f.asString())];
  if (f instanceof PDFArray) return f.asArray().map(name);
  return [];
}

function colorSpaceInfo(dict: PDFDict, doc: PDFDocument): { channels: 1 | 3 } | null {
  const cs = dict.get(PDFName.of("ColorSpace"));
  if (cs === PDFName.of("DeviceRGB")) return { channels: 3 };
  if (cs === PDFName.of("DeviceGray")) return { channels: 1 };
  if (cs instanceof PDFArray) {
    // ICCBased [ /ICC <stream-ref> ] — channel count lives in the profile stream's /N
    const parts = cs.asArray();
    if (parts[0] === PDFName.of("ICCBased") && parts[1] instanceof PDFRef) {
      const icc = doc.context.lookup(parts[1]);
      if (icc instanceof PDFRawStream) {
        const n = Number(icc.dict.get(PDFName.of("N")) ?? 0);
        if (n === 1) return { channels: 1 };
        if (n === 3) return { channels: 3 };
      }
    }
  }
  return null;
}

// ---------- main ----------

export async function extractPageImages(pdfBytes: Uint8Array): Promise<ExtractionResult> {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
  const images = new Map<number, PageImage>();
  const unsupported: { page: number; reason: string }[] = [];

  const pages = doc.getPages();
  for (let i = 0; i < pages.length; i++) {
    const pageNum = i + 1;
    let resources: PDFDict | undefined;
    try {
      resources = pages[i].node.Resources();
    } catch {
      /* inheritable lookup failed */
    }
    if (!resources) continue;
    const xobjs = resources.get(PDFName.of("XObject"));
    if (!(xobjs instanceof PDFDict)) continue;

    let pageImage: PageImage | undefined;
    let unsupportedReason: string | undefined;

    for (const [, value] of xobjs.entries()) {
      if (!(value instanceof PDFRef)) continue;
      const stream = doc.context.lookup(value);
      if (!(stream instanceof PDFRawStream)) continue;
      const dict = stream.dict;
      if (dict.get(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;

      const filters = filterNames(dict);
      const width = Number(dict.get(PDFName.of("Width")) ?? 0);
      const height = Number(dict.get(PDFName.of("Height")) ?? 0);
      if (!width || !height) continue;

      if (filters[filters.length - 1] === "DCTDecode") {
        // Raw JPEG bytes — pass straight through to the vision model.
        pageImage = { page: pageNum, mime: "image/jpeg", bytes: stream.contents, width, height };
      } else if (filters.includes("FlateDecode")) {
        const cs = colorSpaceInfo(dict, doc);
        const bpc = Number(dict.get(PDFName.of("BitsPerComponent")) ?? 8);
        if (!cs || bpc !== 8) {
          unsupportedReason = `FlateDecode image with unsupported colorspace/bpc (${bpc})`;
          continue;
        }
        const raw = decodePDFRawStream(stream).decode();
        const png = await wrapPng(raw, width, height, cs.channels === 3 ? 2 : 0);
        pageImage = { page: pageNum, mime: "image/png", bytes: png, width, height };
      } else {
        unsupportedReason = `image filter not supported in PoC: ${filters.join(", ")}`;
      }
    }

    if (pageImage) images.set(pageNum, pageImage);
    else if (unsupportedReason) unsupported.push({ page: pageNum, reason: unsupportedReason });
  }

  return { images, unsupported };
}
