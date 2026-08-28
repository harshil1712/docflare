// Vitest/node stand-in for the raw .wasm import: resolves the real wasm file
// on disk and exports its path as a string (pdf-extract detects the string
// branch and reads the bytes itself).
import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
export default req.resolve("@firecrawl/pdf-inspector-wasm/pdf_inspector_wasm_bg.wasm");
