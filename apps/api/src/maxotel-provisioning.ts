import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import type { MaxotelApplyState, MaxotelDiagnostic, MaxotelRegistrationState } from "@outbound-dialer/shared";
import { decryptSecret } from "./auth/crypto.js";
import { CoalescedTask } from "./coalesced-task.js";
import type { AppConfig } from "./config.js";
import { sendFreeSwitchApiCommand } from "./esl.js";
import { LockedConfigurationWriter } from "./freeswitch/configuration-files.js";
import { maxotelGatewayPattern, maxotelSipPassword, maxotelSipUsername } from "./maxotel-config.js";
import { gatewayName, managedMaxotel, type MaxotelExtensionRow } from "./maxotel-extensions.js";

const xmlEntities: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
  $: "&#36;"
};
const xml = (value: string) => value.replace(/[&<>"'$]/g, (character) => xmlEntities[character]!);

export function renderMaxotelGateway(
  name: string,
  extension: string,
  username: string,
  password: string,
  proxy: string
) {
  if (
    maxotelGatewayPattern.exec(name)?.[1] !== extension ||
    !maxotelSipUsername.test(username) ||
    !maxotelSipPassword.test(password)
  )
    throw new Error("Invalid stored MaxoTel gateway parameters");
  return `<gateway name="${name}">
  <param name="username" value="${xml(username)}"/>
  <param name="password" value="${xml(password)}"/>
  <param name="proxy" value="${xml(proxy)}"/>
  <param name="context" value="maxotel-ingress"/>
  <param name="extension" value="${extension}"/>
  <param name="extension-in-contact" value="false"/>
  <param name="register" value="true"/>
  <param name="expire-seconds" value="60"/>
  <param name="retry-seconds" value="90"/>
</gateway>`;
}

interface GatewayStatus {
  extension: string;
  state: string;
}

export function parseMaxotelInventory(status: string) {
  if (!/^\s*external\t\s*profile\t[^\r\n]*\bRUNNING\b/m.test(status))
    throw new Error("External Sofia profile is unavailable");
  const gateways = new Map<string, GatewayStatus>();
  for (const match of status.matchAll(/^\s*external::([^ \t\r\n]+)\t\s*gateway\s+\S+\s+([A-Z_]+)\b/gm)) {
    const [, name, state] = match;
    const extension = maxotelGatewayPattern.exec(name ?? "")?.[1];
    if (extension) gateways.set(name!, { extension, state: state! });
  }
  return gateways;
}

type Row = MaxotelExtensionRow & { wanted: boolean };

async function observe(
  pool: pg.Pool,
  row: Row,
  applyState: MaxotelApplyState,
  registrationState: MaxotelRegistrationState,
  diagnostic: MaxotelDiagnostic | null
) {
  const changed =
    row.apply_state !== applyState ||
    row.registration_state !== registrationState ||
    row.diagnostic !== diagnostic;
  if (!changed && row.checked_at && Date.now() - row.checked_at.getTime() < 5_000) return;
  // Revision predicates prevent a delayed observation from acknowledging a newer save.
  await pool.query(
    `with observed as (
       update maxotel_extensions set apply_state=$3,registration_state=$4,diagnostic=$5,checked_at=clock_timestamp(),
         applied_revision=case when $3='applied' then revision else applied_revision end
       where id=$1 and revision=$2 returning *
     ), check_audit as (
       update maxotel_extension_audit a set result=$3||'/'||$4
       from observed o where a.extension_id=o.id and a.revision=o.revision and a.operation='check' and a.result='requested'
     )
     insert into maxotel_extension_audit(operation,extension_id,extension,agent_id,revision,result)
     select 'observe',id,extension,agent_id,revision,$3||'/'||$4 from observed
     where $6::boolean`,
    [row.id, row.revision, applyState, registrationState, diagnostic, changed]
  );
}

export function startMaxotelProvisioning(pool: pg.Pool, config: AppConfig, report: () => void) {
  const commands = new Map<string, { attempts: number; nextAt: number }>();
  const command = async (value: string) => (await sendFreeSwitchApiCommand(config, value, 1500)).body.trim();
  const inventory = async () => parseMaxotelInventory(await command("sofia status"));
  const runCommand = async (key: string, value: string) => {
    const current = commands.get(key);
    if (current && current.nextAt > Date.now()) return;
    const attempts = (current?.attempts ?? 0) + 1;
    commands.set(key, { attempts, nextAt: Date.now() + Math.min(60_000, 1500 * 2 ** Math.min(attempts, 6)) });
    try {
      await command(value);
    } catch {
      // A lost response is ambiguous. Inventory determines whether the command landed.
    }
  };

  const task = new CoalescedTask(async () => {
    const writer = await LockedConfigurationWriter.acquire(config.MAXOTEL_GATEWAY_DIR, "maxotel");
    if (!writer) return;
    try {
      const { rows } = await pool.query<Row>(
        `select m.*,(m.enabled and m.deleted_at is null and coalesce(u.is_active and u.role='agent',false)) as wanted
         from maxotel_extensions m left join agents a on a.id=m.agent_id left join users u on u.id=a.user_id
         order by m.extension`
      );
      const desired = new Map(rows.filter((row) => row.wanted).map((row) => [gatewayName(row), row]));
      const path = join(config.MAXOTEL_GATEWAY_DIR, "gateways.xml");
      // A damaged secret or key affects this extension only.
      const fragments = new Map<string, string>();
      for (const [name, row] of desired) {
        try {
          fragments.set(
            name,
            renderMaxotelGateway(
              name,
              row.extension,
              row.sip_username,
              decryptSecret(config, row.sip_password_encrypted!),
              config.MAXOTEL_SIP_PROXY
            )
          );
        } catch {
          await observe(pool, row, "error", "unknown", "configuration_failed");
        }
      }

      let live: Awaited<ReturnType<typeof inventory>>;
      try {
        live = await inventory();
      } catch {
        for (const row of rows) await observe(pool, row, "error", "unknown", "switch_unavailable");
        return;
      }

      const stale = [...live].filter(([name]) => !desired.has(name));
      const retiring = new Set(stale.map(([, gateway]) => gateway.extension));
      const busy = new Set(
        (
          await pool.query<{ maxotel_extension: string }>(
            `select distinct c.maxotel_extension from calls c
             where c.source='maxotel' and c.maxotel_extension=any($1::text[]) and (
               c.ended_at is null or exists(select 1 from call_legs l where l.call_id=c.id and l.ended_at is null)
               or exists(select 1 from call_operations o where o.call_id=c.id and o.resolved_at is null)
               or exists(select 1 from agent_call_slots s where s.call_id=c.id)
             )`,
            [[...retiring]]
          )
        ).rows.map((row) => row.maxotel_extension)
      );

      // Publish without replacements for retiring extensions first. Concurrent reloadxml and
      // switch restart can only read a complete document, with one gateway per extension.
      const document =
        "<include>\n" +
        [...fragments]
          .filter(([name]) => !retiring.has(desired.get(name)!.extension))
          .map(([, fragment]) => fragment)
          .join("\n") +
        "\n</include>\n";
      try {
        const previous = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (document !== previous) await writer.write(path, document);
      } catch {
        for (const row of rows) await observe(pool, row, "error", "unknown", "configuration_failed");
        return;
      }

      const outstanding = new Set<string>();
      for (const [name, gateway] of stale) {
        if (busy.has(gateway.extension)) continue;
        const key = `stop:${name}`;
        outstanding.add(key);
        await runCommand(key, `sofia profile external killgw ${name}`);
      }
      for (const [name] of fragments) {
        if (live.has(name) || retiring.has(desired.get(name)!.extension)) continue;
        const key = `start:${name}`;
        outstanding.add(key);
        await runCommand(key, `sofia profile external startgw ${name}`);
      }
      for (const key of commands.keys()) if (!outstanding.has(key)) commands.delete(key);

      // Verify each start using observed inventory. Retiring gateways must also be
      // absent in a new pass before their replacement is written to the file.
      if (outstanding.size) {
        try {
          live = await inventory();
        } catch {
          for (const row of rows) await observe(pool, row, "error", "unknown", "switch_unavailable");
          return;
        }
      }
      for (const row of rows) {
        const name = gatewayName(row);
        if (retiring.has(row.extension)) {
          const delayed = busy.has(row.extension);
          const stalled = stale.some(
            ([gateway, value]) =>
              value.extension === row.extension &&
              live.has(gateway) &&
              (commands.get(`stop:${gateway}`)?.attempts ?? 0) >= 3
          );
          await observe(
            pool,
            row,
            delayed ? "deferred" : stalled ? "error" : "pending",
            "unknown",
            delayed ? "active_call" : stalled ? "configuration_failed" : null
          );
          continue;
        }
        if (!row.wanted) {
          await observe(pool, row, "applied", "unregistered", null);
          if (row.deleted_at)
            await pool.query(
              "delete from maxotel_extensions where id=$1 and revision=$2 and deleted_at is not null",
              [row.id, row.revision]
            );
          continue;
        }
        if (!fragments.has(name)) continue;
        const gateway = live.get(name);
        if (!gateway) {
          await observe(pool, row, "error", "unknown", "configuration_failed");
          continue;
        }
        const registered = gateway.state === "REGED";
        const failed = /^(?:FAIL_WAIT|FAILED|TIMEOUT)$/.test(gateway.state);
        const offline = failed || /^(?:UNREGISTER|UNREGED|NOREG)$/.test(gateway.state);
        await observe(
          pool,
          row,
          "applied",
          registered ? "registered" : offline ? "unregistered" : "unknown",
          registered ? null : failed ? "registration_failed" : "registration_pending"
        );
      }
    } finally {
      await writer.close();
    }
  }, report);

  const active = managedMaxotel(config);
  const timer = active ? setInterval(() => task.request(), 2_000) : null;
  timer?.unref();
  if (active) task.request();
  return {
    wake: () => {
      if (active) task.request();
    },
    async stop() {
      if (timer) clearInterval(timer);
      task.stop();
      await task.waitForIdle();
    }
  };
}
