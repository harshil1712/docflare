import { useCallback, useEffect, useState } from 'react'
import type { DocumentsResponse, IndexedDocument } from './documents'
import { TIMEOUTS } from './config'

export type DocumentStatus = 'indexing' | 'indexed' | 'failed' | 'delayed'

interface UseDocumentsResult {
	documents: IndexedDocument[]
	isLoading: boolean
	error: string | null
	refreshDocuments: () => Promise<void>
	deleteDocument: (id: string) => Promise<void>
}

function hasPendingDocuments(documents: IndexedDocument[]): boolean {
	return documents.some((doc) => doc.status === 'indexing' || doc.status === 'delayed')
}

function normalizeStatus(value: unknown): DocumentStatus {
	if (value === 'indexing' || value === 'indexed' || value === 'failed' || value === 'delayed') {
		return value
	}

	return 'indexed'
}

export function useDocuments(): UseDocumentsResult {
	const [documents, setDocuments] = useState<IndexedDocument[]>([])
	const [isLoading, setIsLoading] = useState(true)
	const [error, setError] = useState<string | null>(null)

	const refreshDocuments = useCallback(async () => {
		try {
			const response = await fetch('/api/documents')
			if (!response.ok) {
				throw new Error(`Could not load documents (${response.status})`)
			}

			const payload = (await response.json()) as DocumentsResponse
			setDocuments(
				(payload.documents ?? []).map((doc) => ({
					...doc,
					status: normalizeStatus(doc.status),
				}))
			)
			setError(null)
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Could not load documents'
			setError(message)
		} finally {
			setIsLoading(false)
		}
	}, [])

	const deleteDocument = useCallback(
		async (id: string) => {
			// Optimistic removal; restore on failure.
			const previous = documents
			setDocuments((docs) => docs.filter((doc) => doc.id !== id))
			try {
				const response = await fetch(`/api/documents?id=${encodeURIComponent(id)}`, {
					method: 'DELETE',
				})
				if (!response.ok) {
					throw new Error(`Delete failed (${response.status})`)
				}
			} catch {
				setDocuments(previous)
				setError('Could not delete document.')
			}
		},
		[documents],
	)

	useEffect(() => {
		void refreshDocuments()
	}, [refreshDocuments])

	// Poll while anything is still indexing (the ingestion workflow updates
	// status asynchronously; polling stops as soon as everything settles).
	useEffect(() => {
		if (!hasPendingDocuments(documents)) {
			return
		}

		const interval = setInterval(() => {
			void refreshDocuments()
		}, TIMEOUTS.documentPollIntervalMs)

		return () => {
			clearInterval(interval)
		}
	}, [documents, refreshDocuments])

	return {
		documents,
		isLoading,
		error,
		refreshDocuments,
		deleteDocument,
	}
}
