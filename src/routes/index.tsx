import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useAgentChat } from '@cloudflare/ai-chat/react'
import { useAgent } from 'agents/react'
import type { UIMessage } from 'ai'
import { Button, InputArea, Loader, cn } from '@cloudflare/kumo'
import { ArrowUpIcon, List } from '@phosphor-icons/react'
import ReactMarkdown from 'react-markdown'
import rehypeSanitize from 'rehype-sanitize'
import { Sidebar } from '../components/Sidebar'
import { useDocuments } from '../lib/use-documents'
import { appToast } from '../lib/toast'

export const Route = createFileRoute('/')({ component: AppPage })

interface ChatMessage {
	id: string
	role: 'user' | 'assistant'
	content: string
}

function toChatMessage(message: UIMessage): ChatMessage | null {
	if (message.role !== 'user' && message.role !== 'assistant') return null
	const content = message.parts
		.filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
		.map((part) => part.text)
		.join('\n')
		.trim()
	if (!content) return null
	return { id: message.id, role: message.role, content }
}

function AppPage() {
	const agent = useAgent({ agent: 'ChatAgent' })
	const { messages, sendMessage, status, clearHistory } = useAgentChat({
		agent,
		// Skip the initial-messages fetch during SSR (it self-fetches the agent
		// URL, which can't resolve inside the SSR worker and kills the render).
		// The browser performs it on hydration instead.
		getInitialMessages: typeof window === 'undefined' ? null : undefined,
	})

	const { documents, error, refreshDocuments, deleteDocument } = useDocuments()
	const [isUploading, setIsUploading] = useState(false)
	const [input, setInput] = useState('')
	const [sidebarOpen, setSidebarOpen] = useState(false)
	const inputRef = useRef<HTMLTextAreaElement>(null)
	const messagesEndRef = useRef<HTMLDivElement>(null)

	const chatMessages = useMemo(
		() => messages.map(toChatMessage).filter((m): m is ChatMessage => m !== null),
		[messages],
	)
	const isStreaming = status === 'submitted' || status === 'streaming'
	const indexedCount = documents.filter((doc) => doc.status === 'indexed').length

	const handleUpload = useCallback(
		async (files: File[]) => {
			setIsUploading(true)
			try {
				const formData = new FormData()
				for (const file of files) {
					formData.append('files', file)
				}
				const response = await fetch('/api/upload', {
					method: 'POST',
					body: formData,
				})
				if (!response.ok) {
					const payload = (await response.json()) as { error?: string }
					throw new Error(payload.error ?? `Upload failed (${response.status})`)
				}
				const payload = (await response.json()) as {
					results: { name: string; status: string; error?: string }[]
				}
				const failed = payload.results.filter((result) => result.status === 'failed')
				if (failed.length > 0) {
					appToast.add({
						title: `${failed.length} of ${payload.results.length} uploads failed`,
						description: failed[0]?.error ?? 'Extraction failed',
						variant: 'error',
					})
				} else {
					appToast.add({
						title: `${payload.results.length} document${payload.results.length === 1 ? '' : 's'} uploaded`,
						description: 'Indexing has started — chat is ready once the status turns green.',
						variant: 'success',
					})
				}
				await refreshDocuments()
			} catch (err) {
				appToast.add({
					title: 'Upload failed',
					description: err instanceof Error ? err.message : 'Unknown error',
					variant: 'error',
				})
			} finally {
				setIsUploading(false)
			}
		},
		[refreshDocuments],
	)

	const handleSend = useCallback(() => {
		const content = input.trim()
		if (!content || isStreaming) return
		setInput('')
		if (inputRef.current) inputRef.current.style.height = 'auto'
		sendMessage({ text: content })
	}, [input, isStreaming, sendMessage])

	const handleKeyDown = useCallback(
		(event: React.KeyboardEvent) => {
			if (event.key === 'Enter' && !event.shiftKey) {
				event.preventDefault()
				handleSend()
			}
		},
		[handleSend],
	)

	const handleInput = useCallback((event: React.ChangeEvent<HTMLTextAreaElement>) => {
		setInput(event.target.value)
		event.target.style.height = 'auto'
		event.target.style.height = `${Math.min(event.target.scrollHeight, 160)}px`
	}, [])

	// Keep the transcript pinned to the latest message while streaming.
	useEffect(() => {
		messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
	}, [chatMessages.length, isStreaming])

	return (
		<div className="flex h-dvh overflow-hidden bg-white">
			{/* Mobile backdrop */}
			{sidebarOpen && (
				<div
					className="fixed inset-0 z-30 bg-zinc-900/30 lg:hidden"
					onClick={() => setSidebarOpen(false)}
				/>
			)}
			<div
				className={cn(
					'fixed inset-y-0 left-0 z-40 lg:static lg:z-auto',
					sidebarOpen ? 'block' : 'hidden lg:block',
				)}
			>
				<Sidebar
					documents={documents}
					onUpload={(files) => {
						setSidebarOpen(false)
						void handleUpload(files)
					}}
					onDelete={(id) => void deleteDocument(id)}
					isUploading={isUploading}
				/>
			</div>

			<main className="relative flex min-w-0 flex-1 flex-col">
				{/* Mobile sidebar toggle */}
				<Button
					variant="secondary"
					shape="square"
					size="sm"
					icon={List}
					aria-label="Open documents"
					className="absolute left-3 top-3 z-20 lg:hidden"
					onClick={() => setSidebarOpen(true)}
				/>

				{/* Transcript */}
				<div className="thin-scroll flex-1 overflow-y-auto">
					<div className="mx-auto w-full max-w-3xl px-4 py-6 md:px-6">
						{error && (
							<p className="mb-4 rounded-md bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>
						)}

						{chatMessages.length === 0 ? (
							<div className="flex flex-col items-center justify-center py-24 text-center">
								<h1 className="text-xl font-semibold text-zinc-900">
									{indexedCount > 0
										? 'Ask anything about your documents'
										: 'Upload a PDF to get started'}
								</h1>
								<p className="mt-2 max-w-md text-sm text-zinc-500">
									{indexedCount > 0
										? `Answers are grounded in your ${indexedCount} indexed document${indexedCount === 1 ? '' : 's'} — with sources.`
										: 'Drop PDFs into the sidebar. Docflare extracts the text (or OCRs scans) and indexes them for chat.'}
								</p>
								{indexedCount === 0 && documents.length > 0 && (
									<p className="mt-1 flex items-center gap-1.5 text-xs text-zinc-400">
										<Loader size={12} aria-label="indexing" />
										{documents.length} document{documents.length === 1 ? '' : 's'} still indexing…
									</p>
								)}
							</div>
						) : (
							<div className="space-y-6">
								{chatMessages.map((message) =>
									message.role === 'user' ? (
										<div key={message.id} className="flex justify-end">
											<div className="max-w-[85%] rounded-2xl rounded-br-sm bg-zinc-900 px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-white">
												{message.content}
											</div>
										</div>
									) : (
										<div key={message.id} className="text-[15px] leading-relaxed text-zinc-800">
											<div className="prose prose-zinc prose-sm max-w-none prose-p:my-2 prose-ul:my-2 prose-ol:my-2 prose-li:my-0 prose-pre:my-3 prose-code:before:content-none prose-code:after:content-none prose-code:rounded prose-code:bg-zinc-100 prose-code:px-1 prose-code:py-0.5 prose-code:text-[13px] prose-table:my-3 prose-th:border prose-th:border-zinc-300 prose-th:px-2 prose-th:py-1 prose-td:border prose-td:border-zinc-300 prose-td:px-2 prose-td:py-1">
												<ReactMarkdown rehypePlugins={[rehypeSanitize]}>
													{message.content}
												</ReactMarkdown>
											</div>
										</div>
									),
								)}
								{isStreaming && (
									<div className="flex items-center gap-2 text-sm text-zinc-400">
										<Loader size={14} aria-label="generating" />
										{status === 'submitted' ? 'Thinking…' : 'Writing…'}
									</div>
								)}
								<div ref={messagesEndRef} />
							</div>
						)}
					</div>
				</div>

				{/* Composer */}
				<div className="border-t border-zinc-200 bg-white p-3 md:p-4">
					<div className="mx-auto w-full max-w-3xl">
						<div className="flex items-end gap-2 rounded-xl border border-zinc-300 bg-white px-3 py-2 shadow-sm focus-within:border-zinc-500">
							<InputArea
								ref={inputRef}
								value={input}
								onChange={handleInput}
								onKeyDown={handleKeyDown}
								placeholder={
									indexedCount > 0 ? 'Ask about your documents…' : 'Upload documents to enable chat…'
								}
								rows={1}
								className="max-h-40 min-h-[24px] flex-1 resize-none border-none bg-transparent text-sm text-zinc-900 shadow-none placeholder:text-zinc-400 focus:outline-none"
							/>
							<Button
								variant={input.trim() && !isStreaming ? 'primary' : 'secondary'}
								shape="square"
								size="sm"
								icon={ArrowUpIcon}
								aria-label="Send message"
								onClick={handleSend}
								disabled={!input.trim() || isStreaming}
							/>
						</div>
						<div className="mt-1.5 flex items-center justify-between px-1">
							<span className="text-[11px] text-zinc-400">
								Enter to send · Shift+Enter for a new line
							</span>
							{chatMessages.length > 0 && (
								<Button
									variant="ghost"
									size="xs"
									onClick={() => void clearHistory()}
									className="text-[11px] text-zinc-400"
								>
									Clear chat
								</Button>
							)}
						</div>
					</div>
				</div>
			</main>
		</div>
	)
}
