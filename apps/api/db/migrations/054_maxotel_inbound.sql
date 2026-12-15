alter table calls
  add column source text not null default 'dialler',
  add column maxotel_extension text,
  add column maxotel_dialog_key text,
  add column maxotel_call_key text,
  add column maxotel_queue_name text,
  drop constraint calls_inbound_identity_check,
  add constraint calls_inbound_identity_check check(
    (source='dialler' and maxotel_extension is null and maxotel_dialog_key is null
      and maxotel_call_key is null and maxotel_queue_name is null and
      (direction<>'inbound' or
        (campaign_id is not null and inbound_queue_id is not null and original_did is not null
          and calling_number is not null and called_number is not null and arrived_at is not null
          and queue_deadline_at is not null)))
    or (source='maxotel' and direction='inbound' and maxotel_extension is not null
      and maxotel_dialog_key is not null and campaign_id is null and inbound_queue_id is null
      and queue_deadline_at is null and calling_number is not null and arrived_at is not null)
  );

create unique index calls_maxotel_dialog_idx on calls(maxotel_extension,maxotel_dialog_key)
  where source='maxotel';
create index calls_maxotel_call_idx on calls(maxotel_call_key)
  where source='maxotel' and maxotel_call_key is not null;
create index calls_maxotel_pending_idx on calls(id)
  where source='maxotel' and ended_at is null and state in ('received','connecting');

alter table calls drop constraint if exists calls_outcome_valid;
alter table calls add constraint calls_outcome_valid check (outcome is null or outcome in (
  'answered','not_answered','busy','failed','voicemail_detected','voicemail_dropped',
  'agent_canceled','customer_hung_up','suppressed'
) or (source='maxotel' and outcome in ('canceled','ignored','answered_elsewhere'))) not valid;

create function preserve_maxotel_call_origin() returns trigger language plpgsql as $$
begin
  if row(new.source,new.maxotel_extension,new.maxotel_dialog_key,new.maxotel_call_key,new.maxotel_queue_name)
    is distinct from row(old.source,old.maxotel_extension,old.maxotel_dialog_key,old.maxotel_call_key,old.maxotel_queue_name) then
    raise exception 'Call source is immutable' using errcode='23514';
  end if;
  return new;
end $$;
create trigger calls_preserve_maxotel_origin before update on calls
  for each row execute function preserve_maxotel_call_origin();

-- Covers terminal ESL evidence that wins the race against an earlier live probe.
-- The ingress worker retains these receipts past its bounded admission window.
create table maxotel_terminal_receipts (
  leg_uuid uuid primary key,
  observed_at timestamptz not null default clock_timestamp()
);
create index maxotel_terminal_receipts_observed_idx on maxotel_terminal_receipts(observed_at);
