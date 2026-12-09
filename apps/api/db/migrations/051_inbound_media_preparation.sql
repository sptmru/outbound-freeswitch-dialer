create table inbound_media_preparations (
  offer_id uuid primary key references call_offers(id) on delete cascade,
  leg_uuid uuid not null unique,
  dialog_id text,
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  sender_finished_at timestamptz,
  ready_at timestamptz,
  adopted_at timestamptz,
  activated_at timestamptz,
  discarded_at timestamptz,
  retired_at timestamptz,
  check (not (adopted_at is not null and discarded_at is not null)),
  check (activated_at is null or adopted_at is not null),
  check (retired_at is null or discarded_at is not null)
);

-- A single speculative switch channel across all recipients in the pilot.
create unique index inbound_media_preparation_open_idx
  on inbound_media_preparations ((true))
  where adopted_at is null and retired_at is null;
