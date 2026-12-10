-- A voicemail is a bounded terminal action on the retained customer leg.
create or replace function inbound_flow_actions_valid(actions jsonb, budget integer) returns boolean
language plpgsql immutable strict as $$
declare
  action jsonb;
  kind text;
  duration numeric;
  total numeric := 0;
  plays integer := 0;
  forwards integer := 0;
  position integer := 0;
begin
  if jsonb_typeof(actions) <> 'array' then return false; end if;
  if jsonb_array_length(actions) not between 1 and 3 then return false; end if;
  for action in select value from jsonb_array_elements(actions) loop
    position := position + 1;
    if jsonb_typeof(action) <> 'object' then return false; end if;
    kind := action->>'type';
    if kind = 'hangup' then
      if action <> '{"type":"hangup"}'::jsonb or position <> jsonb_array_length(actions) then return false; end if;
    elsif kind in ('play_audio', 'forward_external', 'voicemail') then
      if jsonb_typeof(action->'timeoutMs') is distinct from 'number' then return false; end if;
      duration := (action->>'timeoutMs')::numeric;
      if duration <> trunc(duration) then return false; end if;
      total := total + duration;
      if kind = 'play_audio' then
        plays := plays + 1;
        if duration not between 1000 and 60000 or
          jsonb_typeof(action->'recordingId') is distinct from 'string' or
          (action->>'recordingId') !~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' or
          action - array['type','recordingId','timeoutMs'] <> '{}'::jsonb then return false; end if;
      elsif kind = 'forward_external' then
        forwards := forwards + 1;
        if duration not between 5000 and 30000 or
          jsonb_typeof(action->'target') is distinct from 'string' or
          (action->>'target') !~ '^\+[1-9][0-9]{6,14}$' or
          action - array['type','target','timeoutMs'] <> '{}'::jsonb then return false; end if;
      else
        if position <> jsonb_array_length(actions) or duration not between 5000 and 120000 or
          action - array['type','timeoutMs'] <> '{}'::jsonb then return false; end if;
      end if;
    else return false;
    end if;
  end loop;
  return plays <= 2 and forwards <= 1 and total <= budget;
end;
$$;

alter table call_operations drop constraint call_operations_command_kind_check;
alter table call_operations add constraint call_operations_command_kind_check check(command_kind in
  ('originate','bridge','rebridge','play_audio','hangup','release_agent','forward_external','send_dtmf','record_voicemail'));
