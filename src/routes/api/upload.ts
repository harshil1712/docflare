import { createFileRoute } from "@tanstack/react-router";
import { R2_PATHS, MAX_FILE_SIZE, MAX_FILE_COUNT } from "../../lib/config";
import { formatFileSize } from "../../lib/documents";

interface UploadResult {
  id: string;
  name: string;
  size: string;
  bytes: number;
  key: string;
  status: "indexing" | "failed";
  statusUpdatedAt: number;
  /** Workflow instance running the ingestion (classify → OCR → index) */
  workflowId?: string;
  error?: string;
}

// Authentication is handled by Cloudflare Access at the network layer.
// All requests reaching this endpoint have already been authenticated.

function sanitizeFileName(fileName: string): string {
  return fileName.replace(/[^a-zA-Z0-9._-]/gu, "-").replace(/-+/g, "-");
}

function buildDocumentKey(fileName: string, suffix: string): string {
  const safeName = sanitizeFileName(fileName);
  return `${Date.now()}-${crypto.randomUUID()}-${safeName}${suffix}`;
}

async function processSingleFile(file: File, env: Env): Promise<UploadResult> {
  const statusUpdatedAt = Date.now();
  const originalKey = `${R2_PATHS.originals}${buildDocumentKey(file.name, "")}`;
  const markdownKey = `${R2_PATHS.documents}${buildDocumentKey(file.name, ".md")}`;

  try {
    const bytes = await file.arrayBuffer();

    // 1. Store the original — the single source of truth the workflow re-reads.
    await env.DOCS_BUCKET.put(originalKey, bytes, {
      httpMetadata: {
        contentType: "application/pdf",
      },
      customMetadata: {
        originalName: file.name,
        uploadedAt: String(statusUpdatedAt),
      },
    });

    // 2. Trigger the durable ingestion workflow and return immediately.
    //    Extraction, per-page OCR (with retries), markdown assembly, and AI Search
    //    indexing all happen there — each step bounded-memory, resumable.
    const instance = await env.INGESTION.create({
      params: {
        originalKey,
        markdownKey,
        fileName: file.name,
        uploadedAt: statusUpdatedAt,
      },
    });

    return {
      id: markdownKey,
      name: file.name,
      size: formatFileSize(file.size),
      bytes: file.size,
      key: markdownKey,
      status: "indexing",
      statusUpdatedAt,
      workflowId: instance.id,
    };
  } catch (error) {
    return {
      id: markdownKey,
      name: file.name,
      size: formatFileSize(file.size),
      bytes: file.size,
      key: markdownKey,
      status: "failed",
      statusUpdatedAt,
      error: error instanceof Error ? error.message : "Upload failed",
    };
  }
}

export const Route = createFileRoute("/api/upload")({
  server: {
    handlers: {
      POST: async ({ request, context }) => {
        // Type-safe access to the request context. TanStack's Workers runtime
        // attaches the CF-specific shape (context.cf.env); a raw Workers entry
        // (src/server.ts) passes context.env directly. Read both.
        type ServerContext = { cf: { env: Env }; env?: Env };
        const typedContext = context as unknown as ServerContext | undefined;
        const env = typedContext?.cf?.env ?? typedContext?.env;

        if (!env) {
          return Response.json(
            { error: "Missing worker env in request context" },
            { status: 500 },
          );
        }

        const formData = await request.formData();
        const inputFiles = formData.getAll("files");

        const files = inputFiles.filter(
          (entry: FormDataEntryValue): entry is File =>
            entry instanceof File && entry.type === "application/pdf",
        );

        if (files.length === 0) {
          return Response.json(
            { error: "Upload at least one PDF using the files field." },
            { status: 400 },
          );
        }

        // Validate file count
        if (files.length > MAX_FILE_COUNT) {
          return Response.json(
            {
              error: `Maximum ${MAX_FILE_COUNT} files per upload. Received ${files.length}.`,
            },
            { status: 400 },
          );
        }

        // Validate file sizes
        for (const file of files) {
          if (file.size > MAX_FILE_SIZE) {
            return Response.json(
              {
                error: `File "${file.name}" exceeds ${formatFileSize(MAX_FILE_SIZE)} limit (size: ${formatFileSize(file.size)}).`,
              },
              { status: 413 },
            );
          }
        }

        // Store + trigger ingestion for each file — milliseconds per file.
        const settled = await Promise.allSettled(
          files.map((file) => processSingleFile(file, env)),
        );

        const results: UploadResult[] = settled.map((result) => {
          if (result.status === "fulfilled") {
            return result.value;
          }
          return {
            id: `error-${crypto.randomUUID()}`,
            name: "Unknown",
            size: "0 B",
            bytes: 0,
            key: "",
            status: "failed",
            statusUpdatedAt: Date.now(),
            error: result.reason instanceof Error ? result.reason.message : "Processing failed",
          };
        });

        return Response.json({ results });
      },
    },
  },
});
