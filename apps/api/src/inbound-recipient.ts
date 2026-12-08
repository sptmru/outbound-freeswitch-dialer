// The ingress evidence is immutable for the life of the call, including requeue.
// A missing mode (or legacy evidence) retains campaign-scoped routing.
export function inboundRecipientSql(deskCampaign: string) {
  return `(c.campaign_id=${deskCampaign} or e.route_snapshot #>> '{configuration,routing_mode}'='all_available_agents')`;
}

export function waitingInboundSql(agent: string, deskCampaign: string) {
  return `c.direction='inbound' and ${inboundRecipientSql(deskCampaign)}
    and c.state='queued' and c.ended_at is null and c.queue_exited_at is null and c.fallback_started_at is null
    and c.queue_deadline_at>clock_timestamp()
    and not exists(select 1 from call_offer_exclusions x where x.call_id=c.id and x.agent_id=${agent})
    and not exists(select 1 from call_offers o where o.call_id=c.id and o.agent_id=${agent}
      and o.kind='inbound' and o.state='pending' and o.deadline_at<=clock_timestamp())`;
}
