import { preparationAllowedSql } from "./inbound-preparation-policy.js";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { DeskMutationRequest } from "@outbound-dialer/shared";
import type { AppConfig } from "./config.js";
import type { DeskActor } from "./desk-sessions.js";
import type { serviceInviteSchema } from "./service-invites.js";
import type { z } from "zod";
import { withCallAdmission } from "./call-admission.js";
import { withOfferRecipient } from "./inbound-dispatcher.js";
import { sendFreeSwitchApiCommand } from "./esl.js";
import { serviceInviteCommand } from "./service-invite-command.js";

type SendCommand = (config: AppConfig, command: string, timeout: number) => Promise<{ body: string }>;

export async function prepareInboundMedia(
  pool: pg.Pool,
  config: AppConfig,
  actor: DeskActor,
  offerId: string,
  input: DeskMutationRequest,
  report: (error: unknown) => void,
  send: SendCommand = sendFreeSwitchApiCommand
) {
  if (!config.CALL_COORDINATION_ENABLED) return false;
  const offer = (
    await pool.query(
      `select o.call_id,c.source,c.campaign_id,c.inbound_queue_id from call_offers o join calls c on c.id=o.call_id
      left join inbound_queues q on q.id=c.inbound_queue_id
      where o.id=$1 and o.agent_id=$2 and o.kind='inbound' and ${preparationAllowedSql}`,
      [offerId, actor.agentId]
    )
  ).rows[0];
  if (!offer) return false;
  const legUuid = randomUUID();
  const prepared = await withOfferRecipient(pool, actor.agentId, [offer.call_id], async (a, desk) => {
    if (
      a.startPaused ||
      desk?.id !== input.deskSessionId ||
      desk.actor_auth_version !== actor.authVersion ||
      !/transport=wss?/i.test(desk.verified_endpoint ?? "")
    )
      return null;
    if (
      !(
        await a.eligibility({
          ...input,
          agentId: actor.agentId,
          userId: actor.userId,
          campaignId: offer.campaign_id,
          inbound: true,
          offerId
        })
      ).eligible
    )
      return null;
    if (
      (offer.source !== "maxotel" &&
        !(
          await a.client.query(
            "select 1 from inbound_queues where id=$1 and prepare_media_enabled for share",
            [offer.inbound_queue_id]
          )
        ).rowCount) ||
      !(await a.capacity.hasFreeChannel())
    )
      return null;
    const inserted = await a.client.query(
      `insert into inbound_media_preparations(offer_id,leg_uuid,expires_at)
       select id,$2,least(deadline_at,clock_timestamp()+interval '20 seconds') from call_offers
       where id=$1 and state='pending' and deadline_at>clock_timestamp() on conflict do nothing returning offer_id`,
      [offerId, legUuid]
    );
    return inserted.rowCount ? { endpoint: desk.verified_endpoint, sipUsername: desk.sip_username } : null;
  });
  if (!prepared) return false;
  const command = serviceInviteCommand(
    {
      id: offerId,
      call_id: offer.call_id,
      target_uuid: legUuid,
      request: { ...prepared, intent: input, inboundPreparation: true }
    },
    ["park_timeout=35", "outbound_dialer_leg_type=agent"]
  );
  void (async () => {
    let answered: boolean;
    try {
      const answer = await send(config, command, 12_000);
      answered = answer.body.trim() === `+OK ${legUuid}`;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("-ERR ")) throw error;
      answered = false;
    }
    // The browser supplies a connected peer at Accept. The ordinary bridge
    // gate still proves that FreeSWITCH can decode media after activation.
    await pool.query(
      `update inbound_media_preparations set sender_finished_at=clock_timestamp(),
        ready_at=case when $2 and discarded_at is null and expires_at>clock_timestamp() and dialog_id is not null
          then clock_timestamp() end where offer_id=$1`,
      [offerId, answered]
    );
  })().catch(report);
  return true;
}

export async function authorizePreparedMedia(
  pool: pg.Pool,
  actor: DeskActor,
  input: z.infer<typeof serviceInviteSchema>
) {
  const client = await pool.connect();
  try {
    return await withCallAdmission(
      client,
      { callIds: [input.callId], agentIds: [actor.agentId] },
      async (a) => {
        if (a.startPaused) return false;
        return Boolean(
          (
            await client.query(
              `update inbound_media_preparations m set dialog_id=$6
        from call_offers o join calls c on c.id=o.call_id
        left join inbound_queues q on q.id=c.inbound_queue_id
        join agent_desk_sessions d on d.id=o.desk_session_id
        join agents ag on ag.id=o.agent_id join users u on u.id=ag.user_id
        join agent_call_slots s on s.agent_id=ag.id
        where m.offer_id=o.id and o.id=$1 and o.call_id=$2 and d.id=$3 and o.binding_generation=$4
          and m.leg_uuid=$5 and (m.dialog_id is null or m.dialog_id=$6) and m.discarded_at is null
          and m.adopted_at is null and m.expires_at>clock_timestamp() and o.state='pending' and o.deadline_at>clock_timestamp()
          and ${preparationAllowedSql} and c.ended_at is null
          and ag.id=$7 and u.id=$8 and u.auth_version=$9 and u.is_active and ag.availability_status='available'
          and s.state='free' and not s.reconciliation_required and d.ready and d.revoked_at is null
          and d.expires_at>clock_timestamp() and d.revision=o.desk_revision and d.binding_generation=$4
          and d.actor_auth_version=$9 and d.verified_generation=$4 and d.verified_endpoint=d.endpoint_pin
          and d.verified_at>clock_timestamp()-interval '15 seconds' returning m.offer_id`,
              [
                input.operationId,
                input.callId,
                input.deskSessionId,
                input.bindingGeneration,
                input.legUuid,
                input.dialogId,
                actor.agentId,
                actor.userId,
                actor.authVersion
              ]
            )
          ).rowCount
        );
      }
    );
  } finally {
    client.release();
  }
}

export async function activatePreparedMedia(
  pool: pg.Pool,
  actor: DeskActor,
  offerId: string,
  legUuid: string
) {
  return Boolean(
    (
      await pool.query(
        `update inbound_media_preparations m
    set activated_at=coalesce(activated_at,clock_timestamp())
    from call_offers o join inbound_connection_attempts x on x.offer_id=o.id
    join calls c on c.id=o.call_id join agents ag on ag.id=x.agent_id join users u on u.id=ag.user_id
    join agent_desk_sessions d on d.id=o.desk_session_id
    join agent_call_slots s on s.participant_id=x.participant_id
    where m.offer_id=o.id and o.id=$1 and m.leg_uuid=$2 and o.agent_id=$3 and u.id=$4 and u.auth_version=$5
      and u.is_active and m.adopted_at is not null and c.ended_at is null and o.state='accepted'
      and d.revoked_at is null and d.binding_generation=o.binding_generation and d.actor_auth_version=$5
      and d.expires_at>clock_timestamp() and s.state in ('connecting','active') and not s.reconciliation_required
      and x.deadline_at>clock_timestamp() returning m.offer_id`,
        [offerId, legUuid, actor.agentId, actor.userId, actor.authVersion]
      )
    ).rowCount
  );
}

export async function discardUnusedInboundMedia(
  pool: pg.Pool,
  config: AppConfig,
  send: SendCommand = sendFreeSwitchApiCommand
) {
  await pool.query(`
    update inbound_media_preparations m set discarded_at=clock_timestamp()
    from call_offers o join calls c on c.id=o.call_id join agent_desk_sessions d on d.id=o.desk_session_id
    left join inbound_queues q on q.id=c.inbound_queue_id
    where m.offer_id=o.id and m.adopted_at is null and m.discarded_at is null
      and (not ${preparationAllowedSql} or o.state<>'pending' or c.ended_at is not null or
        m.expires_at<=clock_timestamp() or d.revoked_at is not null)
  `);
  const { rows } = await pool.query<{ leg_uuid: string; sender_finished: boolean }>(`
    select leg_uuid, sender_finished_at is not null or
      expires_at<clock_timestamp()-interval '45 seconds' as sender_finished
    from inbound_media_preparations where discarded_at is not null and retired_at is null
  `);
  for (const { leg_uuid, sender_finished } of rows) {
    try {
      await send(config, `uuid_kill ${leg_uuid} NORMAL_CLEARING`, 500);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("-ERR No such channel")) throw error;
    }
    if (sender_finished && (await send(config, `uuid_exists ${leg_uuid}`, 500)).body.trim() === "false")
      await pool.query(
        "update inbound_media_preparations set retired_at=clock_timestamp() where leg_uuid=$1 and retired_at is null",
        [leg_uuid]
      );
  }
}
