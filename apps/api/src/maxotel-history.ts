import type pg from "pg";
import { decodeFreeSwitchHeader } from "./call-observability.js";

// c and o are the losing call and its offer. A bridge after a real
// deadline must not turn an earlier unanswered attempt into a pickup.
export const maxotelAnsweredElsewhereSql = `exists(
  select 1 from calls winner
  where winner.source='maxotel' and winner.maxotel_call_key=c.maxotel_call_key
    and winner.id<>c.id and winner.agent_id<>o.agent_id
    and winner.agent_connected_at<=o.deadline_at
)`;

export async function finalizeMaxotelOffer(
  db: pg.PoolClient,
  call: pg.QueryResultRow,
  at: Date,
  event: string,
  headers: Record<string, string>
) {
  const offer = (
    await db.query(
      `select o.agent_id,o.state,o.reason,${maxotelAnsweredElsewhereSql} as answered_elsewhere
       from call_offers o join calls c on c.id=o.call_id where o.call_id=$1 and o.kind='inbound'`,
      [call.id]
    )
  ).rows[0];
  const canceled =
    headers["hangup-cause"] === "ORIGINATOR_CANCEL" ||
    headers["variable_sip_hangup_disposition"] === "recv_cancel";
  const completed = Boolean(call.agent_connected_at);
  let outcome = "canceled";
  let reason = "offer_withdrawn";
  if (completed) {
    outcome = "answered";
    if (event === "INGRESS_ABSENT") reason = "channel_absent_on_recovery";
    else if (headers["variable_sip_hangup_disposition"] === "recv_bye") reason = "customer_hung_up";
    else {
      const agentEnd = (
        await db.query(
          `select 1 from call_operations o join call_execution_attempts a on a.operation_id=o.id
         where o.call_id=$1 and o.target_uuid=$1 and o.request->>'controlAction'='end'
         union all
         select 1 from call_events where call_id=$1 and agent_leg_uuid is not null
           and raw_json->>'disposition'='recv_bye' limit 1`,
          [call.id]
        )
      ).rowCount;
      reason = agentEnd ? "agent_hung_up" : "call_ended";
    }
  } else if (
    offer.reason === "answered_elsewhere" ||
    // A SIP 200 Reason on the exact received CANCEL reports pickup elsewhere
    // even when the PBX forks into dialogs with independent Call-IDs.
    (headers["variable_sip_hangup_disposition"] === "recv_cancel" &&
      /^SIP\s*;\s*cause\s*=\s*200\s*(?:;|$)/i.test(
        decodeFreeSwitchHeader(headers["variable_sip_reason"] ?? "")
      )) ||
    (offer.answered_elsewhere && (canceled || offer.state === "pending" || offer.state === "expired"))
  ) {
    outcome = "answered_elsewhere";
    reason = "answered_elsewhere";
  } else if (canceled) {
    reason = "pbx_canceled";
  } else if (offer.reason === "user_ignored") {
    outcome = "ignored";
    reason = "user_ignored";
  } else if (
    offer.state === "expired" ||
    (offer.state === "pending" && headers["hangup-cause"] === "ALLOTTED_TIMEOUT")
  ) {
    outcome = "not_answered";
    reason = "offer_expired";
  } else if (offer.state === "accepted" || (event === "INGRESS_ABSENT" && offer.state === "pending")) {
    outcome = "failed";
    reason = event === "INGRESS_ABSENT" ? "channel_absent_on_recovery" : "connection_failed";
  } else if (offer.reason) reason = offer.reason;

  await db.query(
    `update calls set state=$2,outcome=$3,ended_at=greatest(arrived_at,$4),agent_id=$5,
       inbound_end_reason=$6,terminal_event_name=$7,terminal_source='maxotel_customer',
       terminal_persisted_at=clock_timestamp(),updated_at=clock_timestamp()
       where id=$1 and ended_at is null`,
    [
      call.id,
      outcome === "failed" ? "failed" : completed || outcome === "not_answered" ? "completed" : "canceled",
      outcome,
      at,
      offer.agent_id,
      reason,
      event
    ]
  );
  await db.query(
    `update call_offers set state=$2,reason=$3,closed_at=clock_timestamp() where call_id=$1 and state='pending'`,
    [
      call.id,
      outcome === "not_answered" ? "expired" : "canceled",
      outcome === "not_answered" ? "deadline_elapsed" : reason
    ]
  );
}
