-- Fixed C03 operation on the retained customer. No originate or caller capture.
local api = freeswitch.API()
local uuid = session:get_uuid()
local operation, deadline, audio = argv[1], tonumber(argv[2]), argv[3]
local flowDeadline = tonumber(argv[4]) or deadline
local voicemail = argv[5] == "voicemail"
local commandJob, commandCore = session:getVariable("outbound_dialer_command_job"), session:getVariable("outbound_dialer_command_core")
local function receipt(state)
  if not commandJob then return true end
  return api:execute("lua", freeswitch.getGlobalVariable("conf_dir") .. "/scripts/outbound-command.lua producer " .. commandCore .. " " .. commandJob .. " " .. operation .. " " .. state):match("^%+OK") ~= nil
end
if session:getVariable("outbound_dialer_ingress_durable") ~= "true" or
   not deadline or flowDeadline < deadline or deadline <= os.time() then
  session:hangup("ALLOTTED_TIMEOUT")
  return
end
-- A duplicate transfer must never replay audio on this channel.
local key = "outbound_dialer_fallback_" .. operation
if session:getVariable(key) then return end
if not receipt("started") then session:hangup("NORMAL_TEMPORARY_FAILURE"); return end
session:setVariable(key, "started")
local function event(kind)
  session:execute("event", "Event-Name=CUSTOM,Event-Subclass=outbound_dialer::inbound_fallback_" .. kind .. ",Outbound-Dialer-Call-ID=" .. uuid .. ",Outbound-Dialer-Operation-ID=" .. operation)
end
api:execute("sched_del", uuid)
session:execute("sched_hangup", tostring(deadline) .. " ALLOTTED_TIMEOUT")
session:setVariable("playback_terminators", "none")
if not session:ready() then return end
if voicemail then
  local function finish(outcome)
    local recorded = outcome == "recorded"
    receipt(recorded and "completed" or "failed")
    -- This event must also survive caller BYE during recording.
    local result = freeswitch.Event("CUSTOM", "outbound_dialer::inbound_fallback_" .. (recorded and "completed" or "failed"))
    result:addHeader("Unique-ID", uuid)
    result:addHeader("Outbound-Dialer-Call-ID", uuid)
    result:addHeader("Outbound-Dialer-Operation-ID", operation)
    result:addHeader("Outbound-Dialer-Voicemail-Outcome", outcome)
    result:fire()
    if session:ready() then session:hangup("NORMAL_CLEARING") end
  end
  session:answer()
  session:execute("playback", "tone_stream://%(500,0,1000)")
  if not session:ready() then finish("no_message"); return end
  local remaining = deadline - os.time()
  if remaining < 1 then finish("no_message"); return end
  local temporary = audio .. ".partial.wav"
  session:recordFile(temporary, remaining, 0, 0)
  local milliseconds = tonumber(session:getVariable("record_ms"))
  if milliseconds and milliseconds >= 1000 and os.rename(temporary, audio) then
    finish("recorded")
  else
    os.remove(temporary)
    finish(milliseconds and milliseconds < 1000 and "no_message" or "failed")
  end
  return
end
event("started")
session:execute("playback", audio)
if not session:ready() then receipt("failed"); return end
local response = session:getVariable("current_application_response")
local parkDeadline = deadline
if response == "FILE PLAYED" then
  if deadline <= os.time() then
    receipt("failed")
    session:hangup("ALLOTTED_TIMEOUT")
    return
  end
  -- The step is complete. Between steps, leave only the original flow bound.
  if flowDeadline > deadline then
    api:execute("sched_del", uuid)
    session:execute("sched_hangup", tostring(flowDeadline) .. " ALLOTTED_TIMEOUT")
    parkDeadline = flowDeadline
  end
  if not receipt("completed") then session:hangup("NORMAL_TEMPORARY_FAILURE"); return end
  session:setVariable(key, "completed")
  event("completed")
else
  if not receipt("failed") then session:hangup("NORMAL_TEMPORARY_FAILURE"); return end
  session:setVariable(key, "failed")
  event("failed")
end
-- A later committed step transfers this leg; absent workers remain bounded.
session:setVariable("park_timeout", tostring(math.max(1, parkDeadline-os.time())) .. ":ALLOTTED_TIMEOUT")
session:execute("park")
