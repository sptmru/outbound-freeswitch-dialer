import { extname } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { requireAdmin } from "./auth/routes.js";
import type { AppConfig } from "./config.js";

const providers = {
  groq: {
    url: "https://api.groq.com/openai/v1/audio/transcriptions",
    model: "whisper-large-v3-turbo",
    apiKeyEnv: "GROQ_API_KEY",
    languageField: "language"
  },
  openai: {
    url: "https://api.openai.com/v1/audio/transcriptions",
    model: "gpt-transcribe",
    apiKeyEnv: "OPENAI_API_KEY",
    languageField: "languages[]"
  }
} as const;
const MAX_FILE_BYTES = 25_000_000;
const PROVIDER_TIMEOUT_MS = 45_000;
const audioExtensions = new Set([".flac", ".m4a", ".mp3", ".mp4", ".mpeg", ".mpga", ".ogg", ".wav", ".webm"]);

export function registerAudioTranscriptionRoutes(
  app: FastifyInstance,
  config: AppConfig,
  pool: pg.Pool,
  fetchProvider: typeof fetch = fetch
): void {
  const providerName = config.AUDIO_TRANSCRIPTION_PROVIDER;
  const provider = providers[providerName];

  app.post("/admin/audio/transcriptions", async (request, reply) => {
    if (!(await requireAdmin(request, reply, config, pool))) return;

    const apiKey = config[provider.apiKeyEnv];
    if (!apiKey) {
      return reply.code(503).send({ message: "Audio transcription is not configured" });
    }
    if (!request.isMultipart()) {
      return reply.code(415).send({ message: "Content-Type must be multipart/form-data" });
    }

    let form: FormData | null;
    try {
      form = await readTranscriptionForm(request, provider.languageField);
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

    form.set("model", provider.model);
    if (providerName === "groq") form.set("response_format", "json");

    const signal = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
    try {
      const response = await fetchProvider(provider.url, {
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

async function readTranscriptionForm(
  request: FastifyRequest,
  languageField: string
): Promise<FormData | null> {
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
      form.set(languageField, part.value);
    } else {
      valid = false;
    }
  }
  if (!valid || !form.has("file")) return null;
  return form;
}
