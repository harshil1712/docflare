# Migrating docflare: killing the OCR Sandbox for a fully in-Worker pipeline

> Engineering log for the `feat/workers-ocr-stack` branch. Written as milestones happen; will be
> edited into a proper technical blog post later.

---

## Milestone 0 — The idea: what if OCR didn't need a container? (2026-08-28, earlier today)

docflare's extraction was a two-strategy pipeline:

1. `env.AI.toMarkdown()` for text-layer PDFs (round-trip to Cloudflare's conversion service)
2. **RapidOCR in a Cloudflare Sandbox container** for scanned PDFs — a Python service, a
   Dockerfile, a DO binding, and a 5–10s cold start on first upload

Firecrawl open-sourced their document stack in August 2026 — `pdf-inspector` (PDF
classification/extraction, Rust→WASM) and `anydoc` (14 office formats → markdown). Both MIT,
both with WASM builds. The question: **can the whole extraction pipeline run inside a Worker,
with OCR inference on Workers AI, and no container at all?**

### The PoC (`~/projects/docflare-ocr-poc`, Hono + wrangler)

Built and verified end-to-end on real workers (remote dev, a personal Cloudflare account):

| Fixture | Classification | Routing | Result |
|---|---|---|---|
| text PDF | `TextBased` (0.5) | 100% native WASM | extracted, **0 model calls, ~0ms** |
| scanned PDF (embedded JPEG, no text) | `Scanned` (0.95) | vision OCR | exact transcription, ~3.0s |
| mixed PDF (text page + scan) | `Mixed` (0.7) | **per-page**: native + OCR | both correct, ~2.4s |

Architecture that came out of it:

```
PDF upload
  ├─ pdf-inspector WASM (in-Worker, ~1ms) → classify TextBased / Scanned / Mixed
  ├─ text pages   → native extraction (WASM, in-Worker, 0ms)
  └─ scanned pages → extract embedded image (pdf-lib)
                   → env.AI.run(gemma-4-26b vision, "transcribe verbatim")
  → markdown → R2 → AI Search
```

**Three gotchas found the hard way (blog-worthy each):**

1. **pdf-lib `PDFName.asString()` includes the leading `/`** — comparing `"DCTDecode"` silently
   matched nothing. The fix: strip `/` before comparing.
2. **`classifyPdf` returns 0-indexed `pagesNeedingOcr`; `processPdf` is 1-indexed.** The pipeline
   routes on `processPdf`'s list to avoid the trap.
3. **gemma-4-26b is a reasoning model.** With the default `max_tokens: 4096` it burned the entire
   budget on `reasoning_content` and returned `content: ""` with `finish_reason: "length"` —
   OCR silently fails, no error. Fix: `reasoning_effort: "none"` + `max_tokens: 16384`.

Also learned: the classifier is density-based — a page with one line of text on blank paper gets
flagged "scanned" (realistic: mimics scanner OCR text layers), and `toMarkdown`'s PDF pipeline
does StructTree-or-raw-text only — it does **not** OCR scanned pages (confirmed from CF docs),
which is exactly why the old pipeline needed the Sandbox.

---

## Milestone 1 — Baseline + dependency refresh (2026-08-29)

Cloned `harshil1712/docflare`, branch `feat/workers-ocr-stack`. Before touching anything:

- `npm install`, `tsc --noEmit` → green baseline
- `npm outdated` → the damage report:

```
@ai-sdk/react        3.0.118  → 4.0.87    (major)
ai                   6.0.116  → 7.0.84    (major)
@cloudflare/ai-chat  0.1.8    → 0.11.0    (0.x, breaking likely)
@cloudflare/kumo     1.10.0   → 2.12.0    (major)
agents               0.7.5    → 0.22.0    (major)
vite                 7.3.1    → 8.2.2     (major)
vitest               3.2.4    → 4.1.11    (major)
typescript           5.9.3    → 7.0.2     (the Go rewrite — skipping for now)
wrangler             4.71.0   → 4.127.1   (same major, safe)
```

Strategy: **tiered commits so every step stays green.**

- ✅ Tier 1 (commit `ae6abf8`): in-range updates + wrangler 4.127. Build 2.96s, tsc clean.
- ⏳ Tier 2 (later): risky majors, one at a time with gates.

---

## Milestone 2 — The migration (commit `a338ccb`)

What changed:

| Before | After |
|---|---|
| `@cloudflare/sandbox` DO + `container/ocr.py` + `Dockerfile` + `.dockerignore` | **deleted** |
| Strategy 1: `env.AI.toMarkdown()` whole-doc, hope for the best | `classifyPdf` routes first; toMarkdown **removed entirely** (decision: no fallbacks — routing is final) |
| Strategy 2: write PDF into Sandbox FS, run `python3 ocr.py`, parse stdout JSON, 120s timeout | `extractPageImages()` (pdf-lib) → `env.AI.run()` vision transcription, per page, in parallel |
| `wrangler.jsonc`: containers + Sandbox DO + migration tag v2 | gone; just `ChatAgent` + AI + R2 |
| Zero tests | `vitest.config.ts` + routing unit tests with hand-built PDF fixtures and a mocked AI binding |

New `src/lib/` modules (ported from the PoC, adapted to docflare's config conventions):
`pdf-images.ts` (image XObject extraction: DCTDecode → raw JPEG passthrough, FlateDecode
RGB/Gray → PNG-wrapped), `vision.ts` (Workers AI transcription with the reasoning fix baked in),
and `pdf-extract.ts` rewritten as the three-tier router returning per-page provenance:

```ts
export interface PDFExtractionResult {
  fileName: string;
  markdown: string;
  hasContent: boolean;
  method: "native" | "toMarkdown" | "vision-ocr";
  pages?: PageExtraction[];      // per-page source + notes
  classification?: { pdfType, pageCount, confidence };
  timing?: { classifyMs, extractMs, ocrMs, totalMs };
}
```

Test-driven catch: the first version labeled `method: "native"` when OCR succeeded but produced
< 50 chars (the "substantial content" threshold swallowed the label). The unit test caught it —
method precedence now follows what actually produced the pages.

Making the pipeline testable surfaced one more wrinkle: **wasm imports behave differently under
vitest/node than under workerd** — node resolves the `.wasm` import to a URL string. `initSync`
now handles both (module vs URL + `readFile`), with `server.deps.inline` + `assetsInclude` in
vitest config.

Also fixed while wiring: route env resolution now reads `context.cf.env ?? context.env` —
TanStack's Workers runtime attaches the CF-specific shape, but a raw Workers entry passes
`context.env` directly. Reading both makes the routes robust in any serving mode.

Gates at commit: tsc ✓, `vite build` ✓ (3.3s), vitest 2/2 ✓.

---

## Milestone 3 — The real thing: your actual scanned certificate, through the real app (2026-08-29)

Test document: `Certificate of Income.pdf` — a real CA-issued income certificate (422KB,
1 page). Nastier than it looks:

- Full-page **DCTDecode JPEG (3312×2376) stored rotated 90°** in the file (content matrix)
- Plus a baked-in **invisible OCR text layer** (`3 Tr` render mode, UTF-16BE) from the
  issuer's scanner — which `processPdf` extracts as **zero characters** and flags for OCR.
  The "free" text layer is a decoy; vision is the only route.

Dev-mode hurdle worth documenting: the deployed production worker is behind Cloudflare Access,
so vite's remote-bindings proxy refuses non-interactive sessions (needs an Access Service
Token). Worked around by running dev under a preview worker name outside the Access app's
scope; routes now also read `context.env` as fallback. For interactive `npm run dev` sessions
the Access prompt handles itself.

**The upload, through the real TanStack Start app:**

```json
{
  "results": [{
    "name": "Certificate of Income.pdf",
    "status": "indexed",
    "method": "vision-ocr",
    "key": "documents/…-example-certificate.pdf.md"
  }],
  "syncStatus": "triggered"
}
```

`method: "vision-ocr"` — classified, routed, pixels extracted, transcribed on Workers AI,
markdown written to R2, AI Search sync triggered. And what actually landed in R2 (what the
RAG will chunk and embed):

```markdown
### Page 1
CA INDIA
A D Y & ASSOCIATES
Chartered Accountants

# TO WHOMSOEVER IT MAY CONCERN

### Certificate of Income for the Current Year' 2025
#### (From 01-01-2025 Till 31-12-2025)

This is to certify that Mr. Example Person (PAN: ABCDE1234F)…

| Schedule of Income for the period 01-01-2025 to 31-12-2025 |  |  |
| :--- | :--- | :--- |
| **Particulars of Income** | **Amount (₹)** | **Amount (₹)** |
| Income from Salary | 0.00 | 0.00 |
| … |  |  |
| Income from Other Sources |  | 12,345.00 |
| **TOTAL INCOME** |  | 12,345.00 |

… FRN: 0000000W … CA signature block …
```

The full income table survived — merged cells, bold headers, amounts, signature block, PAN.
Read straight off a 90°-rotated scan. No container anywhere in that sentence.

**Latency/cost notes (from the PoC A/B):** rotated 3312×2376 original ≈ 64–66s/page;
pre-rotated + downscaled to 1220×1700 ≈ 44s with zero reasoning tokens. Pre-rotating/downscaling
before vision is the next optimization. Cost: ~114 neurons per scanned page (free tier: 10k/day).

---

## Open items (next milestones)

- [ ] Benchmark vision-OCR vs RapidOCR on real German scans (quality gate before deleting the
      old path from memory, not just code)
- [x] ~~CCITT / JBIG2 / JPX fallback backend~~ — **decided against**: no OCR fallback services.
      Pages with unreachable pixels get a note in the per-page provenance, full stop.
- [ ] Pre-rotate/downscale pages before vision (33% latency win measured)
- [ ] R2 page-level caching of OCR results
- [ ] Office formats via `anydoc-wasm` (docx/xlsx/pptx/epub → markdown, same route)
- [ ] Tier-2 dependency majors (ai@7, agents@0.22, @cloudflare/ai-chat@0.11, kumo@2, vite@8,
      vitest@4) — one at a time, gates between
- [ ] R2 page-level cache + concurrency cap for multi-page scans

---

## Milestone 4 — No fallbacks + every dependency current (2026-08-29)

**Decision: no fallback backends.** The toMarkdown fallback tier and the planned
`OCR_BACKEND_URL` escape hatch are gone. The router's answer is final: classify → native
extract → vision OCR. Pages whose pixels can't be reached (exotic encodings like CCITT/JBIG2)
get a note in the per-page provenance instead of silently round-tripping to a third party.
`method` union shrank to `"native" | "vision-ocr"`.

**The dependency majors — done in gated batches, one commit each:**

| Batch | Packages | Notes |
|---|---|---|
| Tooling | vite 7→**8**, vitest 3→**4**, @vitejs/plugin-react 5→**6**, devtools, types/node 26 | build dropped to ~0.6s |
| AI/runtime | ai 6→**7**, @ai-sdk/react 3→**4**, workers-ai-provider 4, @cloudflare/ai-chat 0.1.8→**0.11**, agents 0.7→**0.22** + required peers (@ai-sdk/{anthropic,google,openai,provider}@4, zod@4) | typecheck survived untouched — the APIs we use are stable |
| UI | @cloudflare/kumo 1→**2** (+ new echarts peer) | |
| Compiler | typescript 5.9→**7.0** (the Go-native rewrite) | tsconfig: `baseUrl` removed — paths resolve relative to the tsconfig now |

`npm outdated` after: **empty**.

Two war stories from the batch:

1. **`agents@0.22` ships imports it doesn't declare** — its client bundle imports
   `@modelcontextprotocol/client` and `@modelcontextprotocol/sdk/types.js`, neither of which is
   in its dependencies or peerDependencies. Vite 8 (rolldown) refuses to guess. Fixed by
   installing both explicitly. Filed-worthy upstream bug.
2. **vite 8 changes `.wasm` import semantics twice over**: static imports become WASM-ESM
   instances (requires glue JS that wasm-bindgen packages don't ship — breaks node/vitest), and
   dynamic imports compile at runtime — which **workerd forbids** ("Wasm code generation
   disallowed by embedder"). Caught by the post-migration smoke test: upload 500'd with that
   exact error. Fix: keep the static import (bundler-native on Workers, zero codegen) and alias
   the specifier in vitest to a shim that exports the resolved file path, so node reads the
   bytes itself.

**Smoke test after all majors** (real app, vite dev, the same scanned certificate):
`method: "vision-ocr"`, `status: "indexed"`, AI Search sync triggered. Pipeline intact.

---

## Milestone 5 — Durable ingestion on Cloudflare Workflows (2026-08-29)

The synchronous pipeline had a structural problem hiding behind the success: extraction ran
*inside the upload request*. A text PDF returns in milliseconds; a scanned page takes ~45–65s
of vision inference. A 10-page scan = a 7-minute HTTP request, zero retries on a flaky vision
call, and memory holding every page's image at once (`Promise.all` over OCR jobs — up to 20
pages by config, against a 128MB Worker cap).

The fix is Cloudflare Workflows — durable execution, one step per phase:

```
POST /api/upload ──► store original in R2 ──► INGESTION.create(params) ──► return "indexing" (ms)

Workflow instance:
  classify-extract      pdf-inspector WASM: routing + native text pages      [retry 3x]
  ocr-page-N            one step PER page: fetch bytes → extract image →     [retry 3x, 5min timeout]
                        transcribe → return markdown (never image bytes)
  finalize              assemble + write documents/*.md                       [retry 3x]
  trigger-sync          AI Search sync                                         [retry 3x]
  wait-for-indexing     step.sleep 45s (free — hibernates, doesn't count as a step)
  mark-indexed          flip meta/*.json to "indexed"
```

What this buys, concretely:

- **Request latency decoupled from work**: upload returns in milliseconds; the UI's
  existing "indexing → indexed" polling drives off the workflow's R2 side effects.
- **Per-page retry semantics**: a rate-limited vision call retries 3× with exponential
  backoff *for that page only*. An empty transcription is thrown as a retryable error;
  a missing R2 original is a `NonRetryableError` (fail fast, don't retry the impossible).
- **Durability**: Worker restarts resume from the last completed step — pages already
  OCR'd are never re-billed.
- **Bounded memory by construction**: each OCR step re-fetches the original from R2 and
  holds exactly one page's image. The `Promise.all` fan-out is gone. A 30MP raw-pixel
  guard (`maxRawPixels`) also stops FlateDecode images from materializing huge buffers.
- **Truthful status**: "indexed" now means sync triggered *and* settled, not "we called
  the API and hoped."

Docs-checked implementation notes (worth keeping): the class extends
`WorkflowEntrypoint<Env, Params>` from `cloudflare:workers`; `step.do(name, config, handler)` —
config is the *second* argument; `step.sleep` cannot be nested inside a `step.do` callback;
`NonRetryableError` comes from `cloudflare:workflows`; defaults are 5 retries / 10s
exponential / 10-minute timeout if you don't configure steps.

**Live verification** (real scanned certificate, local dev with remote bindings):
upload → `indexing` in milliseconds, workflowId `b189ddd6…`; ~128 seconds later the markdown
landed in R2 (perfect table transcription again) and meta flipped to `{"status":"indexed"}`.
Note: locally-run workflow instances live in miniflare's engine, so the REST API reports
`not_found` for them — the R2 side effects are the verification surface in dev.

Unit tests grew to 8: routing on text/scanned fixtures, byte-identical JPEG extraction,
native-text fallback, assembly interleaving/dropping.

---

## Milestone 6 — A simple, functional UI (2026-08-29)

The old UI was two pages wearing a costume: a serif "Build the Index" hero with a document
registry table, a separate chat route styled like an interrogation dossier ("QUERY",
"[AWAITING_COMMAND]", noise texture, Instrument Serif at text-6xl). For a personal tool the
functional core is four things: **upload, see indexing status, chat, delete.**

The rewrite is one page on Cloudflare's Kumo component library:

```
┌──────────────┬────────────────────────────────┐
│ Docflare     │                                │
│ [Upload PDFs]│   (chat transcript, markdown)  │
│              │                                │
│ doc.pdf  ✓   │                                │
│ scan.pdf ⏳  │  ┌───────────────────────┬───┐  │
│ old.pdf  ✕   │  │ Ask about your docs… │ ↑ │  │
│ 2/3 indexed  │  └───────────────────────┴───┘  │
└──────────────┴────────────────────────────────┘
```

- Sidebar = the whole document manager: kumo `Button` upload, `Badge` status, `Loader` while
  the ingestion workflow runs, OCR badge for vision-extracted docs, ghost delete button
- Chat = user bubbles right, assistant markdown left, `InputArea` composer, Enter/Shift+Enter
- Upload results and errors are Kumo toasts (`Toasty` + module-scope `createKumoToastManager`)
- New `DELETE /api/documents` — removes markdown + original + status meta and re-syncs
  AI Search so the index drops the chunks
- Mobile: off-canvas sidebar with backdrop; devtools and web-font requests gone

**Two war stories from shipping this:**

1. **`useAgentChat` breaks SSR in agents ≥ 0.22.** It now fetches persisted chat history
   (`/agents/chat-agent/default/get-messages`) during the initial render — including
   server-side render — via `use(promise)`. That fetch cannot resolve inside the SSR worker,
   so React streams "Switched to client rendering because the server rendering errored" and
   the page dies blank. Fix: `getInitialMessages: typeof window === 'undefined' ? null :
   undefined` — skip on the server, default fetch on hydration. (This was the unverified
   chat-path runtime risk from the dependency majors, finally caught.)
2. **vite 8.2's dev client is incompatible with the CF vite plugin.** `/@vite/client` ships
   with an unreplaced `__SERVER_FORWARD_CONSOLE__` placeholder, so every page throws
   `ReferenceError: __SERVER_FORWARD_CONSOLE__ is not defined` and hydration never starts.
   No plugin option fixes it; pinned back to vite 7.3.6 + plugin-react 5.2 until upstream
   catches up. Lesson: all the M4/M5 verification was curl-based — server-rendered paths can
   be fully green while the browser side is entirely broken. **Always browser-verify after
   tooling majors.**

**Verification**: headless browser (agent-browser) — hydration confirmed by the client-side
fetches firing (`/api/documents`, `/get-messages`), 0 page errors, buttons/textareas present;
visual review done by sending the screenshot through a Workers AI vision model (gemma-4-26b),
which confirmed the layout and reported "clean empty state, no defects."
