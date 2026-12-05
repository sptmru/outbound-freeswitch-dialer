-- Reached only by the C03 fixed waiting operation, after queue/capacity COMMIT.
local api = freeswitch.API()
local uuid = session:get_uuid()
local operation = argv[1]
local commandJob, commandCore = session:getVariable("outbound_dialer_command_job"), session:getVariable("outbound_dialer_command_core")
local deadline = tonumber(argv[2])
local audio = argv[3]
local fallback = tonumber(argv[4]) or 0
if fallback < 0 or fallback > 183 then session:hangup("NORMAL_TEMPORARY_FAILURE"); return end
local receipt = api:execute("curl", "http://127.0.0.1:18093/admission connect-timeout 1 timeout 1 post uuid=" .. uuid)
if session:getVariable("outbound_dialer_ingress_durable") ~= "true" or
   receipt ~= "admitted:" .. operation or not deadline or deadline <= os.time() then
  session:hangup("NORMAL_TEMPORARY_FAILURE")
  return
end
-- Acceptance still uses the original DB deadline. Configured fallback gets a
-- separate bounded native guard, even if the coordinator is unavailable.
local guard = deadline + fallback
api:execute("sched_del", uuid)
api:execute("uuid_limit_release", uuid .. " hash outbound_dialer pre_admission")
session:setVariable("park_timeout", tostring(math.max(1, guard - os.time())))
session:execute("sched_hangup", tostring(guard) .. " ALLOTTED_TIMEOUT")
session:setVariable("outbound_dialer_call_id", uuid)
session:setVariable("outbound_dialer_wait_operation", operation)
if not session:ready() then return end
if argv[5] == "early" then
  session:execute("pre_answer")
else
  session:answer()
end
if not session:ready() then return end
if commandJob and not api:execute("lua", freeswitch.getGlobalVariable("conf_dir") .. "/scripts/outbound-command.lua producer " .. commandCore .. " " .. commandJob .. " " .. operation .. " started"):match("^%+OK") then session:hangup("NORMAL_TEMPORARY_FAILURE"); return end
session:execute("event", "Event-Name=CUSTOM,Event-Subclass=outbound_dialer::inbound_waiting_started,Outbound-Dialer-Call-ID=" .. uuid .. ",Outbound-Dialer-Operation-ID=" .. operation .. ",Outbound-Dialer-Customer-Leg-UUID=" .. uuid)
session:setVariable("playback_terminators", "none")
if audio == "tone" then audio = "tone_stream://%(400,200,400,450);%(400,2000,400,450)" end
session:execute("endless_playback", audio)
