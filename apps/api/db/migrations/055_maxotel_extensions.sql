create table maxotel_extensions (
  id uuid primary key default gen_random_uuid(),
  extension text not null unique check (extension ~ '^[0-9]{1,12}$'),
  agent_id uuid unique references agents(id) on delete set null,
  sip_username text not null unique,
  sip_password_encrypted text,
  enabled boolean not null default true,
  gateway_token uuid not null default gen_random_uuid(),
  revision integer not null default 1,
  binding_changed_at timestamptz not null default clock_timestamp(),
  deleted_at timestamptz,
  applied_revision integer,
  apply_state text not null default 'pending' check (apply_state in ('pending','deferred','applied','error')),
  registration_state text not null default 'unknown' check (registration_state in ('unknown','unregistered','registered')),
  checked_at timestamptz,
  diagnostic text,
  check (enabled = false or agent_id is not null),
  check ((deleted_at is null) = (sip_password_encrypted is not null)),
  check (sip_password_encrypted is null or sip_password_encrypted like 'v2.%')
);

create table maxotel_extension_audit (
  id bigint generated always as identity primary key,
  actor_user_id uuid references users(id) on delete set null,
  occurred_at timestamptz not null default clock_timestamp(),
  operation text not null,
  extension_id uuid not null,
  extension text not null,
  previous_agent_id uuid,
  agent_id uuid,
  revision integer not null,
  result text not null
);

create table maxotel_extension_mutations (
  actor_user_id uuid not null references users(id) on delete cascade,
  idempotency_key uuid not null,
  fingerprint text not null,
  extension_id uuid not null,
  revision integer not null,
  primary key (actor_user_id, idempotency_key)
);

create table maxotel_legacy_import (
  singleton boolean primary key default true check (singleton),
  extension_count integer not null,
  imported_at timestamptz not null default clock_timestamp()
);

alter table calls add column maxotel_gateway text;
alter table calls add constraint calls_maxotel_gateway_check check (
  maxotel_gateway is null or (
    source='maxotel' and maxotel_gateway ~ '^maxotel-[0-9]{1,12}-[a-f0-9]{32}$'
    and split_part(maxotel_gateway,'-',2)=maxotel_extension
  )
);
create index calls_maxotel_open_extension_idx on calls (maxotel_extension)
  where source='maxotel' and ended_at is null;

create or replace function preserve_maxotel_call_origin() returns trigger language plpgsql as $$
begin
  if row(new.source,new.maxotel_extension,new.maxotel_dialog_key,new.maxotel_call_key,new.maxotel_queue_name,new.maxotel_gateway)
    is distinct from row(old.source,old.maxotel_extension,old.maxotel_dialog_key,old.maxotel_call_key,old.maxotel_queue_name,old.maxotel_gateway) then
    raise exception 'Call source is immutable' using errcode='23514';
  end if;
  return new;
end $$;

create function disable_maxotel_for_unavailable_user() returns trigger language plpgsql as $$
begin
  if new.is_active and new.role='agent' then return new; end if;
  with disabled as (
    update maxotel_extensions m set enabled=false,revision=revision+1,apply_state='pending',
      registration_state='unknown',diagnostic=null,checked_at=null
    from agents a where m.agent_id=a.id and a.user_id=new.id and m.enabled
    returning m.*
  )
  insert into maxotel_extension_audit(operation,extension_id,extension,previous_agent_id,agent_id,revision,result)
    select 'agent_unavailable',id,extension,agent_id,agent_id,revision,'pending' from disabled;
  return new;
end $$;

create trigger disable_maxotel_for_unavailable_user after update of is_active,role on users
  for each row execute function disable_maxotel_for_unavailable_user();

create function unassign_deleted_maxotel_agent() returns trigger language plpgsql as $$
begin
  if old.agent_id is not null and new.agent_id is null and new.deleted_at is null then
    new.enabled := false;
    new.revision := old.revision+1;
    new.apply_state := 'pending';
    new.registration_state := 'unknown';
    new.checked_at := null;
    new.diagnostic := null;
    insert into maxotel_extension_audit(operation,extension_id,extension,previous_agent_id,revision,result)
      values ('agent_removed',old.id,old.extension,old.agent_id,new.revision,'pending');
  end if;
  return new;
end $$;

create trigger unassign_deleted_maxotel_agent before update of agent_id on maxotel_extensions
  for each row execute function unassign_deleted_maxotel_agent();
