import { createFileRoute } from '@tanstack/react-router'
import { R2_PATHS, METADATA_PATH, TIMEOUTS } from '../../lib/config'
import { formatFileSize } from '../../lib/documents'
import { triggerAISearchSync } from '../../lib/ai-search-sync'

function stripPrefix(value: string, prefix: string): string {
	return value.startsWith(prefix) ? value.slice(prefix.length) : value
}

async function getMetadata(env: Env, documentKey: string): Promise<Record<string, string> | undefined> {
	const metadataKey = `${METADATA_PATH}${documentKey.replace(R2_PATHS.documents, '')}.json`
	try {
		const metaObj = await env.DOCS_BUCKET.get(metadataKey)
		if (metaObj) {
			const text = await metaObj.text()
			return JSON.parse(text)
		}
	} catch {
		// Metadata key doesn't exist, fall through to customMetadata
	}
	return undefined
}

function resolveStatus(
	storedStatus: string | undefined,
	uploadedAt: number,
): 'indexing' | 'indexed' | 'delayed' | 'failed' {
	// If explicitly failed, show failed
	if (storedStatus === 'failed') {
		return 'failed'
	}

	// If explicitly indexed, show indexed
	if (storedStatus === 'indexed') {
		return 'indexed'
	}

	// If still indexing (or no status - backwards compatibility), use time-based heuristic
	const elapsed = Date.now() - uploadedAt

	// If explicitly indexing and within window, stay indexing
	if (storedStatus === 'indexing') {
		if (elapsed < TIMEOUTS.indexingWindowMs) {
			return 'indexing'
		}
		// Beyond the window, it's likely indexed or delayed
		if (elapsed > TIMEOUTS.delayedWindowMs) {
			return 'delayed'
		}
		return 'indexed'
	}

	// Fallback: no explicit status, use time heuristic
	if (elapsed < TIMEOUTS.indexingWindowMs) {
		return 'indexing'
	}

	if (elapsed > TIMEOUTS.delayedWindowMs) {
		return 'delayed'
	}

	return 'indexed'
}

// Authentication is handled by Cloudflare Access at the network layer.
// All requests reaching this endpoint have already been authenticated.

export const Route = createFileRoute('/api/documents')({
	server: {
		handlers: {
			GET: async ({ context }) => {
				// Type-safe access to the request context. TanStack's Workers runtime
				// attaches the CF-specific shape (context.cf.env); a raw Workers entry
				// (src/server.ts) passes context.env directly. Read both.
				type ServerContext = { cf: { env: Env }; env?: Env }
				const typedContext = context as unknown as ServerContext | undefined
				const env = typedContext?.cf?.env ?? typedContext?.env

				if (!env) {
					return Response.json(
						{ error: 'Missing worker env in request context' },
						{ status: 500 },
					)
				}

				const listed = await env.DOCS_BUCKET.list({
					prefix: R2_PATHS.documents,
					include: ['customMetadata'],
				})

				const documents = await Promise.all(
					listed.objects.map(async (object) => {
						const metadata = object.customMetadata ?? {}
						const uploadedAtRaw = metadata.uploadedAt
						const uploadedAt = uploadedAtRaw ? Number.parseInt(uploadedAtRaw, 10) : Date.now()
						const bytesRaw = metadata.originalBytes
						const bytes = bytesRaw ? Number.parseInt(bytesRaw, 10) : object.size

						// Check separate metadata key for latest status
						const metaFromKey = await getMetadata(env, object.key)
						const effectiveStatus = metaFromKey?.status ?? metadata.status
						const status = resolveStatus(effectiveStatus, uploadedAt)

						return {
							id: object.key,
							name: metadata.originalName ?? stripPrefix(object.key, R2_PATHS.documents).replace(/\.md$/i, ''),
							size: formatFileSize(bytes),
							bytes,
							key: object.key,
							status,
							statusUpdatedAt: uploadedAt,
							method:
								metadata.method === 'vision-ocr' || metadata.method === 'native'
									? metadata.method
									: undefined,
						}
					}),
				)

				documents.sort((a, b) => b.statusUpdatedAt - a.statusUpdatedAt)

				return Response.json({ documents })
			},

			// DELETE /api/documents?id=<markdown key> — removes the document
			// (markdown + original + status metadata) and re-syncs the index.
			DELETE: async ({ request, context }) => {
				type ServerContext = { cf: { env: Env }; env?: Env }
				const typedContext = context as unknown as ServerContext | undefined
				const env = typedContext?.cf?.env ?? typedContext?.env

				if (!env) {
					return Response.json(
						{ error: 'Missing worker env in request context' },
						{ status: 500 },
					)
				}

				const id = new URL(request.url).searchParams.get('id')
				if (!id || !id.startsWith(R2_PATHS.documents)) {
					return Response.json({ error: 'Missing document id.' }, { status: 400 })
				}

				// "documents/<base>.md" → base (timestamp-uuid-name; sanitized chars only)
				const base = id
					.slice(R2_PATHS.documents.length)
					.replace(/\.md$/i, '')
				if (!/^[a-zA-Z0-9._-]+$/.test(base)) {
					return Response.json({ error: 'Invalid document id.' }, { status: 400 })
				}

				await Promise.allSettled([
					env.DOCS_BUCKET.delete(id),
					env.DOCS_BUCKET.delete(`${METADATA_PATH}${base}.md.json`),
					env.DOCS_BUCKET.delete(`${R2_PATHS.originals}${base}`),
				])

				// Re-sync so AI Search drops the deleted chunks from the index.
				try {
					await triggerAISearchSync(
						env as unknown as Env & {
							CLOUDFLARE_ACCOUNT_ID?: string
							AI_SEARCH_API_TOKEN?: string
						},
					)
				} catch (err) {
					console.error(
						'AI Search sync after delete failed:',
						err instanceof Error ? err.message : 'Unknown error',
					)
				}

				return Response.json({ ok: true })
			},
		},
	},
})
