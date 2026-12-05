// Each target must be an unambiguous pair. An old agent leg can still exist
// while transfer cleanup runs, even though it no longer belongs to the owner.
export const supervisorTargetJoin = `
  left join lateral (
    select min(l.freeswitch_uuid) filter (where l.type='agent') as agent_leg_uuid,
           min(l.freeswitch_uuid) filter (where l.type='customer') as customer_leg_uuid
    from call_legs l left join call_participants p on p.id=l.participant_id
    where l.call_id=calls.id and l.ended_at is null and l.freeswitch_uuid is not null
      and l.type in ('agent','customer')
      and ((l.participant_id is null and calls.direction='outbound') or
        (p.left_at is null and (p.role='customer' or (p.role='agent' and p.agent_id=calls.agent_id))))
    having count(*) filter (where l.type='agent')=1
       and count(*) filter (where l.type='customer')=1
  ) target on true`;

export const supervisableCall = `
  calls.ended_at is null and calls.agent_released_at is null
  and calls.state in ('bridged','agent_connected','voicemail_signal_detected')
  and not exists(select 1 from call_transfers t where t.call_id=calls.id and t.closed_at is null)`;
