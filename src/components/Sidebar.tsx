import { useCallback, useRef, useState, type ChangeEvent, type DragEvent } from 'react'
import { Button, Badge, Loader, cn } from '@cloudflare/kumo'
import { TrashSimple, UploadSimple } from '@phosphor-icons/react'
import type { IndexedDocument } from '../lib/documents'

interface SidebarProps {
	documents: IndexedDocument[]
	onUpload: (files: File[]) => void
	onDelete: (id: string) => void
	isUploading: boolean
}

const STATUS_BADGE: Record<string, { variant: 'blue' | 'green' | 'warning' | 'error'; label: string }> = {
	indexing: { variant: 'blue', label: 'Indexing' },
	indexed: { variant: 'green', label: 'Indexed' },
	delayed: { variant: 'warning', label: 'Delayed' },
	failed: { variant: 'error', label: 'Failed' },
}

export function Sidebar({ documents, onUpload, onDelete, isUploading }: SidebarProps) {
	const [isDragging, setIsDragging] = useState(false)
	const inputRef = useRef<HTMLInputElement>(null)

	const handleInputChange = useCallback(
		(event: ChangeEvent<HTMLInputElement>) => {
			const selected = Array.from(event.target.files ?? []).filter(
				(file) => file.type === 'application/pdf',
			)
			event.target.value = ''
			if (selected.length > 0) {
				onUpload(selected)
			}
		},
		[onUpload],
	)

	const handleDrop = useCallback(
		(event: DragEvent<HTMLElement>) => {
			event.preventDefault()
			setIsDragging(false)
			const dropped = Array.from(event.dataTransfer.files).filter(
				(file) => file.type === 'application/pdf',
			)
			if (dropped.length > 0) {
				onUpload(dropped)
			}
		},
		[onUpload],
	)

	const indexedCount = documents.filter((doc) => doc.status === 'indexed').length

	return (
		<aside
			className="flex h-full w-72 shrink-0 flex-col border-r border-zinc-200 bg-zinc-50"
			onDragOver={(event) => {
				event.preventDefault()
				setIsDragging(true)
			}}
			onDragLeave={() => setIsDragging(false)}
			onDrop={handleDrop}
		>
			{/* Header + upload */}
			<div className="border-b border-zinc-200 p-3">
				<div className="mb-2 flex items-baseline justify-between px-1">
					<span className="text-sm font-semibold text-zinc-900">Docflare</span>
					<span className="text-xs text-zinc-500">
						{indexedCount}/{documents.length} indexed
					</span>
				</div>
				<Button
					variant={isDragging ? 'primary' : 'secondary'}
					icon={UploadSimple}
					className="w-full"
					onClick={() => inputRef.current?.click()}
					loading={isUploading}
				>
					{isUploading ? 'Uploading…' : 'Upload PDFs'}
				</Button>
				<p className="mt-1.5 px-1 text-[11px] text-zinc-400">or drop files anywhere here</p>
				<input
					ref={inputRef}
					type="file"
					accept=".pdf,application/pdf"
					multiple
					className="hidden"
					onChange={handleInputChange}
					disabled={isUploading}
				/>
			</div>

			{/* Document list */}
			<div className="thin-scroll flex-1 overflow-y-auto p-2">
				{documents.length === 0 ? (
					<p className="px-2 py-6 text-center text-xs text-zinc-400">
						No documents yet. Upload a PDF to start.
					</p>
				) : (
					<ul className="space-y-0.5">
						{documents.map((doc) => {
							const badge = STATUS_BADGE[doc.status] ?? STATUS_BADGE.indexed
							return (
								<li
									key={doc.id}
									className="group flex items-center gap-2 rounded-md px-2 py-2 hover:bg-zinc-200/60"
								>
									<div className="min-w-0 flex-1">
										<div className="truncate text-[13px] leading-tight text-zinc-800">
											{doc.name}
										</div>
										<div className="mt-1 flex items-center gap-1.5">
											<span className="text-[11px] text-zinc-400">{doc.size}</span>
											{doc.method === 'vision-ocr' && (
												<Badge variant="neutral" className="px-1 py-0 text-[10px]">
													OCR
												</Badge>
											)}
											{doc.status === 'indexing' && (
												<span className="flex items-center gap-1 text-[11px] text-zinc-400">
													<Loader size={10} aria-label="processing" />
													processing
												</span>
											)}
											{(doc.status === 'failed' || doc.status === 'delayed') && (
												<Badge variant={badge.variant} className="px-1 py-0 text-[10px]">
													{badge.label}
												</Badge>
											)}
										</div>
									</div>
									<Button
										variant="ghost"
										shape="square"
										size="xs"
										icon={TrashSimple}
										aria-label={`Delete ${doc.name}`}
										className={cn(
											'opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100',
											'hover:text-red-600',
										)}
										onClick={() => onDelete(doc.id)}
									/>
								</li>
							)
						})}
					</ul>
				)}
			</div>
		</aside>
	)
}
