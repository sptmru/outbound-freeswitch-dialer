import { extname } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { requireAdmin } from "./auth/routes.js";
import type { AppConfig } from "./config.js";

const GROQ_TRANSCRIPTIONS_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const GROQ_MODEL = "whisper-large-v3-turbo";
const MAX_FILE_BYTES = 25_000_000;
const GROQ_TIMEOUT_MS = 45_000;
const audioExtensions = new Set([".flac", ".m4a", ".mp3", ".mp4", ".mpeg", ".mpga", ".ogg", ".wav", ".webm"]);

export function registerAudioTranscriptionRoutes(
  app: FastifyInstance,
  config: AppConfig,
  pool: pg.Pool,
  fetchGroq: typeof fetch = fetch
): void {
  app.post("/admin/audio/transcriptions", async (request, reply) => {
    if (!(await requireAdmin(request, reply, config, pool))) return;

    const apiKey = config.GROQ_API_KEY;
    if (!apiKey) {
      return reply.code(503).send({ message: "Audio transcription is not configured" });
    }
    if (!request.isMultipart()) {
      return reply.code(415).send({ message: "Content-Type must be multipart/form-data" });
    }

    let form: FormData | null;
    try {
      form = await readTranscriptionForm(request);
    } catch (error) {
      if (error instanceof Error && "statusCode" in error && error.statusCode === 413) {
        return reply
          .code(413)
          .send({ message: "Upload one audio file up to 25 MB and at most one language field" });
      }
      return reply.code(400).send({ message: "Invalid multipart audio upload" });
    }
    if (!form) {
      return reply.code(400).send({
        message: "Provide one supported, non-empty audio file and an optional two-letter language code"
      });
    }

    const signal = AbortSignal.timeout(GROQ_TIMEOUT_MS);
    try {
      const response = await fetchGroq(GROQ_TRANSCRIPTIONS_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}` },
        body: form,
        redirect: "error",
        signal
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        switch (response.status) {
          case 400:
          case 415:
          case 422:
            return reply.code(400).send({ message: "Transcription provider rejected the audio or language" });
          case 413:
            return reply
              .code(413)
              .send({ message: "Audio file is too large for the transcription provider" });
          case 429: {
            const retryAfter = response.headers.get("retry-after");
            if (retryAfter && /^\d+$/.test(retryAfter)) reply.header("Retry-After", retryAfter);
            return reply.code(429).send({ message: "Audio transcription rate limit exceeded" });
          }
          default:
            request.log.warn({ upstreamStatus: response.status }, "Audio transcription provider failed");
            return reply.code(502).send({ message: "Audio transcription provider failed" });
        }
      }

      const result: unknown = await response.json();
      if (result && typeof result === "object" && "text" in result && typeof result.text === "string") {
        return reply.header("Cache-Control", "no-store").send({ text: result.text });
      }
      request.log.warn("Audio transcription provider returned an invalid response");
      return reply.code(502).send({ message: "Invalid audio transcription provider response" });
    } catch {
      if (signal.aborted) {
        return reply.code(504).send({ message: "Audio transcription provider timed out" });
      }
      request.log.warn("Audio transcription provider request failed");
      return reply.code(502).send({ message: "Audio transcription provider failed" });
    }
  });
}

async function readTranscriptionForm(request: FastifyRequest): Promise<FormData | null> {
  const form = new FormData();
  let valid = true;
  for await (const part of request.parts({
    limits: { fileSize: MAX_FILE_BYTES + 1, files: 1, fields: 1, fieldSize: 16, parts: 3 }
  })) {
    if (part.type === "file") {
      const data = await part.toBuffer();
      if (data.length > MAX_FILE_BYTES) throw new request.server.multipartErrors.RequestFileTooLargeError();
      const extension = extname(part.filename).toLowerCase();
      if (part.fieldname !== "file" || !audioExtensions.has(extension) || data.length === 0) {
        valid = false;
      } else {
        form.set("file", new Blob([new Uint8Array(data)]), `audio${extension}`);
      }
    } else if (
      part.fieldname === "language" &&
      typeof part.value === "string" &&
      /^[a-z]{2}$/.test(part.value)
    ) {
      form.set("language", part.value);
    } else {
      valid = false;
    }
  }
  if (!valid || !form.has("file")) return null;
  form.set("model", GROQ_MODEL);
  form.set("response_format", "json");
  return form;
}
