import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import pg from "pg";
import { databaseConfig, testDatabaseUrl } from "../../../tests/fixtures/inbound/database.mjs";
import { registerAdminAudit } from "./admin-audit.js";
import { decryptSecret } from "./auth/crypto.js";
import { signAuthToken } from "./auth/tokens.js";
import { loadConfig } from "./config.js";
import { registerMaxotelRoutes } from "./dashboard/maxotel.js";
import { runMigrations } from "./db.js";
import { gatewayName, maxotelAssignedAgent } from "./maxotel-extensions.js";
import { assertMaxotelImportReady, importLegacyMaxotel } from "./maxotel-legacy-import.js";
import {
  parseMaxotelInventory,
  renderMaxotelGateway,
  startMaxotelProvisioning
} from "./maxotel-provisioning.js";

const path = "/admin/maxotel/extensions";
const options = { skip: !process.env.TEST_DATABASE_URL, timeout: 25000 };
const revision = (expectedRevision: number) => ({ idempotencyKey: randomUUID(), expectedRevision });

async function fixture(t: TestContext) {
  const schema = `maxotel_${randomUUID().replaceAll("-", "")}`;
  const db = new pg.Pool(databaseConfig(testDatabaseUrl()));
  await db.query(`create schema ${schema}`);
  const pool = new pg.Pool(databaseConfig(testDatabaseUrl(), schema));
  const app = Fastify();
  const directory = await mkdtemp("/tmp/outbound-maxotel-db.");
  t.after(async () => {
    await app.close();
    await pool.end();
    await db.query(`drop schema ${schema} cascade`);
    await db.end();
    await rm(directory, { recursive: true, force: true });
  });
  await runMigrations(pool);
  const people = (
    await pool.query(`insert into users(email,name,role,password_hash) values
      ('admin@fixture.test','Admin','admin','fixture'),
      ('other-admin@fixture.test','Other Admin','admin','fixture'),
      ('agent@fixture.test','Agent','agent','fixture'),
      ('other-agent@fixture.test','Other Agent','agent','fixture')
      returning id,email,role,auth_version`)
  ).rows;
  const [operator, otherOperator, user, otherUser] = people;
  const agent = async (id: string, username: string) =>
    (
      await pool.query<{ id: string }>(
        "insert into agents(user_id,sip_username,sip_password_hash,sip_password_encrypted,display_name) values ($1,$2,'test','fixture',$2) returning id",
        [id, username]
      )
    ).rows[0]!.id;
  const agentId = await agent(user.id, "agent");
  const otherAgentId = await agent(otherUser.id, "other_agent");
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: testDatabaseUrl(),
    JWT_SECRET: randomUUID(),
    SIP_SECRET_ENCRYPTION_KEY: randomUUID(),
    CALL_COORDINATION_ENABLED: "true",
    MAXOTEL_ENABLED: "true",
    MAXOTEL_PROVISIONING: "managed",
    MAXOTEL_TRUSTED_CIDRS: "127.0.0.2/32",
    MAXOTEL_SIP_PROXY: "127.0.0.2:5071",
    MAXOTEL_GATEWAY_DIR: directory,
    FREESWITCH_ESL_HOST: "127.0.0.1",
    FREESWITCH_ESL_PORT: "1"
  });
  await app.register(cookie);
  registerAdminAudit(app, config, pool);
  registerMaxotelRoutes(app, config, pool, () => {});
  const bearer = (account: typeof operator) =>
    signAuthToken(config, {
      sub: account.id,
      email: account.email,
      role: account.role,
      ver: account.auth_version
    });
  const request = (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    suffix = "",
    payload?: object,
    account = operator
  ) =>
    app.inject({
      method,
      url: path + suffix,
      payload,
      headers: account ? { authorization: `Bearer ${bearer(account)}` } : {}
    });
  const input = {
    extension: "802",
    idempotencyKey: randomUUID(),
    agentId,
    enabled: true,
    sipUsername: "sip-user-802",
    sipPassword: randomUUID()
  };
  return {
    pool,
    config,
    directory,
    request,
    input,
    user,
    otherUser,
    operator,
    otherOperator,
    agentId,
    otherAgentId
  };
}

test(
  "Managed MaxoTel validates authorization, parses safe fields and handles duplicate or replayed changes",
  options,
  async (t) => {
    const f = await fixture(t);
    for (const [method, suffix] of [
      ["GET", ""],
      ["POST", ""],
      ["PATCH", `/${randomUUID()}`],
      ["POST", `/${randomUUID()}/check`],
      ["POST", `/${randomUUID()}/reregister`],
      ["DELETE", `/${randomUUID()}`]
    ] as const) {
      assert.equal((await f.request(method, suffix, undefined, f.user)).statusCode, 403);
      assert.equal((await f.request(method, suffix, undefined, null)).statusCode, 401);
    }
    for (const invalid of [
      { extension: "../802" },
      { sipUsername: "bad\nkillgw _all_" },
      { sipPassword: "bad\nvalue" }
    ]) {
      const response = await f.request("POST", "", { ...f.input, ...invalid });
      assert.equal(response.statusCode, 400);
      assert.equal(response.json().code, "invalid_configuration");
    }
    const created = await f.request("POST", "", f.input);
    assert.equal(created.statusCode, 201, created.body);
    const { id } = created.json();
    assert.deepEqual((await f.request("POST", "", f.input)).json(), created.json());
    assert.equal(
      (await f.request("POST", "", { ...f.input, sipPassword: randomUUID() })).json().code,
      "idempotency_conflict"
    );
    assert.equal(
      (
        await f.request("POST", "", {
          ...f.input,
          idempotencyKey: randomUUID(),
          extension: "804",
          sipUsername: "sip-user-804"
        })
      ).json().code,
      "duplicate_agent"
    );
    assert.equal(
      (
        await f.request("POST", "", {
          ...f.input,
          idempotencyKey: randomUUID(),
          agentId: f.otherAgentId,
          sipUsername: "sip-user-804"
        })
      ).json().code,
      "duplicate_extension"
    );
    assert.equal(
      (
        await f.request("POST", "", {
          ...f.input,
          idempotencyKey: randomUUID(),
          agentId: f.otherAgentId,
          extension: "804"
        })
      ).json().code,
      "duplicate_sip_username"
    );
    const responses = await Promise.all([
      f.request("PATCH", `/${id}`, { ...revision(1), agentId: f.otherAgentId }),
      f.request("PATCH", `/${id}`, { ...revision(1), enabled: false }, f.otherOperator)
    ]);
    assert.deepEqual(responses.map((response) => response.statusCode).sort(), [202, 409]);
    assert.equal(responses.find((response) => response.statusCode === 409)?.json().code, "revision_conflict");
    const get = await f.request("GET");
    const row = get.json().extensions[0];
    assert.equal(row.state, "unknown");
    assert.equal(row.applyState, "pending");
    assert.ok(!get.body.includes(f.input.sipPassword) && !get.body.includes("sipPassword"));
    const secret = (
      await f.pool.query("select sip_password_encrypted from maxotel_extensions where id=$1", [id])
    ).rows[0];
    assert.ok(
      secret.sip_password_encrypted.startsWith("v2.") &&
        !secret.sip_password_encrypted.includes(f.input.sipPassword)
    );
    assert.equal(decryptSecret(f.config, secret.sip_password_encrypted) === f.input.sipPassword, true);
    const audit = await f.pool.query("select * from maxotel_extension_audit where extension_id=$1", [id]);
    assert.equal(audit.rowCount, 2);
    assert.ok(!JSON.stringify(audit.rows).includes(f.input.sipPassword));
    assert.ok(
      !JSON.stringify((await f.pool.query("select * from admin_audit_events")).rows).includes(
        f.input.sipPassword
      )
    );
  }
);

test(
  "Managed MaxoTel fences stale assignments, preserves credentials on blank edit and disables on account changes",
  options,
  async (t) => {
    const f = await fixture(t);
    const { id } = (await f.request("POST", "", f.input)).json();
    const row = async () =>
      (await f.pool.query("select * from maxotel_extensions where id=$1", [id])).rows[0];
    const before = await row();
    const originalGateway = gatewayName(before);
    const assigned = await maxotelAssignedAgent(f.pool, f.input.extension, originalGateway, Date.now() + 1);
    assert.equal(assigned, f.agentId);
    const moved = await f.request("PATCH", `/${id}`, {
      ...revision(1),
      sipPassword: "",
      agentId: f.otherAgentId
    });
    assert.equal(moved.statusCode, 202, moved.body);
    const reassign = await row();
    assert.equal(reassign.sip_password_encrypted === before.sip_password_encrypted, true);
    assert.equal(gatewayName(reassign), originalGateway);
    assert.equal(
      await maxotelAssignedAgent(
        f.pool,
        f.input.extension,
        originalGateway,
        before.binding_changed_at.getTime()
      ),
      null
    );
    const newPassword = randomUUID();
    const rotated = await f.request("PATCH", `/${id}`, { ...revision(2), sipPassword: newPassword });
    assert.equal(rotated.statusCode, 202, rotated.body);
    assert.equal(decryptSecret(f.config, (await row()).sip_password_encrypted) === newPassword, true);
    assert.equal(
      await maxotelAssignedAgent(f.pool, f.input.extension, originalGateway, Date.now() + 1),
      null
    );
    await f.pool.query("update users set is_active=false where id=$1", [f.otherUser.id]);
    assert.equal((await row()).enabled, false);
    assert.equal(
      (await f.request("PATCH", `/${id}`, { ...revision(4), enabled: true })).json().code,
      "agent_unavailable"
    );
    await f.pool.query("update users set is_active=true where id=$1", [f.otherUser.id]);
    assert.equal((await row()).enabled, false);
    assert.equal((await f.request("PATCH", `/${id}`, { ...revision(4), enabled: true })).statusCode, 202);
    await f.pool.query("update users set role='admin' where id=$1", [f.otherUser.id]);
    assert.equal((await row()).enabled, false);
    await f.pool.query("delete from agents where id=$1", [f.otherAgentId]);
    assert.equal((await row()).agent_id, null);
    assert.equal((await row()).revision, 7);
    const deleting = revision(7);
    const deleted = await f.request("DELETE", `/${id}`, deleting);
    assert.equal(deleted.statusCode, 202, deleted.body);
    assert.deepEqual((await f.request("DELETE", `/${id}`, deleting)).json(), deleted.json());
    assert.equal((await row()).sip_password_encrypted, null);
    assert.equal((await row()).deleted_at instanceof Date, true);
  }
);

test(
  "MaxoTel legacy import is transactional and idempotent and managed status survives unavailable ESL",
  options,
  async (t) => {
    const f = await fixture(t);
    f.config.MAXOTEL_AGENT_EXTENSIONS = `802:${f.agentId},804:${f.otherAgentId}`;
    await assert.rejects(assertMaxotelImportReady(f.pool, f.config), /Import the legacy/);
    const legacy = {
      ...f.config,
      MAXOTEL_PROVISIONING: "legacy" as const,
      MAXOTEL_CREDENTIALS_FILE: join(f.directory, "legacy")
    };
    const secret = randomUUID();
    await writeFile(legacy.MAXOTEL_CREDENTIALS_FILE, `802|legacy-a|${secret}\n`, { mode: 0o600 });
    await assert.rejects(importLegacyMaxotel(f.pool, legacy), /do not match/);
    assert.equal((await f.request("GET")).json().extensions.length, 0);
    await writeFile(
      legacy.MAXOTEL_CREDENTIALS_FILE,
      `802|legacy-a|${secret}\n804|legacy-b|${randomUUID()}\n`
    );
    assert.deepEqual(await importLegacyMaxotel(f.pool, legacy), { imported: 2, alreadyImported: 0 });
    await assertMaxotelImportReady(f.pool, f.config);
    const row = (await f.request("GET")).json().extensions[0];
    await f.request("PATCH", `/${row.id}`, { ...revision(row.revision), sipUsername: "edited-a" });
    await rm(legacy.MAXOTEL_CREDENTIALS_FILE);
    assert.deepEqual(await importLegacyMaxotel(f.pool, legacy), { imported: 0, alreadyImported: 2 });
    const provisioning = startMaxotelProvisioning(f.pool, f.config, () => {});
    try {
      let list;
      for (let attempt = 0; attempt < 50; attempt++) {
        list = (await f.request("GET")).json();
        if (list.extensions.every((item: { diagnostic: string }) => item.diagnostic === "switch_unavailable"))
          break;
        await delay(50);
      }
      assert.equal(list.extensions[0].sipUsername, "edited-a");
      assert.equal(list.extensions[0].state, "unknown");
      assert.equal(list.extensions[0].diagnostic, "switch_unavailable");
      assert.ok(!JSON.stringify(list).includes(secret));
    } finally {
      await provisioning.stop();
    }
  }
);

test("MaxoTel gateway rendering escapes XML and preprocessor syntax and inventory limits command targets", () => {
  const rendered = renderMaxotelGateway(
    "maxotel-802",
    "802",
    "sip-user",
    '<&"$${example}>',
    "pbx.fixture.test"
  );
  assert.match(rendered, /&lt;&amp;&quot;&#36;&#36;\{example\}&gt;/);
  assert.throws(() =>
    renderMaxotelGateway("maxotel-802\nrestart", "802", "sip-user", "secret", "pbx.fixture.test")
  );
  const status =
    "external\tprofile\tsip:fs@127.0.0.1 RUNNING (0)\n" +
    "external::maxotel-802\tgateway\tsip:account@pbx REGED\n" +
    "external::sip-trunk\tgateway\tsip:trunk@pbx REGED\n" +
    "other::maxotel-804\tgateway\tsip:ignored@pbx REGED\n";
  assert.deepEqual(
    [...parseMaxotelInventory(status)],
    [["maxotel-802", { extension: "802", state: "REGED" }]]
  );
  assert.throws(() => parseMaxotelInventory("-ERR disconnected"), /unavailable/);
});
