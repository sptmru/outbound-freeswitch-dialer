import { randomUUID } from "node:crypto";
import type pg from "pg";
import { serviceInviteTiming } from "@outbound-dialer/shared";
import type { AcceptCallOfferResponse, DeskMutationRequest } from "@outbound-dialer/shared";
import { AdmissionError, type CallAdmission } from "./call-admission.js";
import { enqueueCallCommand } from "./call-executor.js";
import { requestFingerprint } from "./call-coordination-contracts.js";
import { withOfferRecipient } from "./inbound-dispatcher.js";
import type { DeskActor } from "./desk-sessions.js";
import { maxotelAssignedAgent } from "./maxotel-extensions.js";

export const inboundConnectionPolicy = Object.freeze({
  connectMs: serviceInviteTiming.connectionTimeoutMs,
  retries: 2,
  retryInitialMs: 500,
  retryMaxMs: 2000
});
export function inboundRetryDelay(attempt: number, now: number, deadline: number) {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > inboundConnectionPolicy.retries) return null;
  const ms = Math.min(
    inboundConnectionPolicy.retryMaxMs,
    inboundConnectionPolicy.retryInitialMs * 2 ** (attempt - 1)
  );
  return now + ms + inboundConnectionPolicy.connectMs <= deadline ? ms : null;
}
const route = "/agent/call-offers/:offerId/accept";

/** SQL-only winner. Every command/UUID/slot/capacity claim commits before wake.
 * Exact HTTP replay returns the original connecting identity, even after cleanup.
 */
export async function acceptInboundOffer(
  pool: pg.Pool,
  actor: DeskActor,
  offerId: string,
  input: DeskMutationRequest & { preparedLegUuid?: string },
  checkpoint?: (a: CallAdmission) => Promise<void>
): Promise<AcceptCallOfferResponse | { conflict: string }> {
  const found = (
    await pool.query("select call_id from call_offers where id=$1 and agent_id=$2 and kind='inbound'", [
      offerId,
      actor.agentId
    ])
  ).rows[0];
  if (!found) throw new AdmissionError("not_owner");
  const fingerprint = requestFingerprint("POST", route, offerId, input);
  try {
    return await withOfferRecipient(pool, actor.agentId, [found.call_id], async (a, desk) => {
      const db = a.client;
      const user = (
        await db.query("select u.* from users u join agents a on a.user_id=u.id where u.id=$1 and a.id=$2", [
          actor.userId,
          actor.agentId
        ])
      ).rows[0];
      if (!user?.is_active || user.auth_version !== actor.authVersion)
        throw new AdmissionError("session_revoked");
      const old = (
        await db.query(
          `select m.request_fingerprint,o.request->'response' as response from call_offer_accept_mutations m
      join inbound_connection_attempts x on x.offer_id=m.offer_id join call_operations o on o.id=x.operation_id
      where m.actor_user_id=$1 and m.idempotency_key=$2`,
          [actor.userId, input.idempotencyKey]
        )
      ).rows[0];
      if (old) {
        if (old.request_fingerprint !== fingerprint) throw new AdmissionError("idempotency_conflict");
        return old.response as AcceptCallOfferResponse;
      }
      // A fresh key for the same accepted offer is also a replay, never a new attempt.
      const accepted = (
        await db.query(
          `select o.request from inbound_connection_attempts x join call_operations o on o.id=x.operation_id where x.offer_id=$1`,
          [offerId]
        )
      ).rows[0];
      if (accepted) {
        const previous = accepted.request.intent;
        if (
          previous.deskSessionId !== input.deskSessionId ||
          previous.expectedRevision !== input.expectedRevision ||
          previous.bindingGeneration !== input.bindingGeneration
        )
          throw new AdmissionError("revision_conflict");
        await recordMutation();
        return accepted.request.response as AcceptCallOfferResponse;
      }
      if (a.startPaused) throw new AdmissionError("maintenance");
      if (!desk || desk.id !== input.deskSessionId || desk.actor_auth_version !== actor.authVersion)
        throw new AdmissionError("not_controller");
      const call = (
        await db.query(
          `select *,source='maxotel' or queue_deadline_at>=clock_timestamp()+$2::int*interval '1 millisecond' as budget
           from calls where id=$1`,
          [found.call_id, inboundConnectionPolicy.connectMs]
        )
      ).rows[0];
      if (
        call.maxotel_gateway &&
        (await maxotelAssignedAgent(
          db,
          call.maxotel_extension,
          call.maxotel_gateway,
          call.arrived_at.getTime()
        )) !== actor.agentId
      )
        return { conflict: "offer_closed" };
      const eligibility = {
        agentId: actor.agentId,
        userId: actor.userId,
        campaignId: call.campaign_id,
        ...input,
        inbound: true as const,
        offerId
      };
      const decision = await a.eligibility(eligibility);
      if (!decision.eligible) return { conflict: decision.reason! };
      // The common admission lock serializes Accept across separate PBX legs.
      // Keep the other offer pending until a bridge or a failed attempt is known.
      if (call.source === "maxotel" && call.maxotel_call_key) {
        const peer = (
          await db.query(
            `select agent_connected_at from calls where source='maxotel' and maxotel_call_key=$1
             and id<>$2 and (agent_connected_at is not null or (state='connecting' and ended_at is null))
             order by agent_connected_at nulls last limit 1`,
            [call.maxotel_call_key, call.id]
          )
        ).rows[0];
        if (peer) return { conflict: peer.agent_connected_at ? "offer_closed" : "call_outcome_uncertain" };
      }
      const previous = (
        await db.query(
          "select * from inbound_connection_attempts where call_id=$1 order by attempt desc limit 1",
          [call.id]
        )
      ).rows[0];
      const due =
        !previous ||
        (previous.outcome === "requeued" &&
          (await db.query("select $1::timestamptz<=clock_timestamp() as due", [previous.retry_at])).rows[0]
            .due);
      if (!call.budget || !due || (previous?.attempt ?? 0) >= 3) return { conflict: "offer_closed" };
      // Require the exact live customer channel. Dialler calls also require their waiting sender to be settled.
      const customerLeg = (
        await db.query(
          `select id from call_legs l where l.call_id=$1 and l.type='customer'
             and l.freeswitch_uuid=$1::text and l.ended_at is null
             and ($2::boolean or exists(select 1 from inbound_queue_admissions q
               join call_operations o on o.id=q.operation_id where q.call_id=$1 and o.state='succeeded'))`,
          [call.id, call.source === "maxotel"]
        )
      ).rows[0];
      if (!customerLeg) return { conflict: "coordination_unavailable" };
      const prepared =
        input.preparedLegUuid &&
        ((call.source === "maxotel" && call.state === "received") ||
          (
            await db.query("select 1 from inbound_queues where id=$1 and prepare_media_enabled for share", [
              call.inbound_queue_id
            ])
          ).rowCount)
          ? (
              await db.query(
                `update inbound_media_preparations set adopted_at=clock_timestamp()
            where offer_id=$1 and ready_at is not null and dialog_id is not null and discarded_at is null
              and adopted_at is null and leg_uuid=$2 and expires_at>clock_timestamp() returning leg_uuid`,
                [offerId, input.preparedLegUuid]
              )
            ).rows[0]
          : undefined;
      const participantId = randomUUID(),
        agentUuid = prepared?.leg_uuid ?? randomUUID(),
        operationId = randomUUID(),
        bridgeId = randomUUID(),
        guardId = randomUUID();
      await db.query(
        "insert into call_participants(id,call_id,role,agent_id,joined_at) values($1,$2,'agent',$3,clock_timestamp())",
        [participantId, call.id, actor.agentId]
      );
      const slot = await a.reserve(eligibility, call.id, participantId);
      await a.transition(slot, "connecting");
      const leg = (
        await db.query(
          `insert into call_legs(call_id,type,participant_id,freeswitch_uuid,sip_uri,state,answered_at)
           values($1,'agent',$2,$3,$4,case when $5::bool then 'answered' else 'created' end,
           case when $5::bool then clock_timestamp() end) returning id`,
          [call.id, participantId, agentUuid, desk.verified_endpoint, Boolean(prepared)]
        )
      ).rows[0].id;
      const response: AcceptCallOfferResponse = {
        status: "connecting",
        revision: desk.revision,
        callId: call.id,
        operationId,
        offerId,
        ...(prepared ? { preparedLegUuid: agentUuid } : {})
      };
      const deadline = (
        await db.query("select clock_timestamp()+$1::int*interval '1 millisecond' as at", [
          inboundConnectionPolicy.connectMs
        ])
      ).rows[0].at;
      const request = {
        inboundConnection: true,
        ...(call.source === "maxotel" ? { maxotel: true } : {}),
        rootOperationId: operationId,
        participantId,
        agentUuid,
        slot,
        endpoint: desk.verified_endpoint,
        sipUsername: desk.sip_username,
        actorUserId: actor.userId,
        actorAuthVersion: actor.authVersion,
        intent: input,
        response
      };
      for (const [id, kind, action, parent, target] of [
        [operationId, "originate", "originate", null, agentUuid],
        [bridgeId, "bridge", "bridge", operationId, call.id],
        [guardId, "play_audio", "cancel_guard", bridgeId, call.id]
      ] as const)
        await enqueueCallCommand(a, {
          id,
          callId: call.id,
          scope: `inbound-connection:${offerId}`,
          key: action,
          fingerprint,
          kind,
          generation: slot.generation,
          commandUuid: randomUUID(),
          targetUuid: target,
          request: { ...request, connectionAction: action, dependsOn: parent },
          deadline
        });
      await db.query(
        "insert into inbound_connection_attempts(offer_id,call_id,agent_id,attempt,participant_id,operation_id,bridge_operation_id,guard_operation_id,deadline_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [
          offerId,
          call.id,
          actor.agentId,
          (previous?.attempt ?? 0) + 1,
          participantId,
          operationId,
          bridgeId,
          guardId,
          deadline
        ]
      );
      await recordMutation();
      await db.query(
        "update call_offers set state='accepted',reason='user_accepted',closed_at=clock_timestamp() where id=$1",
        [offerId]
      );
      await db.query(
        `with stamp as materialized(select clock_timestamp() at)
        update call_offers set state=case when deadline_at<=stamp.at then 'expired' else 'canceled' end,
          reason=case when deadline_at<=stamp.at then 'deadline_elapsed' else 'winner_accepted' end,
          closed_at=stamp.at from stamp where call_id=$1 and kind='inbound' and state='pending'`,
        [call.id]
      );
      await db.query(
        "update calls set state='connecting',agent_id=$2,updated_at=clock_timestamp() where id=$1",
        [call.id, actor.agentId]
      );
      await db.query("update agents set status='in_call',wrap_up_until=null where id=$1", [actor.agentId]);
      await a.capacity.claim({
        kind: "browser",
        callId: call.id,
        agentId: actor.agentId,
        operationId,
        generation: slot.generation,
        callLegId: leg
      });
      if (call.source === "maxotel")
        await a.capacity.claim({
          kind: "maxotel",
          callId: call.id,
          operationId: bridgeId,
          generation: slot.generation,
          callLegId: customerLeg.id
        });
      await db.query(
        "insert into call_events(call_id,agent_id,event_type,state,raw_json) values($1,$2,'inbound_offer_accepted','connecting',$3)",
        [call.id, actor.agentId, response]
      );
      await checkpoint?.(a);
      return response;
      async function recordMutation() {
        await db.query(
          "insert into call_offer_accept_mutations(actor_user_id,idempotency_key,offer_id,request_fingerprint) values($1,$2,$3,$4)",
          [actor.userId, input.idempotencyKey, offerId, fingerprint]
        );
      }
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      ["55P03", "57014"].includes(String(error.code))
    )
      return { conflict: "coordination_unavailable" };
    throw error;
  }
}
