import { createHash } from "node:crypto";
import type pg from "pg";
import type { MaxotelRegistrationState } from "@outbound-dialer/shared";
import { CoalescedTask } from "./coalesced-task.js";
import type { AppConfig } from "./config.js";
import { deskTelephony, verifiedDeskContact } from "./desk-sessions.js";
import { sendFreeSwitchApiCommand } from "./esl.js";
import { ingressUuid } from "./ingress-journal.js";
import { withOfferRecipient } from "./inbound-dispatcher.js";
import { inboundOfferBlockReason } from "./inbound-offer-policy.js";
import { maxotelConfiguration, maxotelGatewayPattern, type MaxotelConfiguration } from "./maxotel-config.js";
import { maxotelAssignedAgent } from "./maxotel-extensions.js";
import { maxotelAnsweredElsewhereSql } from "./maxotel-history.js";

const offerSeconds = 15;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sipToken = /^[\x21-\x7e]{1,255}$/;
const variable = (key: string) => `variable_${key}`;
type Command = (value: string) => Promise<string>;

function readChannelFields(dump: string) {
  const fields: Record<string, string> = {};
  for (const line of dump.split(/\r?\n/)) {
    const colon = line.indexOf(": ");
    if (colon < 0) continue;
    try {
      fields[line.slice(0, colon).toLowerCase()] = decodeURIComponent(line.slice(colon + 2));
    } catch {
      // A malformed display header cannot provide identity evidence.
    }
  }
  return fields;
}

export function maxotelInvite(config: MaxotelConfiguration, uuid: string, dump: string) {
  const fields = readChannelFields(dump);
  const gateway = fields[variable("sip_gateway")] ?? "";
  const parsed = maxotelGatewayPattern.exec(gateway);
  const extension = parsed?.[1];
  const agentId = extension && config.mappings.get(extension);
  if (
    !extension ||
    (config.managed ? !parsed?.[2] : Boolean(parsed?.[2]) || !agentId) ||
    fields["unique-id"] !== uuid ||
    fields["call-direction"] !== "inbound" ||
    fields[variable("outbound_dialer_maxotel_ingress")] !== "true" ||
    fields[variable("sip_req_user")] !== `gw+${gateway}` ||
    !config.trusts(fields[variable("sip_network_ip")])
  )
    return null;
  const dialog = fields[variable("sip_call_id")] ?? "";
  const from = fields[variable("sip_from_tag")] ?? "";
  if (!sipToken.test(dialog) || !sipToken.test(from)) return null;
  const readHeader = (key: string | null) => (key ? (fields[key] ?? "") : "");
  const did = readHeader(config.didHeader);
  const queue = readHeader(config.queueHeader);
  const callId = readHeader(config.callIdHeader);
  const caller = fields["caller-caller-id-number"] ?? "";
  return {
    uuid,
    extension,
    agentId: agentId ?? "",
    gateway: config.managed ? gateway : undefined,
    receivedAt: Number(fields["caller-channel-created-time"]) / 1000,
    alive: fields["caller-channel-hangup-time"] === "0",
    caller: /^\+?[0-9]{1,32}$/.test(caller) ? caller : "unknown",
    did: /^\+[1-9][0-9]{6,14}$/.test(did) ? did : null,
    queue: /^[\p{L}\p{N} _.-]{1,100}$/u.test(queue) && queue.trim() ? queue.trim() : null,
    callKey: sipToken.test(callId) ? hash(callId) : null,
    dialogKey: hash(JSON.stringify([dialog, from]))
  };
}

type Invite = NonNullable<ReturnType<typeof maxotelInvite>>;

/** One transaction shares the recipient and call locks with outbound, Pause,
 * Ignore and Accept. Only a presented call starts a MaxoTel history row.
 */
export async function admitMaxotelOffer(pool: pg.Pool, invite: Invite, liveEndpoint?: string) {
  return withOfferRecipient(
    pool,
    invite.agentId,
    [invite.uuid],
    async (a, desk) => {
      const db = a.client;
      const existing = (await db.query("select source from calls where id=$1", [invite.uuid])).rows[0];
      if (existing) return existing.source === "maxotel";
      if (a.startPaused || !desk) return false;
      if (
        invite.gateway &&
        (await maxotelAssignedAgent(db, invite.extension, invite.gateway, invite.receivedAt)) !==
          invite.agentId
      )
        return false;
      if (liveEndpoint !== undefined && desk.verified_endpoint !== liveEndpoint) return false;
      if (
        (await db.query("select 1 from maxotel_terminal_receipts where leg_uuid=$1", [invite.uuid])).rowCount
      )
        return false;
      const user = (
        await db.query(
          "select u.id,u.auth_version from users u join agents a on a.user_id=u.id where a.id=$1",
          [invite.agentId]
        )
      ).rows[0];
      if (!user) return false;
      const decision = await a.eligibility({
        agentId: invite.agentId,
        userId: user.id,
        campaignId: null,
        inbound: true,
        deskSessionId: desk.id,
        expectedRevision: desk.revision,
        bindingGeneration: desk.binding_generation
      });
      if (inboundOfferBlockReason(decision, desk.actor_auth_version, user.auth_version)) return false;
      if (
        (
          await db.query(
            `select 1 from call_offers where agent_id=$1 and state='pending'
       union all select 1 from call_offers o join calls c on c.id=o.call_id
       where o.agent_id=$1 and o.state='ignored' and o.reason='user_ignored' and c.source='maxotel' and c.maxotel_call_key=$2
       union all select 1 from calls where source='maxotel' and maxotel_call_key=$2 and agent_connected_at is not null
       limit 1`,
            [invite.agentId, invite.callKey]
          )
        ).rowCount
      )
        return false;
      if (
        !(
          await db.query(
            `insert into calls(id,source,direction,state,calling_number,called_number,original_did,
        destination_number,normalized_destination_number,arrived_at,call_recording_enabled,call_recording_status,
        maxotel_extension,maxotel_dialog_key,maxotel_call_key,maxotel_queue_name,maxotel_gateway)
       values($1,'maxotel','inbound','received',$2,$3,$3,coalesce($3,$2),coalesce($3,$2),clock_timestamp(),
        false,'disabled',$4,$5,$6,$7,$8)
       on conflict do nothing returning id`,
            [
              invite.uuid,
              invite.caller,
              invite.did,
              invite.extension,
              invite.dialogKey,
              invite.callKey,
              invite.queue,
              invite.gateway ?? null
            ]
          )
        ).rowCount
      )
        return false;
      const participant = (
        await db.query(
          "insert into call_participants(call_id,role,joined_at) values($1,'customer',clock_timestamp()) returning id",
          [invite.uuid]
        )
      ).rows[0];
      await db.query(
        "insert into call_legs(call_id,type,participant_id,freeswitch_uuid,state) values($1::uuid,'customer',$2,$1::uuid::text,'started')",
        [invite.uuid, participant.id]
      );
      await db.query(
        `insert into call_offers(call_id,kind,agent_id,attempt,desk_session_id,desk_revision,binding_generation,deadline_at)
       values($1,'inbound',$2,1,$3,$4,$5,clock_timestamp()+make_interval(secs=>$6))`,
        [invite.uuid, invite.agentId, desk.id, desk.revision, desk.binding_generation, offerSeconds]
      );
      return true;
    },
    { respectDeploymentDrain: true }
  );
}

function eslCommand(config: AppConfig): Command {
  return async (value) => (await sendFreeSwitchApiCommand(config, value, 650)).body.trim();
}

export function maxotelRegistrationFromStatus(status: string): MaxotelRegistrationState {
  const state = /^[ \t]*State[ \t]+([A-Z_]+)\s*$/m.exec(status)?.[1];
  if (
    /^Invalid Gateway!$/m.test(status) ||
    /^[ \t]*Status[ \t]+DOWN\s*$/m.test(status) ||
    ["UNREGED", "UNREGISTER", "FAILED", "FAIL_WAIT", "NOREG"].includes(state ?? "")
  )
    return "unregistered";
  return state === "REGED" ? "registered" : "unknown";
}

async function registration(command: Command, gateway: string) {
  try {
    if (!maxotelGatewayPattern.test(gateway)) return "unregistered" as const;
    return maxotelRegistrationFromStatus(await command(`sofia status gateway ${gateway}`));
  } catch {
    return "unknown" as const;
  }
}

export async function maxotelRegistrationStatus(config: AppConfig) {
  const settings = maxotelConfiguration(config);
  const extensions = [];
  if (settings) {
    for (const [extension, agentId] of settings.mappings)
      extensions.push({
        extension,
        agentId,
        state: await registration(eslCommand(config), `maxotel-${extension}`)
      });
  }
  return { enabled: Boolean(settings), extensions };
}

/** Parked live legs are discoverable after API restart. Discovery can never
 * manufacture history for a disappeared leg. Existing calls remain owned by
 * their durable offer/operations and the regular terminal recovery worker.
 */
export function startMaxotelIngress(pool: pg.Pool, config: AppConfig, report: () => void) {
  const settings = maxotelConfiguration(config);
  if (!settings) {
    if (config.CALL_COORDINATION_ENABLED) void closeUnconfiguredOffers(pool).catch(report);
    return () => {};
  }
  const command = eslCommand(config);
  const telephony = deskTelephony(config);
  const ringing = new Set<string>();
  const ring = async (uuid: string) => {
    if (ringing.has(uuid)) return;
    // MaxoTel may leave a Ring All branch open if it only received 100 Trying.
    // Retry an unconfirmed command on discovery while the offer is still pending.
    if ((await command(`uuid_ring_ready ${uuid}`)).startsWith("+OK")) ringing.add(uuid);
    else report();
  };
  let nextPrune = 0;
  const task = new CoalescedTask(async () => {
    if (Date.now() >= nextPrune) {
      await pool.query(
        "delete from maxotel_terminal_receipts where observed_at<clock_timestamp()-interval '2 minutes'"
      );
      nextPrune = Date.now() + 60_000;
    }
    const channels = JSON.parse(await command("show channels as json")).rows ?? [];
    const candidates: string[] = channels
      .filter(
        (row: { context?: string; uuid?: string; direction?: string }) =>
          row.context === "maxotel-ingress" && row.direction === "inbound" && ingressUuid.test(row.uuid ?? "")
      )
      .map((row: { uuid: string }) => row.uuid);
    for (const uuid of ringing) if (!candidates.includes(uuid)) ringing.delete(uuid);
    if (!candidates.length) return;
    const known = (
      await pool.query(
        `select c.id,c.state,c.ended_at,c.arrived_at,c.maxotel_gateway,o.state as offer_state,o.agent_id,c.maxotel_extension,
         o.deadline_at<=clock_timestamp() as expired,o.reason,
         o.state='pending' and ${maxotelAnsweredElsewhereSql} as answered_elsewhere,
         exists(select 1 from inbound_connection_attempts x where x.call_id=c.id and x.outcome='fallback') as connect_failed
       from calls c join call_offers o on o.call_id=c.id and o.kind='inbound'
       where c.source='maxotel' and c.id=any($1::uuid[])`,
        [candidates]
      )
    ).rows;
    const byId = new Map(known.map((row) => [row.id, row]));
    const registrationChecks = new Map<string, ReturnType<typeof registration>>();
    const registrationState = (gateway: string) => {
      const probe = registrationChecks.get(gateway) ?? registration(command, gateway);
      registrationChecks.set(gateway, probe);
      return probe;
    };
    for (const uuid of candidates) {
      const old = byId.get(uuid);
      if (old) {
        if (old.ended_at || !["received", "connecting"].includes(old.state)) continue;
        // The polling pass also covers a recovered bridge or a lost wake.
        // Recheck under the recipient lock before refusing this exact UUID.
        if (old.answered_elsewhere) {
          const closed = await withOfferRecipient(pool, old.agent_id, [uuid], (a) =>
            a.client.query(
              `update call_offers o set state='canceled',reason='answered_elsewhere',closed_at=clock_timestamp()
               from calls c where o.call_id=c.id and c.id=$1 and o.agent_id=$2 and o.kind='inbound'
                 and c.source='maxotel' and c.state='received' and c.ended_at is null
                 and o.state='pending' and ${maxotelAnsweredElsewhereSql}`,
              [uuid, old.agent_id]
            )
          );
          if (closed.rowCount) await command(`uuid_kill ${uuid} USER_BUSY`);
          continue;
        }
        if (old.offer_state === "pending") {
          const assigned = (db: pg.Pool | pg.PoolClient) =>
            settings.managed && old.maxotel_gateway
              ? maxotelAssignedAgent(db, old.maxotel_extension, old.maxotel_gateway, old.arrived_at.getTime())
              : settings.mappings.get(old.maxotel_extension);
          const lost =
            (await registrationState(old.maxotel_gateway ?? `maxotel-${old.maxotel_extension}`)) ===
            "unregistered";
          if (lost || (await assigned(pool)) !== old.agent_id) {
            await withOfferRecipient(pool, old.agent_id, [uuid], async (a) => {
              if (!lost && (await assigned(a.client)) === old.agent_id) return;
              await a.client.query(
                `update call_offers set state='canceled',reason='registration_unavailable',closed_at=clock_timestamp()
                 where call_id=$1 and kind='inbound' and state='pending'`,
                [uuid]
              );
            });
            // Only a durably closed offer can be refused on the next pass.
            continue;
          }
        }
        if (old.connect_failed || !["pending", "accepted"].includes(old.offer_state))
          await command(`uuid_kill ${uuid} ${old.expired ? "NO_ANSWER" : "USER_BUSY"}`);
        else if (old.offer_state === "pending" && old.state === "received" && !old.expired) await ring(uuid);
        continue;
      }

      const invite = maxotelInvite(settings, uuid, await command(`uuid_dump ${uuid}`));
      if (!invite) {
        await command(`uuid_kill ${uuid} CALL_REJECTED`);
        continue;
      }
      // A missed initial observation is bounded by the switch's unanswered
      // guard. Do not present an INVITE recovered after its admission window.
      const age = Date.now() - invite.receivedAt;
      if (!invite.alive || !Number.isFinite(age) || age < -1000 || age > 3500) {
        await command(`uuid_kill ${uuid} NO_ANSWER`);
        continue;
      }
      if (invite.gateway)
        invite.agentId =
          (await maxotelAssignedAgent(pool, invite.extension, invite.gateway, invite.receivedAt)) ?? "";
      const state = await registrationState(invite.gateway ?? `maxotel-${invite.extension}`);
      if (!invite.agentId || state === "unregistered") {
        await command(`uuid_kill ${uuid} CALL_REJECTED`);
        continue;
      }
      // Registration refresh and a failed ESL read supply no loss or readiness evidence.
      if (state === "unknown") continue;
      // The browser can disconnect before the next Desk reconciliation pass.
      // Probe outside the admission lock and fence the contact under that lock.
      const desk = (
        await pool.query(
          "select sip_username from agent_desk_sessions where agent_id=$1 and revoked_at is null and ready",
          [invite.agentId]
        )
      ).rows[0];
      const endpoint =
        desk && verifiedDeskContact(await telephony.lookup(desk.sip_username), desk.sip_username);
      if (endpoint && (await admitMaxotelOffer(pool, invite, endpoint))) await ring(uuid);
      else await command(`uuid_kill ${uuid} USER_BUSY`);
    }
  }, report);
  const timer = setInterval(() => task.request(), 200);
  timer.unref();
  task.request();
  return () => {
    clearInterval(timer);
    task.stop();
  };
}

async function closeUnconfiguredOffers(pool: pg.Pool) {
  const { rows } = await pool.query(
    `select o.agent_id,o.call_id from call_offers o join calls c on c.id=o.call_id
     where c.source='maxotel' and o.state='pending'`
  );
  for (const offer of rows)
    await withOfferRecipient(pool, offer.agent_id, [offer.call_id], (a) =>
      a.client.query(
        `update call_offers set state='canceled',reason='integration_disabled',closed_at=clock_timestamp()
       where call_id=$1 and state='pending'`,
        [offer.call_id]
      )
    );
}
