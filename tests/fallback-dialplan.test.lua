local script = "infra/freeswitch/templates/inbound/outbound-fallback.lua"

local function run(caller_bye, flow_deadline)
  local trace = {}
  local now, deadline = 100, 110
  local live = true
  local vars = {
    outbound_dialer_ingress_durable = "true",
    outbound_dialer_command_job = "job",
    outbound_dialer_command_core = "core"
  }
  local api = {
    execute = function(_, command, data)
      if command == "lua" then
        trace[#trace + 1] = "receipt:" .. data:match(" (%w+)$")
      else
        trace[#trace + 1] = command .. ":" .. data
      end
      return "+OK"
    end
  }
  local session = {
    get_uuid = function() return "customer" end,
    getVariable = function(_, key) return vars[key] end,
    setVariable = function(_, key, value) vars[key] = value end,
    ready = function() return live end,
    hangup = function(_, cause) error("unexpected hangup: " .. cause) end,
    execute = function(_, application, data)
      if application == "event" then
        trace[#trace + 1] = "event:" .. data:match("inbound_fallback_(%w+),")
      elseif application == "playback" then
        trace[#trace + 1] = "playback:" .. data
        now = now + 2
        live = not caller_bye
        vars.current_application_response = "FILE PLAYED"
      elseif application == "park" then
        trace[#trace + 1] = "park:" .. vars.park_timeout
      else
        trace[#trace + 1] = application .. ":" .. data
      end
    end
  }
  local environment = setmetatable({
    freeswitch = { API = function() return api end, getGlobalVariable = function() return "/conf" end },
    argv = { "operation", tostring(deadline), "/audio.wav", flow_deadline },
    os = { time = function() return now end },
    session = session
  }, { __index = _G })
  assert(loadfile(script, "t", environment))()
  return table.concat(trace, "\n")
end

local playback = table.concat({
  "receipt:started", "sched_del:customer", "sched_hangup:110 ALLOTTED_TIMEOUT",
  "event:started", "playback:/audio.wav"
}, "\n")
assert(run(false) == playback .. "\nreceipt:completed\nevent:completed\npark:8:ALLOTTED_TIMEOUT",
  "system park must retain the no-answer cause after completing playback")
print("PASS: system fallback plays audio and parks with ALLOTTED_TIMEOUT")
assert(run(true) == playback .. "\nreceipt:failed", "caller BYE must interrupt playback without parking")
print("PASS: caller BYE interrupts fallback without parking")
assert(run(false, "125") == playback ..
  "\nsched_del:customer\nsched_hangup:125 ALLOTTED_TIMEOUT\nreceipt:completed\nevent:completed\npark:23:ALLOTTED_TIMEOUT",
  "completion must relinquish the step timer before publishing the next step")
print("PASS: completed playback parks under the original flow deadline")
