local script = "infra/freeswitch/templates/inbound/outbound-forward.lua"

local function run(answer_at, flow_deadline)
  local now, step_deadline = 104, 116
  local guard, result, parked, finished = 107, nil, nil, false
  local vars = { outbound_dialer_ingress_durable = "true" }
  local api = {
    execute = function(_, command, uuid)
      assert(command == "sched_del" and uuid == "customer")
      guard = nil
      return "+OK"
    end
  }
  local session = {
    get_uuid = function() return "customer" end,
    getVariable = function(_, key) return vars[key] end,
    setVariable = function(_, key, value) vars[key] = value end,
    ready = function() return true end,
    hangup = function(_, cause) result = cause end,
    execute = function(_, application, data)
      if application == "sched_hangup" then
        assert(not guard, "previous playback timer must be removed")
        guard = tonumber(data:match("^(%d+) ALLOTTED_TIMEOUT$"))
      elseif application == "bridge" then
        assert(guard == flow_deadline, "flow timer must cover the external answer period")
        local budget = math.min(step_deadline, flow_deadline) - now
        assert(tonumber(vars.call_timeout) == budget)
        assert(tonumber(data:match("originate_timeout=(%d+)")) == budget)
        assert(tonumber(data:match("leg_timeout=(%d+)")) == budget)
        if answer_at then
          assert(answer_at > 107 and answer_at < now + budget)
          assert(data:find("api_on_answer='sched_del customer'", 1, true))
          api:execute("sched_del", "customer")
          now = flow_deadline + 1
          vars.originate_disposition = "SUCCESS"
        else
          now = now + budget
          vars.originate_disposition = "NO_ANSWER"
        end
      elseif application == "park" then
        parked = vars.park_timeout
      else
        error("unexpected application: " .. application)
      end
    end
  }
  local environment = setmetatable({
    freeswitch = {
      API = function() return api end,
      Event = function()
        return { addHeader = function() end, fire = function() finished = true end }
      end
    },
    argv = { "operation", "external", tostring(step_deadline), tostring(flow_deadline), "+12025550190", "sofia/external/synthetic" },
    os = { time = function() return now end },
    session = session
  }, { __index = _G })
  assert(loadfile(script, "t", environment))()
  assert(finished, "native completion must be reported")
  return result, parked, guard
end

local result, parked, guard = run(111, 121)
assert(result == "NORMAL_CLEARING" and not parked and not guard)
result, parked, guard = run(nil, 121)
assert(not result and parked == "5:ALLOTTED_TIMEOUT" and guard == 121)
result, parked, guard = run(nil, 114)
assert(not result and parked == "1:ALLOTTED_TIMEOUT" and guard == 114)
print("PASS: delayed answer survives playback timeout; no answer respects step and flow deadlines")
