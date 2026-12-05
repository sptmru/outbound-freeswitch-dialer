alter table inbound_queues add column early_media_enabled boolean not null default false;

drop trigger inbound_queues_fs_changed on inbound_queues;
create trigger inbound_queues_fs_changed after insert or delete or update of campaign_id,name,waiting_audio_id,no_answer_flow_version_id,
  offer_timeout_ms,queue_timeout_ms,connect_timeout_ms,transfer_timeout_ms,max_waiting_calls,overflow_policy,overflow_flow_version_id,
  early_media_enabled on inbound_queues
for each statement execute function inbound_fs_configuration_changed();
