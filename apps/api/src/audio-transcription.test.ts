import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import type pg from "pg";
import { registerAudioTranscriptionRoutes } from "./audio-transcription.js";
import { signAuthToken } from "./auth/tokens.js";
import { loadConfig } from "./config.js";
import { registerCookieCsrfProtection, SESSION_COOKIE_NAME } from "./security.js";

const route = "/admin/audio/transcriptions";
const appUrl = "https://dialer.example.com";
const audio = new Blob(["wav fixture"], { type: "audio/wav" });
const userId = "11111111-1111-4111-8111-111111111111";

async function fixture(t: TestContext, options: { env?: NodeJS.ProcessEnv; role?: "admin" | "agent" } = {}) {
  const { env, role = "admin" } = options;
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 1_000_000, files: 1 } });

  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_APP_URL: appUrl,
    JWT_SECRET: "test-jwt-secret-that-is-long-enough",
    DATABASE_URL: "postgresql://localhost/test",
    GROQ_API_KEY: "groq-test-key",
    ...env
  });
  const user = {
    id: userId,
    email: "user@example.com",
    name: "User",
    role,
    auth_version: 1,
    is_active: true
  };
  const pool = {
    query: async () => ({ rows: [user] })
  } as unknown as pg.Pool;
  const token = signAuthToken(config, { sub: user.id, email: user.email, role, ver: user.auth_version });
  const provider = t.mock.fn<typeof fetch>(async () =>
    Response.json({ text: "Здравствуйте!", ignored: true })
  );
  registerCookieCsrfProtection(app, config);
  registerAudioTranscriptionRoutes(app, config, pool, provider);

  async function upload(
    form: FormData,
    headers: Record<string, string> = { authorization: `Bearer ${token}` }
  ) {
    const request = new Request(`${appUrl}${route}`, { method: "POST", body: form });
    return app.inject({
      method: "POST",
      url: route,
      headers: { "content-type": request.headers.get("content-type")!, ...headers },
      payload: Buffer.from(await request.arrayBuffer())
    });
  }

  return { app, token, provider, upload };
}

function audioForm() {
  const form = new FormData();
  form.append("file", audio, "customer-recording.WAV");
  return form;
}

test("posts one file and language to Groq and returns only the transcript", async (t) => {
  const { provider, upload } = await fixture(t);
  const form = audioForm();
  form.append("language", "ru");
  const response = await upload(form);

  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.json(), { text: "Здравствуйте!" });
  assert.equal(provider.mock.callCount(), 1);
  const [url, options] = provider.mock.calls[0].arguments;
  assert.equal(url, "https://api.groq.com/openai/v1/audio/transcriptions");
  assert.equal(options?.method, "POST");
  assert.equal(options?.redirect, "error");
  assert.equal(new Headers(options?.headers).get("authorization"), "Bearer groq-test-key");
  assert.ok(options?.body instanceof FormData);
  const submittedFile = options.body.get("file");
  assert.ok(submittedFile instanceof File);
  assert.equal(submittedFile.name, "audio.wav");
  assert.equal(await submittedFile.text(), await audio.text());
  assert.equal(options.body.get("language"), "ru");
  assert.equal(options.body.get("model"), "whisper-large-v3-turbo");
  assert.equal(options.body.get("response_format"), "json");
});

test("posts the audio and language hint to OpenAI using only the OpenAI key", async (t) => {
  const { provider, upload } = await fixture(t, {
    env: { AUDIO_TRANSCRIPTION_PROVIDER: "openai", OPENAI_API_KEY: "openai-test-key" }
  });
  const form = audioForm();
  form.append("language", "ru");
  provider.mock.mockImplementationOnce(
    async () => Response.json({ text: "Здравствуйте!", languages: [{ code: "ru" }] }),
    0
  );
  const response = await upload(form);

  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.json(), { text: "Здравствуйте!" });
  assert.equal(provider.mock.callCount(), 1);
  const [url, options] = provider.mock.calls[0].arguments;
  assert.equal(url, "https://api.openai.com/v1/audio/transcriptions");
  assert.equal(options?.method, "POST");
  assert.equal(options?.redirect, "error");
  assert.equal(new Headers(options?.headers).get("authorization"), "Bearer openai-test-key");
  assert.ok(options?.body instanceof FormData);
  const submittedFile = options.body.get("file");
  assert.ok(submittedFile instanceof File);
  assert.equal(submittedFile.name, "audio.wav");
  assert.equal(await submittedFile.text(), await audio.text());
  assert.deepEqual(options.body.getAll("languages[]"), ["ru"]);
  assert.equal(options.body.has("language"), false);
  assert.equal(options.body.get("model"), "gpt-transcribe");
  assert.equal(options.body.has("response_format"), false);

  assert.equal((await upload(audioForm())).statusCode, 200);
  const autoDetectBody = provider.mock.calls[1].arguments[1]?.body;
  assert.ok(autoDetectBody instanceof FormData);
  assert.equal(autoDetectBody.has("languages[]"), false);
});

test("requires an administrator and honors session-cookie origin checks", async (t) => {
  const admin = await fixture(t);
  const agent = await fixture(t, { role: "agent" });
  assert.equal((await admin.upload(audioForm(), {})).statusCode, 401);
  assert.equal((await agent.upload(audioForm())).statusCode, 403);
  const cookieHeader = `${SESSION_COOKIE_NAME}=${admin.token}`;
  assert.equal((await admin.upload(audioForm(), { cookie: cookieHeader })).statusCode, 403);
  assert.equal(admin.provider.mock.callCount(), 0);
  assert.equal(agent.provider.mock.callCount(), 0);

  const response = await admin.upload(audioForm(), { cookie: cookieHeader, origin: appUrl });
  assert.equal(response.statusCode, 200, response.body);
  const body = admin.provider.mock.calls[0].arguments[1]?.body;
  assert.ok(body instanceof FormData);
  assert.equal(body.has("language"), false);
});

test("rejects invalid uploads before calling Groq", async (t) => {
  const { app, token, provider, upload } = await fixture(t);
  const invalidLanguage = audioForm();
  invalidLanguage.append("language", "russian");
  const unsupportedFile = new FormData();
  unsupportedFile.append("file", audio, "audio.txt");
  const emptyFile = new FormData();
  emptyFile.append("file", new Blob(), "audio.wav");
  const noFile = new FormData();
  noFile.append("language", "ru");

  for (const invalid of [invalidLanguage, unsupportedFile, emptyFile, noFile]) {
    assert.equal((await upload(invalid)).statusCode, 400);
  }
  const duplicate = audioForm();
  duplicate.append("file", audio, "duplicate.wav");
  assert.equal((await upload(duplicate)).statusCode, 413);
  const unsupportedType = await app.inject({
    method: "POST",
    url: route,
    headers: { authorization: `Bearer ${token}` },
    payload: { file: "not multipart" }
  });
  assert.equal(unsupportedType.statusCode, 415);
  const missingBoundary = await app.inject({
    method: "POST",
    url: route,
    headers: { authorization: `Bearer ${token}`, "content-type": "multipart/form-data" },
    payload: "missing boundary"
  });
  assert.equal(missingBoundary.statusCode, 400);
  assert.equal(provider.mock.callCount(), 0);
});

test("accepts the documented file size limit and rejects an extra byte", async (t) => {
  const { provider, upload } = await fixture(t);
  for (const size of [25_000_000, 25_000_001]) {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(size)]), "audio.wav");
    const response = await upload(form);
    assert.equal(response.statusCode, size === 25_000_000 ? 200 : 413, response.body);
  }
  assert.equal(provider.mock.callCount(), 1);
});

test("requires the selected provider's key even when the other key is set", async (t) => {
  for (const env of [
    { AUDIO_TRANSCRIPTION_PROVIDER: "groq", GROQ_API_KEY: "", OPENAI_API_KEY: "openai-test-key" },
    { AUDIO_TRANSCRIPTION_PROVIDER: "openai", OPENAI_API_KEY: "" }
  ]) {
    const disabled = await fixture(t, { env });
    const response = await disabled.upload(audioForm());
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), { message: "Audio transcription is not configured" });
    assert.equal(disabled.provider.mock.callCount(), 0);
  }
});

test("reports provider errors without returning upstream payloads", async (t) => {
  const { provider, upload } = await fixture(t);
  provider.mock.mockImplementationOnce(
    async () =>
      new Response("upstream data", {
        status: 429,
        headers: { "Retry-After": "17" }
      }),
    0
  );
  provider.mock.mockImplementationOnce(async () => new Response("upstream data", { status: 400 }), 1);
  provider.mock.mockImplementationOnce(async () => new Response("upstream data", { status: 401 }), 2);
  provider.mock.mockImplementationOnce(async () => Response.json({ unexpected: "upstream data" }), 3);

  const limited = await upload(audioForm());
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers["retry-after"], "17");
  assert.deepEqual(limited.json(), { message: "Audio transcription rate limit exceeded" });
  const rejected = await upload(audioForm());
  assert.equal(rejected.statusCode, 400);
  assert.deepEqual(rejected.json(), {
    message: "Transcription provider rejected the audio or language"
  });
  for (const message of [
    "Audio transcription provider failed",
    "Invalid audio transcription provider response"
  ]) {
    const response = await upload(audioForm());
    assert.equal(response.statusCode, 502);
    assert.deepEqual(response.json(), { message });
  }
});
