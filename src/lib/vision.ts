/**
 * OCR a scanned page via Workers AI vision models.
 *
 * The Worker only orchestrates — inference runs on Cloudflare's GPUs, so
 * everything stays inside the CF account (no third-party OCR API, no
 * container). Replaces the RapidOCR Sandbox path.
 */

import { EXTRACTION } from "./config";

export const TRANSCRIBE_PROMPT =
	"Transcribe ALL text in this document image verbatim as GitHub-flavored markdown. " +
	"Preserve headings, paragraph order, lists, and tables (as markdown tables). " +
	"Do not summarize, do not describe the document, do not add commentary. " +
	"If a word is unreadable, write [?] in its place.";

interface AiLike {
	run(model: string, input: unknown): Promise<unknown>;
}

export function toBase64(bytes: Uint8Array): string {
	let bin = "";
	const CHUNK = 0x8000;
	for (let i = 0; i < bytes.length; i += CHUNK) {
		bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
	}
	return btoa(bin);
}

export interface VisionResult {
	text: string;
	tokens?: number;
}

// Strip reasoning-model think-tags without embedding the raw tag here.
const THINK_RE = new RegExp("<" + "think>[\\s\\S]*?<" + "/think>", "g");

export async function transcribePage(
	ai: AiLike,
	image: { mime: string; bytes: Uint8Array },
): Promise<VisionResult> {
	const dataUri = `data:${image.mime};base64,${toBase64(image.bytes)}`;
	const out = (await ai.run(EXTRACTION.visionModel, {
		messages: [
			{
				role: "user",
				content: [
					{ type: "image_url", image_url: { url: dataUri } },
					{ type: "text", text: TRANSCRIBE_PROMPT },
				],
			},
		],
		// Reasoning models will otherwise burn the whole token budget thinking
		// and return empty content with finish_reason:"length".
		reasoning_effort: EXTRACTION.visionReasoningEffort,
		max_tokens: EXTRACTION.visionMaxTokens,
	})) as {
		response?: string;
		choices?: { message?: { content?: string } }[];
		usage?: { total_tokens?: number };
	};

	// Workers AI returns { response } (simple) or OpenAI-style { choices }.
	const raw = typeof out === "string" ? out : (out.response ?? out.choices?.[0]?.message?.content ?? "");
	const text = raw.replace(THINK_RE, "").trim();
	return { text, tokens: typeof out === "string" ? undefined : out.usage?.total_tokens };
}
