import type pg from "pg";
import type { AgentHistoryResponse, AgentRecentCall, CallOutcome } from "@outbound-dialer/shared";

// Resolve ownership from the session, including previous agents on a transfer.
// Limit the desk query before aggregating intervals. It runs on every desk refresh.
const ownership = `from agents a
  cross join lateral (
    select id from calls where agent_id=a.id
    union
    select call_id from call_participants where role='agent' and agent_id=a.id
  ) owned
  join calls c on c.id=owned.id
  where a.user_id=$1`;
const finished = `c.state in ('completed','failed','canceled','agent_released')`;

const personalCalls = `select c.id, c.direction, c.created_at as "createdAt",
  case when c.direction='inbound' then coalesce(nullif(c.calling_number,''),'Unknown caller')
    else c.destination_number end as "phoneNumber",
  coalesce(ct.display_name,case when c.direction='inbound' then 'Incoming call' else 'Manual dial' end) as "leadName",
  c.outcome, case when ${finished} then c.state else 'agent_released' end as state,
  case when c.direction='inbound' and c.queue_exited_at is not null and c.arrived_at is not null
    then floor(greatest(0,extract(epoch from c.queue_exited_at-c.arrived_at)))::int end as "waitSeconds",
  coalesce(m.first_join,c.created_at) as my_start,
  coalesce(m.last_exit,c.agent_released_at,c.ended_at) as my_end,
  case when m.native then
    (select floor(sum(extract(epoch from upper(span)-lower(span))))::int from unnest(m.spans) span)
    when c.direction='outbound' and c.answered_at is not null
      and least(c.agent_released_at,c.ended_at) >= c.answered_at
    then floor(extract(epoch from least(c.agent_released_at,c.ended_at)-c.answered_at))::int
  end as "talkSeconds"
  from mine c left join contacts ct on ct.id=c.contact_id
  cross join lateral (
    select bool_or(origin='native') as native,
      min(coalesce(joined_at,c.created_at)) as first_join,
      case when bool_and(left_at is not null) then least(max(left_at),c.ended_at) end as last_exit,
      range_agg(tstzrange(connected_at,least(left_at,c.ended_at),'[)'))
        filter(where connected_at is not null and left_at is not null and connected_at<least(left_at,c.ended_at)) as spans
    from call_participants where call_id=c.id and role='agent' and agent_id=c.my_agent
  ) m`;

export async function getAgentRecentCalls(pool: pg.Pool, userId: string): Promise<AgentRecentCall[]> {
  const result = await pool.query<Omit<AgentRecentCall, "createdAt"> & { createdAt: Date }>(
    `
    with mine as (select c.*,a.id as my_agent ${ownership} and ${finished}
      order by c.created_at desc,c.id desc limit 5)
    select id,direction,my_start as "createdAt","phoneNumber","leadName",outcome,state,"talkSeconds"
    from (${personalCalls}) recent order by "createdAt" desc,id desc`,
    [userId]
  );
  return result.rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

export async function getAgentHistory(
  pool: pg.Pool,
  userId: string,
  query: {
    from?: string;
    to?: string;
    page: number;
    pageSize: number;
    direction?: "inbound" | "outbound";
    outcome?: CallOutcome;
  }
): Promise<AgentHistoryResponse> {
  // Sequence all calls first, including ongoing calls. A filter must never stretch a gap.
  const result = await pool.query(
    `
    with dates as (select coalesce($2::date,current_date) as first_day,coalesce($3::date,current_date) as last_day),
    mine as (select c.*,a.id as my_agent ${ownership}
      and c.created_at < (select last_day+1 from dates)
      and (c.created_at >= (select first_day from dates) or c.ended_at is null or c.ended_at >= (select first_day from dates))),
    personal as (${personalCalls}),
    sequenced as (select *,lead(my_start) over(order by my_start,id) as next_start from personal),
    filtered as (
      select id,direction,my_start as "createdAt","phoneNumber","leadName",outcome,state,"talkSeconds","waitSeconds",
        case when next_start::date=my_end::date and next_start>=my_end
          then floor(extract(epoch from next_start-my_end))::int end as "estimatedAcwSeconds"
      from sequenced,dates where my_start >= first_day and my_start < last_day+1
        and my_end is not null and ($4::text is null or direction=$4) and ($5::text is null or outcome=$5)
    ), page as (select * from filtered order by "createdAt" desc,id desc limit $6 offset $7)
    select first_day::text as "from",last_day::text as "to",current_setting('TimeZone') as "timeZone",
      coalesce((select json_agg(page order by "createdAt" desc,id desc) from page),'[]') as items,
      (select json_build_object('total',count(*),'inbound',count(*) filter(where direction='inbound'),
        'outbound',count(*) filter(where direction='outbound'),'averageWaitSeconds',round(avg("waitSeconds")),
        'totalTalkSeconds',coalesce(sum("talkSeconds"),0),'averageTalkSeconds',round(avg("talkSeconds")),
        'totalEstimatedAcwSeconds',sum("estimatedAcwSeconds")) from filtered) as summary
    from dates`,
    [
      userId,
      query.from,
      query.to,
      query.direction,
      query.outcome,
      query.pageSize,
      (query.page - 1) * query.pageSize
    ]
  );
  return { ...result.rows[0], page: query.page, pageSize: query.pageSize };
}
