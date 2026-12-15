import type pg from "pg";

export async function finalizeMaxotelOffer(
  db: pg.PoolClient,
  call: pg.QueryResultRow,
  at: Date,
  event: string,
  headers: Record<string, string>
) {
  const offer = (
    await db.query("select agent_id,state,reason from call_offers where call_id=$1 and kind='inbound'", [
      call.id
    ])
  ).rows[0];
  const canceled =
    headers["hangup-cause"] === "ORIGINATOR_CANCEL" ||
    headers["variable_sip_hangup_disposition"] === "recv_cancel";
  const completed = Boolean(call.agent_connected_at);
  const elsewhere =
    !completed &&
    canceled &&
    call.maxotel_call_key &&
    Boolean(
      (
        await db.query(
          `select 1 from calls where source='maxotel' and maxotel_call_key=$1
      and id<>$2 and agent_id<>$3 and agent_connected_at is not null limit 1`,
          [call.maxotel_call_key, call.id, offer.agent_id]
        )
      ).rowCount
    );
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
  } else if (elsewhere) {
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
