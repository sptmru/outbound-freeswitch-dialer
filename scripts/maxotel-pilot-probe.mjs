/* global window, AudioContext, MediaStream */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import dgram from "node:dgram";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { cleanupFixture } from "../tests/fixtures/inbound/cleanup.mjs";
import { limitedExecutor } from "../tests/fixtures/inbound/supervisor.mjs";
import { hashSecret } from "../apps/api/dist-test/auth/passwords.js";
import { encryptSecret } from "../apps/api/dist-test/auth/crypto.js";
import { sendFreeSwitchApiCommand } from "../apps/api/dist-test/esl.js";
import { ingressRequest } from "../apps/api/dist-test/ingress-agent.js";
import { digest, parse } from "./a04-sip-client.mjs";
import { invite } from "./a02-ingress-probe.mjs";
import { assertTone, decodeUlaw, endpoint, power, until } from "./a05-media.mjs";

const directory = process.argv[2];
assert.match(directory ?? "", /^\/tmp\/outbound-e02\.[A-Za-z0-9]+$/);
const credentials = process.env.MAXOTEL_TEST_CREDENTIALS;
const gatewayDir = process.env.MAXOTEL_GATEWAY_DIR;
const managed = Boolean(gatewayDir);
assert.match(credentials ?? "", /^\/tmp\/outbound-maxotel-credentials\.[A-Za-z0-9]+$/);
const accounts = (await readFile(credentials, "utf8"))
  .trim()
  .split("\n")
  .map((row) => row.split("|"));
const password = randomUUID();
const sipEncryptionKey = randomUUID() + randomUUID();
const jwtSecret = randomUUID() + randomUUID();
const storage = join(directory, "recordings");
const socketPath = join(directory, "agent.sock");
const publicOrigin = "http://127.0.0.1:4189";
const serverPort = 4188;
const report = {
  boundary: "Local registrar and SIP peer, real product API, PostgreSQL, FreeSWITCH and Chromium",
  scenarios: []
};
const save = () => writeFile(join(directory, "maxotel-report.json"), JSON.stringify(report, null, 2));
async function pass(name, evidence = {}) {
  report.scenarios.push({ name, ...evidence });
  await save();
  console.log(`PASS ${name}`);
}
const esl = {
  FREESWITCH_ESL_HOST: "127.0.0.1",
  FREESWITCH_ESL_PORT: 8021,
  FREESWITCH_ESL_PASSWORD: "a02-disposable-only"
};
const command = async (value) => (await sendFreeSwitchApiCommand(esl, value, 1000)).body.trim();
const children = [];
function launch(script, env) {
  const child = fork(fileURLToPath(new URL(`../apps/api/dist-test/${script}.js`, import.meta.url)), [], {
    cwd: directory,
    env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", ...env },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  children.push(child);
  const logs = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      for (const line of chunk.split("\n")) {
        try {
          const log = JSON.parse(line);
          if (log.msg) logs.push({ message: log.msg, code: log.err?.code });
        } catch {
          if (line.startsWith("Error:")) logs.push({ message: line });
        }
        if (logs.length > 35) logs.shift();
      }
    });
  }
  child.labLogs = logs;
  return child;
}

async function startRegistrar() {
  const socket = dgram.createSocket("udp4");
  const registrations = new Map();
  const blocked = new Set();
  const rejected = new Map();
  const deregistered = new Map();
  const authenticated = new Map();
  const challenge = `Digest realm="maxotel.local", nonce="${randomUUID()}", algorithm=MD5`;
  socket.on("message", (raw, peer) => {
    const { first, headers } = parse(raw.toString());
    if (!first.startsWith("REGISTER ")) return;
    const account = accounts.find(([, username]) => headers.to?.includes(`sip:${username}@`));
    const contact = headers.contact?.match(/<([^>]+)>/)?.[1];
    if (!account || !contact) return;
    const [extension, username, secret] = account;
    const uri = first.split(" ")[1];
    const expected = digest(challenge, username, secret, uri).match(/response="([^"]+)"/)[1];
    const proof = headers.authorization?.match(/response="([^"]+)"/)?.[1];
    const expires =
      contact.includes("expires=0") || headers.expires === "0" || /;expires=0(?:;|$)/.test(headers.contact);
    const code = blocked.has(extension) ? 403 : proof === expected ? 200 : proof ? 403 : 401;
    if (proof && code === 403 && !expires) rejected.set(extension, (rejected.get(extension) ?? 0) + 1);
    if (code === 200) {
      if (expires) {
        deregistered.set(extension, (deregistered.get(extension) ?? 0) + 1);
        if (registrations.get(extension) === contact.replace(/;expires=0$/, ""))
          registrations.delete(extension);
      } else {
        registrations.set(extension, contact);
        authenticated.set(extension, (authenticated.get(extension) ?? 0) + 1);
      }
    }
    const response = [
      `SIP/2.0 ${code} ${code === 200 ? "OK" : code === 401 ? "Unauthorized" : "Forbidden"}`,
      `Via: ${headers.via}`,
      `From: ${headers.from}`,
      `To: ${headers.to};tag=lab-registrar`,
      `Call-ID: ${headers["call-id"]}`,
      `CSeq: ${headers.cseq}`,
      ...(code === 401 ? [`WWW-Authenticate: ${challenge}`] : []),
      ...(code === 200
        ? [`Contact: <${contact}>;expires=${expires ? 0 : 60}`, `Expires: ${expires ? 0 : 60}`]
        : []),
      "Content-Length: 0",
      "",
      ""
    ].join("\r\n");
    socket.send(response, peer.port, peer.address);
  });
  socket.bind(5071, "127.0.0.2");
  await once(socket, "listening");
  return { registrations, blocked, rejected, deregistered, authenticated, close: () => socket.close() };
}
function startWeb() {
  const dist = fileURLToPath(new URL("../apps/web/dist/", import.meta.url));
  return http
    .createServer((request, response) => {
      if (request.url.startsWith("/api/")) {
        const proxy = http.request(
          {
            hostname: "127.0.0.1",
            port: serverPort,
            method: request.method,
            headers: request.headers,
            path: request.url.slice(4)
          },
          (upstream) => {
            response.writeHead(upstream.statusCode, upstream.headers);
            upstream.pipe(response);
          }
        );
        proxy.on("error", () => {
          if (!response.headersSent) response.writeHead(502);
          response.end();
        });
        response.on("close", () => proxy.destroy());
        request.pipe(proxy);
        return;
      }
      const pathname = new URL(request.url, publicOrigin).pathname;
      const asset = pathname.startsWith("/assets/");
      const filename = asset ? join(dist, "assets", basename(pathname)) : join(dist, "index.html");
      response.setHeader(
        "Content-Type",
        asset ? (pathname.endsWith(".css") ? "text/css" : "text/javascript") : "text/html"
      );
      createReadStream(filename)
        .on("error", () => response.destroy())
        .pipe(response);
    })
    .listen(4189, "127.0.0.1");
}
function toneWav() {
  const samples = 48000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++)
    wav.writeInt16LE(Math.round(14000 * Math.sin((2 * Math.PI * 880 * i) / 48000)), 44 + i * 2);
  return wav;
}

async function login(browser, name, campaign, path = "/") {
  const context = await browser.newContext({ permissions: ["microphone"], ignoreHTTPSErrors: true });
  await context.addInitScript(() => {
    const Native = window.RTCPeerConnection;
    window.localStorage.setItem("outbound_dialer_audio_processing_profile", "natural");
    window.pilotPeers = [];
    window.pilotRings = 0;
    window.RTCPeerConnection = class extends Native {
      constructor(...args) {
        super(...args);
        window.pilotPeers.push(this);
      }
    };
    const Play = window.HTMLMediaElement.prototype.play;
    window.HTMLMediaElement.prototype.play = function (...args) {
      if (this.src.startsWith("blob:") && this.loop) {
        window.pilotRings++;
        window.pilotRing = this;
        window.pilotStop = null;
        this.addEventListener(
          "pause",
          () => {
            window.pilotStop = Date.now();
          },
          { once: true }
        );
      }
      return Play.apply(this, args);
    };
  });
  const page = await context.newPage();
  page.pilotSip = [];
  page.on("websocket", (socket) => {
    const observe =
      (direction) =>
      ({ payload }) => {
        if (typeof payload !== "string") return;
        const first = payload.split("\r\n")[0];
        if (!/^(INVITE |ACK |BYE |SIP\/2\.0 )/.test(first)) return;
        page.pilotSip.push({
          direction,
          kind: first.startsWith("SIP/") ? first : first.split(" ")[0],
          cseq: payload.match(/^CSeq: [0-9]+ (\w+)/im)?.[1],
          media: payload.match(/^m=audio [^\r\n]+/im)?.[0],
          dtls: /^a=fingerprint:/im.test(payload)
        });
      };
    socket.on("framesent", observe("sent"));
    socket.on("framereceived", observe("received"));
  });

  await page.goto(`${publicOrigin}${path}?campaignId=${campaign}`);
  await page.getByLabel("Email").fill(`${name}@maxotel.local`);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
  return page;
}

const accept = (page) => page.getByRole("button", { name: "Accept", exact: true });
const hangup = (page) => page.getByRole("button", { name: "Hang up", exact: true });
const noOffer = async (page, action) => {
  const rings = await page.evaluate(() => window.pilotRings);
  await action();
  await expect(accept(page)).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.pilotRings), rings);
};
async function browserAudio(page, expectedFrequency) {
  const decoded = await page.evaluate(async () => {
    const peer = [...window.pilotPeers].reverse().find((item) => item.connectionState === "connected");
    const track = peer?.getReceivers().find((item) => item.track?.kind === "audio")?.track;
    if (!track) return null;
    const context = new AudioContext();
    const source = context.createMediaStreamSource(new MediaStream([track]));
    const processor = context.createScriptProcessor(4096, 1, 1);
    const captured = [];
    source.connect(processor);
    processor.connect(context.destination);
    processor.onaudioprocess = (event) => captured.push(...event.inputBuffer.getChannelData(0));
    await context.resume();
    await new Promise((resolve) => setTimeout(resolve, 600));
    await context.close();
    return { rate: context.sampleRate, captured };
  });
  assert.ok(decoded?.captured.length > 9600, "No decoded browser audio samples");
  const level = power(decoded.captured, expectedFrequency, decoded.rate);
  const noise = power(decoded.captured, 1337, decoded.rate);
  assert.ok(
    level > 0.015 && level > noise * 5,
    `Missing ${expectedFrequency} Hz in decoded browser audio (${level})`
  );
  return { frequency: expectedFrequency, samples: decoded.captured.length, level, noise };
}

let registrar, fixture, limited, api, browser, web, outbound;
try {
  registrar = await startRegistrar();
  await until(
    async () => {
      try {
        return (await command("sofia status")).includes("internal-webrtc");
      } catch {
        return false;
      }
    },
    "FreeSWITCH startup",
    30000
  );
  report.freeSwitch = await command("version");
  const database = { host: join(directory, "socket"), database: "e02", user: "postgres" };
  fixture = await cleanupFixture(database);
  const { pool, campaignId } = fixture;
  const one = (sql, values) => pool.query(sql, values).then((result) => result.rows[0]);
  const encrypted = encryptSecret({ JWT_SECRET: jwtSecret }, password);
  const hash = await hashSecret(password);
  await pool.query(
    "update agents set sip_password_encrypted=$1,availability_status='available' where id=$2",
    [encrypted, fixture.agentId]
  );
  await pool.query("update users set email='alice@maxotel.local',name='Alice',password_hash=$1 where id=$2", [
    hash,
    fixture.userId
  ]);
  await pool.query("delete from agent_desk_sessions where id=$1", [fixture.input.deskSessionId]);
  const bobUser = await one(
    "insert into users(email,name,role,password_hash) values('bob@maxotel.local','Bob','agent',$1) returning id",
    [hash]
  );
  const bob = await one(
    "insert into agents(user_id,sip_username,sip_password_hash,sip_password_encrypted,display_name) values($1,'pilot_bob',$2,$3,'Bob') returning id",
    [bobUser.id, hash, encrypted]
  );
  await pool.query("update agent_call_slots set reconciliation_required=false where agent_id=$1", [bob.id]);
  await pool.query(
    "insert into users(email,name,role,password_hash) values('admin@maxotel.local','Operator','admin',$1)",
    [hash]
  );
  if (managed) {
    const carol = await one(
      "insert into users(email,name,role,password_hash) values('carol@maxotel.local','Carol','agent',$1) returning id",
      [hash]
    );
    const agent = await one(
      "insert into agents(user_id,sip_username,sip_password_hash,sip_password_encrypted,display_name) values($1,'pilot_carol',$2,$3,'Carol') returning id",
      [carol.id, hash, encrypted]
    );
    await pool.query("update agent_call_slots set reconciliation_required=false where agent_id=$1", [
      agent.id
    ]);
  }
  limited = await limitedExecutor(fixture, database);
  const uri = new URL("postgresql://postgres@localhost/e02");
  uri.searchParams.set("host", database.host);
  uri.searchParams.set("options", `-c search_path=${fixture.schema}`);
  const execUri = new URL(uri);
  execUri.username = limited.database.user;
  execUri.password = limited.database.password;
  const journal = launch("ingress-agent", {
    FREESWITCH_INGRESS_ENABLED: "true",
    FREESWITCH_INGRESS_SOCKET: socketPath,
    FREESWITCH_INGRESS_JOURNAL_SLOTS: "16",
    FREESWITCH_ESL_PASSWORD: esl.FREESWITCH_ESL_PASSWORD
  });
  await writeFile(join(directory, "journal-agent.pid"), String(journal.pid));
  await until(async () => {
    try {
      return Boolean(JSON.parse(await ingressRequest(socketPath, "/status")).journalId);
    } catch {
      return false;
    }
  }, "Journal startup");
  outbound = await endpoint({
    username: "12125550155",
    source: "127.0.0.4",
    frequency: 550,
    maxRtpPort: 20080
  });
  const apiEnv = {
    ...esl,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(serverPort),
    PUBLIC_APP_URL: publicOrigin,
    DATABASE_URL: uri.href,
    CALL_EXECUTOR_DATABASE_URL: execUri.href,
    JWT_SECRET: jwtSecret,
    CALL_COORDINATION_ENABLED: "true",
    FREESWITCH_INGRESS_ENABLED: "true",
    FREESWITCH_INBOUND_CONFIG_ENABLED: "true",
    FREESWITCH_INGRESS_SOCKET: socketPath,
    FREESWITCH_GENERATED_CONFIG_DIR: join(directory, "generated"),
    FREESWITCH_INBOUND_TRUSTED_CIDRS: "127.0.0.2/32",
    FREESWITCH_INBOUND_PRE_ADMISSION_LIMIT: "8",
    FREESWITCH_DOMAIN: "a04.invalid",
    FREESWITCH_WEBRTC_PUBLIC_WS_URL: "wss://127.0.0.1:7443",
    SIP_TRUNK_MODE: "ip_auth",
    SIP_TRUNK_PROXY: outbound.address,
    SIP_TRUNK_CALLER_ID: "+12125550199",
    CALL_RECORDINGS_STORAGE_DIR: storage,
    ICE_STUN_URLS: "",
    SIP_SECRET_ENCRYPTION_KEY: sipEncryptionKey,
    MAXOTEL_PROVISIONING: managed ? "managed" : "legacy",
    MAXOTEL_AGENT_EXTENSIONS: managed ? "" : `101:${fixture.agentId},102:${bob.id}`,
    MAXOTEL_GATEWAY_DIR: gatewayDir ?? "",
    MAXOTEL_SIP_PROXY: "127.0.0.2:5071",
    MAXOTEL_TRUSTED_CIDRS: "127.0.0.2/32",
    MAXOTEL_DID_HEADER: "X-Lab-DID",
    MAXOTEL_QUEUE_HEADER: "X-Lab-Queue",
    MAXOTEL_CALL_ID_HEADER: "X-Lab-Call"
  };
  async function startApi(enabled) {
    await writeFile(join(directory, "microphone.wav"), toneWav());
    api = launch("server", { ...apiEnv, MAXOTEL_ENABLED: String(enabled) });
    await until(
      async () => {
        if (api.exitCode !== null)
          throw new Error(`Product API exited at startup (${api.exitCode}) ${JSON.stringify(api.labLogs)}`);
        try {
          return (await fetch(`http://127.0.0.1:${serverPort}/`)).ok;
        } catch {
          return false;
        }
      },
      "Product API startup",
      15000
    ).catch((error) => {
      throw new Error(`${error.message}: ${JSON.stringify(api.labLogs)}`);
    });
  }
  await startApi(true);
  web = startWeb();
  browser = await chromium.launch({
    args: [
      "--ignore-certificate-errors",
      "--allow-loopback-in-peer-connection",
      "--no-sandbox",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${join(directory, "microphone.wav")}`,
      "--autoplay-policy=no-user-gesture-required"
    ]
  });
  report.chromium = browser.version();
  const [alice, bobPage, admin] = await Promise.all([
    login(browser, "alice", campaignId),
    login(browser, "bob", campaignId),
    login(browser, "admin", campaignId, "/call-history")
  ]);
  const registered = () => admin.evaluate(() => fetch("/api/admin/maxotel/extensions").then((r) => r.json()));
  const liveDesk = (page) =>
    page.evaluate(() => fetch(`/api/agent/desk${window.location.search}`).then((r) => r.json()));
  for (const page of [alice, bobPage])
    await expect
      .poll(async () => (await liveDesk(page)).coordination?.actions.manualStart.allowed)
      .toBe(true);
  const extensionsPanel = admin.getByRole("region", { name: "MaxoTel Hosted PBX" });
  const extensionRow = (extension) =>
    extensionsPanel.getByRole("row").filter({
      has: admin.getByRole("rowheader", { name: extension, exact: true })
    });
  const extensionForm = () => extensionsPanel.locator("form");
  const isRegistered = (extension) =>
    expect
      .poll(async () => (await registered()).extensions.find((row) => row.extension === extension)?.state, {
        timeout: 30000
      })
      .toBe("registered");
  async function addExtension(extension, username, secret, agent) {
    await extensionsPanel.getByRole("button", { name: "Add extension", exact: true }).click();
    const form = extensionForm();
    await form.getByLabel("Extension number").fill(extension);
    await form.getByLabel("SIP username").fill(username);
    await form.getByLabel("SIP password", { exact: true }).fill(secret);
    await form.getByLabel("Assigned agent").selectOption({ label: agent });
    await form.getByRole("button", { name: "Save extension" }).click();
  }
  async function editExtension(extension) {
    await extensionRow(extension).getByRole("button", { name: "Edit", exact: true }).click();
    const form = extensionForm();
    assert.equal((await form.getByLabel("New SIP password").inputValue()).length, 0);
    return form;
  }
  async function confirmAction(extension, name) {
    admin.once("dialog", async (dialog) => {
      assert.ok(dialog.message().includes(extension));
      await dialog.accept();
    });
    await extensionRow(extension).getByRole("button", { name, exact: true }).click();
  }

  if (managed) {
    report.freeSwitch = await command("version");
    await admin.getByRole("button", { name: "Inbound routing" }).click();
    await expect(extensionsPanel.getByText("No extensions configured.")).toBeVisible();
    assert.equal(registrar.registrations.size, 0);
    await addExtension(...accounts[0], "Alice (alice@maxotel.local)");
    await isRegistered("101");
    await expect(extensionRow("101")).toContainText("Registered");
    await until(() => registrar.registrations.has("101"), "Authenticated registration for extension A");

    const initialSwitch = await command("global_getvar core_uuid");
    assert.match(initialSwitch, /^[a-f0-9-]{36}$/);
    const initialApi = api.pid;
    const a = await call("101");
    const aId = await pending(alice);
    await accept(alice).click();
    await until(
      async () => (await one("select agent_connected_at from calls where id=$1", [aId])).agent_connected_at,
      "A is connected before adding B",
      12000
    );
    const outId = await startOutbound(bobPage);
    const before = a.control.packets().length;
    const beforeBrowserMedia = await browserAudio(alice, 660);
    const beforePeerMedia = assertTone(
      a.control
        .packets()
        .slice(before)
        .filter((p) => p.type === 0)
        .flatMap((p) => p.payload.map(decodeUlaw)),
      880
    );
    const extensionApi = "**/api/admin/maxotel/extensions";
    await admin.route(extensionApi, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const saved = await route.fetch();
      assert.equal(saved.status(), 201);
      await route.abort("connectionreset");
    });
    await addExtension(...accounts[1], "Bob (bob@maxotel.local)");
    await expect(extensionsPanel.getByRole("alert")).toBeVisible();
    await admin.unroute(extensionApi);
    await extensionForm().getByRole("button", { name: "Save extension" }).click();
    await isRegistered("102");
    await until(() => registrar.registrations.has("102"), "Authenticated registration for extension B");
    const after = a.control.packets().length;
    const browserMedia = await browserAudio(alice, 660);
    const peerMedia = assertTone(
      a.control
        .packets()
        .slice(after)
        .filter((p) => p.type === 0)
        .flatMap((p) => p.payload.map(decodeUlaw)),
      880
    );
    assert.equal((await liveDesk(bobPage)).activeCall?.id, outId);
    const outboundMedia = await browserAudio(bobPage, 550);
    assert.equal(await command("global_getvar core_uuid"), initialSwitch);
    assert.equal(api.pid, initialApi);
    a.control.hangup();
    assert.equal((await a.result).final, 200);
    await hangup(bobPage).click();
    await pass("Admin adds B while A and an outbound call carry decoded media", {
      beforeBrowserMedia,
      beforePeerMedia,
      browserMedia,
      peerMedia,
      outboundMedia,
      switchUnchanged: true,
      apiUnchanged: true,
      retriedAfterLostResponse: true,
      inbound: await terminal(aId, "answered"),
      outbound: await terminal(outId, "answered")
    });
    await extensionsPanel.screenshot({ path: join(directory, "maxotel-admin.png") });

    await addExtension(...accounts[0], "Carol (carol@maxotel.local)");
    await expect(extensionsPanel.getByRole("alert")).toContainText("already configured");
    await extensionForm().getByRole("button", { name: "Cancel" }).click();
    await admin.reload();
    await expect(extensionRow("102")).toContainText("Bob");
    await editExtension("102");
    await extensionForm().getByRole("button", { name: "Cancel" }).click();
    await extensionRow("102").getByRole("button", { name: "Check registration" }).click();
    await expect(extensionsPanel.getByRole("status")).toContainText("Registration check requested.");
    await extensionsPanel.getByRole("searchbox").fill("Alice");
    await expect(extensionRow("102")).toHaveCount(0);
    await extensionsPanel.getByRole("searchbox").clear();
    await admin.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(admin.getByRole("link", { name: /MaxoTel 102.*Registered/ })).toBeVisible();
    await admin.getByRole("link", { name: /MaxoTel 102.*Registered/ }).click();
    await expect(extensionRow("102")).toBeVisible();
    await extensionsPanel.getByRole("searchbox").clear();
    await pass("Admin sees duplicates, registration checks, search and Users link after reload");
    await admin.getByRole("button", { name: "Call history", exact: true }).click();
  }
  await expect.poll(registered, { timeout: 35000 }).toMatchObject({
    enabled: true,
    extensions: [
      { extension: "101", state: "registered" },
      { extension: "102", state: "registered" }
    ]
  });
  if (!managed) await until(() => registrar.registrations.has("103"), "Unmapped extension registered", 20000);
  assert.equal(new Set(registrar.registrations.values()).size, managed ? 2 : 3);
  assert.equal(await alice.evaluate(() => fetch("/api/admin/maxotel/extensions").then((r) => r.status)), 403);
  await pass("Two distinct mapped contacts and admin-only registration status");

  async function call(
    extension,
    { caller = "+12125550123", identity, source, metadata = false, contactOverride, ...options } = {}
  ) {
    const contact = contactOverride ?? registrar.registrations.get(extension);
    assert.ok(contact, `Missing registered Contact for extension ${extension}`);
    const match = contact.match(/^sip:(gw\+maxotel-\d+(?:-[a-f0-9]{32})?)@127\.0\.0\.1:(\d+)(?:;|$)/);
    assert.ok(match, "Unexpected registered Contact form");
    let control;
    const signals = [];
    const result = invite({
      onSignal: (signal) => signals.push(signal),
      did: match[1],
      port: Number(match[2]),
      gateway: match[1].slice(3),
      caller,
      source,
      maxRtpPort: 20080,
      frequency: 660,
      timeoutMs: 30000,
      extraHeaders: [
        ...(identity ? [`X-Lab-Call: ${identity}`] : []),
        ...(metadata ? ["X-Lab-DID: +12125550124", "X-Lab-Queue: Pilot Queue"] : [])
      ],
      control: (value) => (control = value),
      ...options
    });
    result.catch(() => {});
    await until(() => control, "SIP test peer started");
    return { result, control, signals };
  }
  async function pending(page) {
    const id = await until(
      async () => (await liveDesk(page)).coordination?.offer?.callId,
      "Pending offer projection"
    );
    await expect(accept(page)).toBeEnabled({ timeout: 5000 });
    return id;
  }
  async function terminal(id, outcome) {
    const row = await until(
      async () => {
        const state = await one(
          `select c.id,c.state,c.outcome,c.inbound_end_reason,c.terminal_event_name,c.agent_id,
          (select count(*)::int from call_legs where call_id=c.id and ended_at is null) as live_legs,
          (select count(*)::int from call_operations where call_id=c.id and resolved_at is null) as pending_operations,
          (select count(*)::int from agent_call_slots where call_id=c.id) as occupied_slots,
          (select count(*)::int from call_capacity_reservations where call_id=c.id and state<>'released') as permits
         from calls c where id=$1 and c.ended_at is not null`,
          [id]
        );
        return (
          state &&
          !state.live_legs &&
          !state.pending_operations &&
          !state.occupied_slots &&
          !state.permits &&
          state
        );
      },
      `Terminal state and cleanup for ${id}`,
      15000
    );
    assert.equal(row.outcome, outcome, JSON.stringify(row));
    assert.equal(await command(`uuid_exists ${id}`), "false");
    assert.ok((await pool.query("select freeswitch_uuid from call_legs where call_id=$1", [id])).rows.length);
    for (const leg of (await pool.query("select freeswitch_uuid from call_legs where call_id=$1", [id])).rows)
      assert.equal(await command(`uuid_exists ${leg.freeswitch_uuid}`), "false");
    return row;
  }

  async function ringPair(identity) {
    return Promise.all(
      [
        ["101", alice],
        ["102", bobPage]
      ].map(async ([extension, page]) => {
        const peer = await call(extension, { identity });
        const id = await pending(page);
        await until(
          () => peer.signals.some((s) => s.status === 180 && s.cseq === "1 INVITE"),
          "180 on admitted leg"
        );
        assert.ok(!peer.signals.some((s) => s.status === 200));
        await page.waitForFunction(
          () => window.pilotRing && !window.pilotRing.paused && window.pilotRing.currentTime > 0
        );
        await page.evaluate(() => {
          window.pilotRemoved = null;
          const card = window.document.querySelector('[aria-label="Incoming offer"]');
          const observer = new window.MutationObserver(() => {
            if (!card.isConnected) {
              window.pilotRemoved = Date.now();
              observer.disconnect();
            }
          });
          observer.observe(window.document.body, { childList: true, subtree: true });
        });
        return { ...peer, id, page };
      })
    );
  }

  async function withdrawal(leg, since, outcome, limit = 2500) {
    const { page, signals, id } = leg;
    await page.waitForFunction(
      () => window.pilotRemoved && window.pilotStop && window.pilotRing.paused,
      undefined,
      { timeout: limit }
    );
    const timing = await page.evaluate(
      (at) => ({ cardMs: window.pilotRemoved - at, ringtoneMs: window.pilotStop - at }),
      Number(since)
    );
    assert.ok(
      Object.values(timing).every((ms) => ms >= 0 && ms < limit),
      JSON.stringify(timing)
    );
    await expect(accept(page)).toHaveCount(0);
    const sip = await leg.result;
    const invite = signals[0];
    assert.match(invite.branch, /^z9hG4bK/);
    for (const signal of signals) {
      assert.equal(signal.callId, sip.callId);
      assert.equal(signal.branch, invite.branch);
      assert.match(signal.cseq, /^1 (INVITE|CANCEL)$/);
    }
    const canceled = signals.some((s) => s.cseq === "1 CANCEL" && !s.status);
    if (canceled) {
      assert.ok(signals.some((s) => s.cseq === "1 CANCEL" && s.status === 200));
      assert.equal(sip.final, 487);
    } else assert.ok(sip.final >= 400);
    const state = await terminal(id, outcome);
    const event = await until(
      () =>
        one(
          `select raw_json->>'cause' as cause,raw_json->>'disposition' as disposition from call_events
      where call_id=$1 and customer_leg_uuid=$1::text and freeswitch_event_name='CHANNEL_HANGUP_COMPLETE'`,
          [id]
        ),
      "Sofia terminal disposition"
    );
    assert.equal(event.disposition, canceled ? "recv_cancel" : "send_refuse");
    return { ...timing, signals, terminal: state, event };
  }

  const earlyPair = await ringPair();
  for (const leg of earlyPair) leg.control.cancel();
  await pass("Early caller hangup cancels both independent SIP transactions", {
    legs: await Promise.all(
      earlyPair.map((leg) => withdrawal(leg, leg.signals.find((s) => s.cseq === "1 CANCEL").at, "canceled"))
    )
  });

  for (const mode of ["cancel", "pickup", "verified", "no-signal"]) {
    const expires = mode === "no-signal";
    const missed = (await liveDesk(alice)).metrics.inboundToday.expiredOffers;
    const identity = mode === "verified" ? randomUUID() : undefined;
    const [loser, winner] = await ringPair(identity);
    loser.control.retransmit();
    for (const leg of [loser, winner]) assert.ok(!leg.signals.some((s) => s.status === 200));
    await accept(winner.page).click();
    const bridge = await until(
      async () =>
        (await one("select agent_connected_at from calls where id=$1", [winner.id])).agent_connected_at,
      "Second agent bridge",
      12000
    );
    assert.ok(winner.signals.some((s) => s.status === 200 && s.cseq === "1 INVITE"));
    if (mode === "cancel") loser.control.cancel();
    if (mode === "pickup") loser.control.cancel('SIP;cause=200;text="Call completed elsewhere"');
    if (expires) {
      await delay(1000);
      await expect(accept(loser.page)).toBeEnabled();
      assert.equal(await loser.page.evaluate(() => window.pilotRing.paused), false);
    }
    const stopped = await withdrawal(
      loser,
      bridge,
      expires ? "not_answered" : mode === "cancel" ? "canceled" : "answered_elsewhere",
      expires ? 17000 : 2500
    );
    assert.equal((await liveDesk(alice)).metrics.inboundToday.expiredOffers, missed + Number(expires));
    if (expires) {
      assert.equal(stopped.terminal.inbound_end_reason, "offer_expired");
    }
    if (mode === "cancel" || mode === "pickup") {
      const sent = loser.signals.find((s) => s.cseq === "1 CANCEL").at;
      stopped.cardFromCancelMs = stopped.cardMs + Number(bridge) - sent;
      stopped.ringtoneFromCancelMs = stopped.ringtoneMs + Number(bridge) - sent;
    }
    if (mode === "verified") {
      await noOffer(alice, async () => {
        const repeat = await call("101", { identity });
        assert.ok((await repeat.result).final >= 400);
      });
      // A different call from the same caller remains eligible during the bridge.
      await cancelVisible("101", alice);
      winner.control.cancel();
      await until(
        () => winner.signals.some((s) => s.cseq === "1 CANCEL" && s.status),
        "Late CANCEL response"
      );
      assert.equal((await one("select state from calls where id=$1", [winner.id])).state, "agent_connected");
    }
    winner.control.hangup();
    assert.equal((await winner.result).final, 200);
    await pass(`Ring All: ${mode}`, {
      bridge,
      stopped,
      signals: winner.signals,
      answeringAgent: await terminal(winner.id, "answered")
    });
  }

  for (const [extension, page, other, endedBy] of [
    ["101", alice, bobPage, "caller"],
    ["102", bobPage, alice, "agent"]
  ]) {
    const peer = await call(extension, { metadata: endedBy === "agent" });
    const id = await pending(page);
    await expect(page.getByLabel("Incoming offer")).toContainText("+12125550123");
    await expect(accept(other)).toHaveCount(0);
    peer.control.retransmit();
    assert.equal(
      await one("select count(*)::int as n from call_offers where call_id=$1", [id]).then((r) => r.n),
      1
    );
    assert.ok(!peer.control.messages().some((m) => m.first.startsWith("SIP/2.0 200")));
    await accept(page).click();
    await until(
      async () => (await one("select state from calls where id=$1", [id])).state === "agent_connected",
      `Confirmed bridge of ${id}`,
      12000
    ).catch(async (error) => {
      report.lastFailure = {
        callId: id,
        call: await one(
          "select state,outcome,inbound_end_reason,answered_at,ended_at from calls where id=$1",
          [id]
        ),
        operations: (
          await pool.query(
            "select command_kind,state,resolution_evidence,target_uuid from call_operations where call_id=$1",
            [id]
          )
        ).rows,
        events: (
          await pool.query(
            "select event_type,state,raw_json->>'body' as job_result,raw_json->>'cause' as cause from call_events where call_id=$1 order by created_at",
            [id]
          )
        ).rows.filter(
          (row) =>
            row.job_result === null || /^[+-](?:OK|ERR)[-a-z A-Z0-9 ]{0,120}$/.test(row.job_result.trim())
        ),
        apiCodes: api.labLogs.map((entry) => entry.code).filter(Boolean),
        browserSip: page.pilotSip,
        signals: peer.signals
      };
      throw error;
    });
    const browserMedia = await browserAudio(page, 660);
    const peerMedia = assertTone(
      peer.control
        .packets()
        .filter((p) => p.type === 0)
        .flatMap((p) => p.payload.map(decodeUlaw)),
      880
    );
    if (endedBy === "agent") await hangup(page).click();
    else peer.control.hangup();
    const sip = await peer.result;
    assert.equal(sip.final, 200);
    assert.equal(sip.bye, true);
    const state = await terminal(id, "answered");
    const detail = await admin.evaluate((id) => fetch(`/api/admin/calls/${id}`).then((r) => r.json()), id);
    assert.equal(detail.call.context?.source, "maxotel");
    assert.equal(detail.call.context?.did, endedBy === "agent" ? "+12125550124" : null);
    assert.equal(detail.call.context?.queueName, endedBy === "agent" ? "Pilot Queue" : null);
    await admin.reload();
    await expect(
      admin
        .locator(".history-entry")
        .filter({ hasText: endedBy === "agent" ? "Bob" : "Alice" })
        .filter({ hasText: "+12125550123" })
        .first()
    ).toContainText("Completed");
    await pass(`Extension ${extension}: manual Accept, decoded bidirectional audio and ${endedBy} hangup`, {
      callId: id,
      sipCallId: sip.callId,
      signals: peer.signals,
      browserMedia,
      peerMedia,
      terminal: state
    });
  }

  await noOffer(alice, async () => {
    const peer = await call("103", managed ? { contactOverride: "sip:gw+maxotel-103@127.0.0.1:5090" } : {});
    assert.ok((await peer.result).final >= 400);
  });
  await noOffer(alice, async () => {
    const peer = await call("101", { source: "127.0.0.5" });
    assert.ok((await peer.result).final >= 400);
  });
  const cancelled = await call("101");
  const canceledId = await pending(alice);
  cancelled.control.cancel();
  assert.equal((await cancelled.result).final, 487);
  await expect(accept(alice)).toHaveCount(0);
  await pass("Unmapped or untrusted offers stay hidden; PBX CANCEL clears the card", {
    terminal: await terminal(canceledId, "canceled")
  });

  const providerIdentity = randomUUID();
  const first = await call("101", { identity: providerIdentity });
  const ignoredId = await pending(alice);
  await alice.getByRole("button", { name: "Ignore", exact: true }).click();
  assert.ok((await first.result).final >= 400);
  const ignored = await terminal(ignoredId, "ignored");
  await noOffer(alice, async () => {
    const repeat = await call("101", { identity: providerIdentity });
    assert.ok((await repeat.result).final >= 400);
  });
  const nextExtension = await call("102", { identity: providerIdentity });
  const nextId = await pending(bobPage);
  await accept(bobPage).click();
  await until(
    async () => (await one("select agent_connected_at from calls where id=$1", [nextId])).agent_connected_at,
    "Next extension after Ignore",
    12000
  );
  nextExtension.control.hangup();
  assert.equal((await nextExtension.result).final, 200);
  const nextAgent = await terminal(nextId, "answered");
  const fresh = await call("101");
  const freshId = await pending(alice);
  fresh.control.cancel();
  await fresh.result;
  await pass("Ignore suppresses the confirmed repeat and permits a new call with the same caller ID", {
    ignored,
    nextAgent,
    fresh: await terminal(freshId, "canceled")
  });

  async function decline(extension) {
    const peer = await call(extension);
    const sip = await peer.result;
    assert.ok(sip.final >= 400);
    assert.ok(!peer.signals.some((s) => s.status === 180 || s.status === 200));
    return { callId: sip.callId, final: sip.final, signals: peer.signals };
  }
  async function cancelVisible(extension, page) {
    // Slot release and a fresh browser binding are separate prerequisites.
    await expect
      .poll(async () => (await liveDesk(page)).coordination?.actions.manualStart.allowed)
      .toBe(true);
    await expect
      .poll(async () => (await registered()).extensions.find((item) => item.extension === extension)?.state)
      .toBe("registered");
    const peer = await call(extension);
    const id = await pending(page).catch(async (error) => {
      const { slot, actions } = (await liveDesk(page)).coordination;
      report.failedDelivery = { signals: peer.signals, slot: slot.state, ready: actions.manualStart.allowed };
      throw error;
    });
    peer.control.cancel();
    assert.equal((await peer.result).final, 487);
    await expect(accept(page)).toHaveCount(0);
    return terminal(id, "canceled");
  }
  const pausing = await call("101");
  const pausingId = await pending(alice);
  await alice.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(accept(alice)).toHaveCount(0);
  assert.ok((await pausing.result).final >= 400);
  const paused = await terminal(pausingId, "canceled");
  await noOffer(alice, () => decline("101"));
  await alice.getByRole("button", { name: "Resume calling" }).click();
  await pass("Pause withdraws the offer and Resume permits new delivery", {
    paused,
    resumed: await cancelVisible("101", alice)
  });

  const early = await call("101");
  early.control.cancel();
  const earlySip = await early.result;
  assert.ok(!early.signals.some((s) => s.cseq === "1 INVITE" && (s.status === 180 || s.status === 200)));
  assert.equal(earlySip.final, 487);
  await expect(accept(alice)).toHaveCount(0);
  await pass("SIP CANCEL before admission", {
    sipCallId: earlySip.callId,
    signals: early.signals
  });

  let releaseAuthorization;
  let authorizationStarted;
  const authorization = new Promise((resolve) => (authorizationStarted = resolve));
  const barrier = new Promise((resolve) => (releaseAuthorization = resolve));
  await alice.route("**/agent/service-invites/authorize", async (route) => {
    authorizationStarted();
    await barrier;
    await route.continue().catch(() => {});
  });
  const [connecting, fallbackLeg] = await ringPair(randomUUID());
  const connectingId = connecting.id;
  try {
    await accept(alice).click();
    await Promise.race([
      authorization,
      delay(7000).then(() => {
        throw new Error("Missing browser service INVITE");
      })
    ]);
    const rejected = bobPage.waitForResponse(
      (r) => r.url().endsWith("/accept") && r.request().method() === "POST"
    );
    await accept(bobPage).click();
    const conflict = await rejected;
    assert.equal(conflict.status(), 409);
    assert.equal((await conflict.json()).code, "call_outcome_uncertain");
    await expect(accept(bobPage)).toBeEnabled();
    assert.ok(!connecting.signals.some((s) => s.status === 200));
    connecting.control.cancel();
    assert.equal((await connecting.result).final, 487);
  } finally {
    releaseAuthorization();
    await alice.unroute("**/agent/service-invites/authorize");
  }
  const failedConnection = await terminal(connectingId, "canceled");
  await accept(bobPage).click();
  await until(
    async () =>
      (await one("select agent_connected_at from calls where id=$1", [fallbackLeg.id])).agent_connected_at,
    "Fallback after CANCEL during authorization",
    12000
  );
  fallbackLeg.control.hangup();
  assert.equal((await fallbackLeg.result).final, 200);
  await pass("Concurrent Accept waits for CANCEL during service INVITE authorization and can retry", {
    terminal: failedConnection,
    fallback: await terminal(fallbackLeg.id, "answered")
  });

  const answerRace = await call("101");
  const answerRaceId = await pending(alice);
  const sipCursor = alice.pilotSip.length;
  await accept(alice).click();
  await until(
    () =>
      alice.pilotSip
        .slice(sipCursor)
        .some(
          (entry) =>
            entry.direction === "sent" && entry.kind.startsWith("SIP/2.0 200") && entry.cseq === "INVITE"
        ),
    "Browser 200 at the answer boundary",
    8000
  );
  answerRace.control.cancel();
  const finalInvite = await until(
    () =>
      answerRace.control
        .messages()
        .find((message) => message.headers.cseq === "1 INVITE" && /^SIP\/2.0 [2-6]\d{2}/.test(message.first)),
    "Final PBX INVITE response",
    8000
  );
  const connected = finalInvite.first.startsWith("SIP/2.0 200");
  if (connected) {
    await until(
      async () =>
        (await one("select agent_connected_at from calls where id=$1", [answerRaceId])).agent_connected_at,
      "Confirmed bridge when answer wins",
      8000
    );
    answerRace.control.hangup();
  }
  const raced = await answerRace.result;
  assert.equal(raced.final, connected ? 200 : 487);
  await pass("PBX CANCEL at the browser answer boundary releases the exact call", {
    sipCallId: raced.callId,
    final: raced.final,
    terminal: await terminal(answerRaceId, connected ? "answered" : "canceled")
  });

  async function startOutbound(page) {
    const dial = page.getByRole("textbox", { name: "Manual call" });
    await dial.fill("+12125550155");
    await page
      .locator("form")
      .filter({ has: dial })
      .getByRole("button", { name: "Call", exact: true })
      .click();
    return until(
      async () => {
        const desk = await liveDesk(page);
        return desk.activeCall?.state === "bridged" && desk.activeCall.id;
      },
      "Ordinary outbound bridge",
      12000
    );
  }
  const activeA = await startOutbound(alice);
  await alice.getByRole("button", { name: "Pause", exact: true }).click();
  assert.equal((await liveDesk(alice)).activeCall?.id, activeA);
  await alice.getByRole("button", { name: "Resume calling" }).click();
  let busySip;
  await noOffer(alice, async () => {
    busySip = await decline("101");
  });
  const fallbackPeer = await call("102");
  const fallbackId = await pending(bobPage);
  await accept(bobPage).click();
  await until(
    async () =>
      (await one("select agent_connected_at from calls where id=$1", [fallbackId])).agent_connected_at,
    "Second extension answers while the first agent remains busy",
    12000
  );
  assert.equal((await liveDesk(alice)).activeCall?.id, activeA);
  fallbackPeer.control.hangup();
  assert.equal((await fallbackPeer.result).final, 200);
  const fallback = await terminal(fallbackId, "answered");
  const activeB = await startOutbound(bobPage);
  await noOffer(alice, () => decline("101"));
  await noOffer(bobPage, () => decline("102"));
  assert.equal((await liveDesk(bobPage)).activeCall?.id, activeB);
  await hangup(alice).click();
  await hangup(bobPage).click();
  await pass("Existing outbound trunk stays connected while the peer skips busy extensions", {
    busySip,
    localFallback: fallback,
    outbound: [await terminal(activeA, "answered"), await terminal(activeB, "answered")],
    next: await cancelVisible("101", alice)
  });

  if (managed) {
    await admin.getByRole("button", { name: "Inbound routing" }).click();
    await extensionsPanel.getByRole("searchbox").clear();
    // Drop a gateway with ESL, then prove that observing the loss restores only that gateway.
    const originalA = registrar.registrations.get("101");
    const originalB = registrar.registrations.get("102");
    const registrationsA = registrar.authenticated.get("101");
    assert.match(
      await command(`sofia profile external killgw ${originalA.match(/^sip:gw\+([^@]+)/)[1]}`),
      /\+OK/
    );
    await isRegistered("101");
    await until(
      () =>
        registrar.authenticated.get("101") > registrationsA &&
        registrar.registrations.get("101") === originalA,
      "Restored A Contact",
      25000
    );
    assert.equal(registrar.registrations.get("102"), originalB);

    const oldB = await call("102");
    const oldBId = await pending(bobPage);
    await accept(bobPage).click();
    await until(
      async () =>
        (await one("select agent_connected_at from calls where id=$1", [oldBId])).agent_connected_at,
      "B is connected before registration change",
      12000
    );
    await extensionRow("102").getByRole("button", { name: "Re-register", exact: true }).click();
    await expect(extensionRow("102")).toContainText("Waiting for call");
    assert.equal(registrar.registrations.get("102"), originalB);
    await browserAudio(bobPage, 660);
    oldB.control.hangup();
    assert.equal((await oldB.result).final, 200);
    await terminal(oldBId, "answered");
    await until(
      () => registrar.registrations.has("102") && registrar.registrations.get("102") !== originalB,
      "B registered a different Contact",
      25000
    );
    await isRegistered("102");
    await pass("Re-register waits for B's connected call and replaces only B's Contact");

    const wrong = randomUUID();
    let form = await editExtension("102");
    const rejected = registrar.rejected.get("102") ?? 0;
    await form.getByLabel("New SIP password").fill(wrong);
    await form.getByRole("button", { name: "Save extension" }).click();
    await until(
      () => (registrar.rejected.get("102") ?? 0) > rejected,
      "Registrar rejects the incorrect Digest",
      25000
    );
    await expect(extensionRow("102")).toContainText("Registration failed.", { timeout: 25000 });
    assert.equal(
      (await registered()).extensions.find((row) => row.extension === "102").state,
      "unregistered"
    );
    const replacementPassword = randomUUID() + '&<>"$';
    const replacementUsername = "pilot-extension-b-rotated";
    accounts.push(["102", replacementUsername, replacementPassword]);
    form = await editExtension("102");
    await form.getByLabel("SIP username").fill(replacementUsername);
    await form.getByLabel("New SIP password").fill(replacementPassword);
    await form.getByRole("button", { name: "Save extension" }).click();
    await isRegistered("102");
    const raw = JSON.stringify(await registered());
    assert.ok(!raw.includes(wrong) && !raw.includes(replacementPassword) && !raw.includes("sipPassword"));
    const encrypted = await one(
      "select sip_password_encrypted from maxotel_extensions where extension='102'"
    );
    assert.ok(
      encrypted.sip_password_encrypted.startsWith("v2.") &&
        !encrypted.sip_password_encrypted.includes(replacementPassword)
    );
    await pass("Changed SIP username and password authenticated after the registrar refused invalid Digest");

    const pendingB = await call("102");
    const pendingBId = await pending(bobPage);
    const lastB = registrar.registrations.get("102");
    await confirmAction("102", "Disable");
    await expect(accept(bobPage)).toHaveCount(0);
    assert.ok((await pendingB.result).final >= 400);
    await terminal(pendingBId, "canceled");
    await expect(extensionRow("102")).toContainText("Applied");
    await until(() => !registrar.registrations.has("102"), "B unregistered after Disable");
    await noOffer(bobPage, async () =>
      assert.ok((await (await call("102", { contactOverride: lastB })).result).final >= 400)
    );
    await extensionRow("102").getByRole("button", { name: "Enable", exact: true }).click();
    await isRegistered("102");
    await noOffer(bobPage, async () => {
      const stale = await call("102", { contactOverride: lastB });
      assert.ok((await stale.result).final >= 400 && stale.signals.every((signal) => signal.status !== 180));
    });
    await cancelVisible("102", bobPage);

    const carol = await login(browser, "carol", campaignId);
    await expect
      .poll(async () => (await liveDesk(carol)).coordination?.actions.manualStart.allowed)
      .toBe(true);
    const sameContact = registrar.registrations.get("102");
    const sameDeregistered = registrar.deregistered.get("102");
    form = await editExtension("102");
    await form.getByLabel("Assigned agent").selectOption({ label: "Carol (carol@maxotel.local)" });
    admin.once("dialog", (dialog) => dialog.accept());
    await form.getByRole("button", { name: "Save extension" }).click();
    await expect(extensionRow("102")).toContainText("Carol");
    await isRegistered("102");
    await noOffer(bobPage, () => cancelVisible("102", carol));
    assert.equal(registrar.registrations.get("102"), sameContact);
    assert.equal(registrar.deregistered.get("102"), sameDeregistered);

    admin.once("dialog", async (dialog) => {
      assert.ok(dialog.message().includes("102") && dialog.message().includes("Carol"));
      await dialog.dismiss();
    });
    await extensionRow("102").getByRole("button", { name: "Delete", exact: true }).click();
    await expect(extensionRow("102")).toContainText("Carol");
    await confirmAction("102", "Delete");
    await expect(extensionRow("102")).toHaveCount(0, { timeout: 20000 });
    await until(() => !registrar.registrations.has("102"), "B unregistered after Delete");
    assert.equal(
      (await one("select maxotel_extension from calls where id=$1", [oldBId])).maxotel_extension,
      "102"
    );
    await pass(
      "Disable cancels pending offers, enable recovers, reassignment retains Contact and delete retains history"
    );
  } else {
    const before = registrar.registrations.get("101");
    assert.match(await command("sofia profile external killgw maxotel-101"), /\+OK/);
    await expect.poll(registered).toMatchObject({
      extensions: [
        { extension: "101", state: "unregistered" },
        { extension: "102", state: "registered" }
      ]
    });
    await noOffer(alice, async () => {
      const refused = await call("101", { contactOverride: before });
      assert.ok((await refused.result).final >= 400);
    });
    const availableDuringLoss = await cancelVisible("102", bobPage);
    await bobPage.getByRole("button", { name: "Log out" }).click();
    await expect(bobPage.getByLabel("Email")).toBeVisible();
    await bobPage.context().close();
    await decline("102");
    const onLoss = await startOutbound(alice);
    await hangup(alice).click();
    await terminal(onLoss, "answered");
    assert.match(await command("sofia profile external rescan"), /\+OK/);
    await expect.poll(registered, { timeout: 30000 }).toMatchObject({
      extensions: [
        { extension: "101", state: "registered" },
        { extension: "102", state: "registered" }
      ]
    });
    await pass("Closed Desk and isolated registration loss, outbound continuity and restored delivery", {
      outbound: onLoss,
      otherExtension: availableDuringLoss,
      restored: await cancelVisible("101", alice)
    });
  }

  async function restartApi(enabled) {
    const done = once(api, "exit");
    api.kill("SIGKILL");
    await done;
    await startApi(enabled);
  }
  const restarting = await call("101");
  const restartingId = await pending(alice);
  await accept(alice).click();
  await until(
    async () =>
      (await one("select agent_connected_at from calls where id=$1", [restartingId])).agent_connected_at,
    "Active MaxoTel call before API restart",
    12000
  );
  await restartApi(true);
  const postRestartCursor = restarting.control.packets().length;
  const afterRestart = await browserAudio(alice, 660);
  const afterRestartPeer = assertTone(
    restarting.control
      .packets()
      .slice(postRestartCursor)
      .filter((p) => p.type === 0)
      .flatMap((p) => p.payload.map(decodeUlaw)),
    880
  );
  restarting.control.hangup();
  assert.equal((await restarting.result).final, 200);
  await pass("Active media and exact cleanup survive an API restart", {
    browserMedia: afterRestart,
    peerMedia: afterRestartPeer,
    terminal: await terminal(restartingId, "answered")
  });

  if (managed) {
    const original = registrar.registrations.get("101");
    const oldCore = await command("global_getvar core_uuid");
    // Discard the volatile generated file so recovery must come from PostgreSQL.
    api.kill("SIGSTOP");
    await rm(join(gatewayDir, "gateways.xml"), { force: true });
    registrar.registrations.delete("101");
    await writeFile(join(directory, "restart-switch"), "");
    await until(
      () =>
        access(join(directory, "switch-restarted")).then(
          () => true,
          () => false
        ),
      "FreeSWITCH container restart",
      25000
    );
    const newCore = await until(
      async () => {
        const value = await command("global_getvar core_uuid").catch(() => "");
        return /^[a-f0-9-]{36}$/.test(value) && value !== oldCore && value;
      },
      "A new FreeSWITCH core is accepting ESL",
      25000
    );
    assert.notEqual(newCore, oldCore);
    await restartApi(true);
    await isRegistered("101");
    await until(
      () => registrar.registrations.get("101") === original,
      "PostgreSQL restored A after both components restarted",
      25000
    );
    assert.ok(!registrar.registrations.has("102"));
    // Verify persisted provisioning first, then reopen the Desk against the new WSS core.
    await alice.reload();
    await expect
      .poll(async () => (await liveDesk(alice)).coordination?.actions.manualStart.allowed, {
        timeout: 25000
      })
      .toBe(true);
    await cancelVisible("101", alice);
    await pass("API and FreeSWITCH restart recover A from PostgreSQL with the same Contact");
  }
  await restartApi(false);
  await expect.poll(registered).toMatchObject({ enabled: false, extensions: [] });
  const historyAfterDisable = await admin.evaluate(() => fetch("/api/admin/calls").then((r) => r.json()));
  assert.ok(historyAfterDisable.items?.some((item) => item.context?.source === "maxotel"));
  const cleanup = await one(`select
    (select count(*)::int from calls where ended_at is null) as open_calls,
    (select count(*)::int from call_offers where state='pending') as pending_offers,
    (select count(*)::int from call_legs where ended_at is null) as live_legs,
    (select count(*)::int from call_operations where resolved_at is null) as pending_operations,
    (select count(*)::int from agent_call_slots where state<>'free') as occupied_slots,
    (select count(*)::int from call_capacity_reservations where state<>'released') as permits`);
  cleanup.channels = JSON.parse(await command("show channels as json")).row_count;
  assert.ok(
    Object.values(cleanup).every((count) => count === 0),
    JSON.stringify(cleanup)
  );
  const regularLog = await readFile(join(directory, "log", "freeswitch.log"), "utf8");
  assert.ok(!/(?:^|\n)\s*(?:Proxy-)?Authorization:\s*Digest|(?:^|\n)\s*REGISTER sip:/im.test(regularLog));
  assert.ok(accounts.every(([, , secret]) => !regularLog.includes(secret)));
  await pass("Disabled restart retains Call History with no outstanding work or channels", { cleanup });
} finally {
  await browser?.close();
  web?.closeAllConnections();
  web?.close();
  outbound?.close();
  registrar?.close();
  for (const child of children.reverse()) {
    if (child.exitCode !== null) continue;
    const done = once(child, "exit");
    child.kill("SIGTERM");
    await Promise.race([done, delay(3000).then(() => child.kill("SIGKILL"))]);
  }
  await limited?.close();
  await fixture?.cleanup();
  await save();
}
