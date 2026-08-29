import type { DocumentStatus } from './use-documents'

export interface IndexedDocument {
	id: string
	name: string
	size: string
	bytes: number
	key: string
	status: DocumentStatus
	statusUpdatedAt: number
	/** How the document was extracted: native text (WASM) or vision OCR */
	method?: 'native' | 'vision-ocr'
}

export interface DocumentsResponse {
	documents: IndexedDocument[]
}

export function formatFileSize(bytes: number): string {
	// Guard against NaN, Infinity, and negative values
	if (!Number.isFinite(bytes) || bytes < 0) {
		return '0 B'
	}

	if (bytes < 1024) {
		return `${bytes} B`
	}

	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)} KB`
	}

	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
