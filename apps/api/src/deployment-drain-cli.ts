import { open as openFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { loadConfig } from "./config.js";
import { checkCallDrainDatabase, checkIdleSwitch, drainSwitchCommand } from "./coordination-cutover.js";
import { ingressDeployPausePath, ingressRequest } from "./ingress-agent.js";
import { ingressUuid } from "./ingress-journal.js";

class DrainError extends Error {}

const config = loadConfig();
const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000
});
const pausePath = ingressDeployPausePath(config.FREESWITCH_INGRESS_SOCKET);

async function journalStatus() {
  const status = JSON.parse(await ingressRequest(config.FREESWITCH_INGRESS_SOCKET, "/status"));
  if (!ingressUuid.test(status.journalId ?? "") || typeof status.capturePaused !== "boolean")
    throw new DrainError("The live ingress journal does not support verified deployment maintenance");
  return status;
}

async function setOutboundPaused(paused: boolean) {
  await pool.query(
    `insert into system_settings(key,value_json,updated_at)
     values('ops.call_deploy_draining',to_jsonb($1::boolean),now())
     on conflict (key) do update set value_json=excluded.value_json,updated_at=excluded.updated_at`,
    [paused]
  );
}

async function setIngressPaused(paused: boolean) {
  if (paused) await writeFile(pausePath, "", { mode: 0o600, flush: true });
  else await rm(pausePath, { force: true });
  const directory = await openFile(dirname(pausePath), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function waitFor(check: () => Promise<void>, seconds: number) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 1800)
    throw new DrainError("Deployment drain timeout must be between 1 and 1800 seconds");
  const deadline = performance.now() + seconds * 1000;
  let lastMessage;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      const message = safeMessage(error);
      if (message !== lastMessage) console.error(message);
      lastMessage = message;
      if (performance.now() >= deadline)
        throw new DrainError("Timed out waiting for deployment safety checks");
      await delay(Math.min(2000, deadline - performance.now()));
    }
  }
}

function safeMessage(error: unknown) {
  if (
    error instanceof DrainError ||
    (error instanceof Error && /^Deployment drain (blocked:|requires)/.test(error.message))
  )
    return error.message;
  return "Deployment drain could not verify PostgreSQL, FreeSWITCH or the ingress journal";
}

async function checkDrained() {
  await checkIdleSwitch(drainSwitchCommand(config, "deploy"), "deploy");
  const journal = await journalStatus();
  if (!journal.capturePaused || journal.used !== 0 || journal.unacknowledged !== 0)
    throw new DrainError("Deployment drain requires closed ingress and an empty pending journal");
  await checkCallDrainDatabase(pool, "deploy");
}

async function checkRoutesReady() {
  if (!(await journalStatus()).capturePaused)
    throw new DrainError("Ingress maintenance is open before the deployment readiness check");
  const {
    rows: [state]
  } = await pool.query<{ applied_hash: string }>(
    `select applied_hash from inbound_freeswitch_configuration
     where singleton and desired_revision=applied_revision and desired_hash=applied_hash
       and verified_at is not null and apply_error is null`
  );
  const xml = await drainSwitchCommand(config, "deploy")("xml_locate dialplan context name public");
  const markers = [...xml.matchAll(/name="d02_revision_([0-9a-f]{64})"/g)];
  if (!state?.applied_hash || markers.length !== 1 || markers[0][1] !== state.applied_hash)
    throw new DrainError("Waiting for FreeSWITCH to load the verified inbound route revision");
}

async function open() {
  await journalStatus();
  await setIngressPaused(false);
  await setOutboundPaused(false);
  if ((await journalStatus()).capturePaused) throw new DrainError("Ingress maintenance is still closed");
}

try {
  const [action, seconds] = process.argv.slice(2);
  switch (action) {
    case "close":
      await journalStatus();
      await setIngressPaused(true);
      await setOutboundPaused(true);
      if (!(await journalStatus()).capturePaused) throw new DrainError("Ingress maintenance did not close");
      break;
    case "wait-drained":
      await waitFor(checkDrained, Number(seconds));
      break;
    case "wait-ready":
      await waitFor(checkRoutesReady, 60);
      break;
    case "open":
      await open();
      break;
    case "recover": {
      const { rows } = await pool.query(
        "select 1 from system_settings where key='ops.call_deploy_draining' and value_json='true'"
      );
      if ((await journalStatus()).capturePaused || rows.length) {
        await setIngressPaused(true);
        await waitFor(checkRoutesReady, 60);
        await open();
      }
      break;
    }
    default:
      throw new DrainError("Invalid deployment drain action");
  }
} catch (error) {
  console.error(safeMessage(error));
  process.exitCode = 1;
} finally {
  await pool.end();
}
