local gateway = session:getVariable("sip_gateway") or ""
local request_user = session:getVariable("sip_req_user") or ""
local source = session:getVariable("sip_network_ip") or ""
local extension, token = gateway:match("^maxotel%-(%d+)%-([a-f0-9]+)$")
local valid_gateway = gateway:match("^maxotel%-%d+$") or
  (extension and #extension <= 12 and #token == 32)
if not valid_gateway or request_user ~= "gw+" .. gateway
   or not source:match("^[%x%.:]+$") then
  session:hangup("CALL_REJECTED")
  return
end

local api = freeswitch.API()
for cidr in (os.getenv("MAXOTEL_TRUSTED_CIDRS") or ""):gmatch("[^,]+") do
  if cidr:match("^[%x%.:]+/[1-9]%d*$") and api:execute("acl", source .. " " .. cidr) == "true" then
    session:setVariable("hangup_after_bridge", "true")
    session:setVariable("outbound_dialer_call_id", session:get_uuid())
    session:setVariable("outbound_dialer_maxotel_ingress", "true")
    session:execute("sched_hangup", "+40 ALLOTTED_TIMEOUT")
    session:execute("park")
    return
  end
end
session:hangup("CALL_REJECTED")
