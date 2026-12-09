import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { serviceInviteTiming } from "@outbound-dialer/shared";
import { serviceInviteCommand } from "./service-invite-command.js";
import type { DurableCommand } from "./call-executor.js";

test("E04.3 U: inbound, native outbound and transfer share exact pinned endpoint and immutable media identities", () => {
  const username = `desk_${randomUUID().replaceAll("-", "")}`;
  const endpoint = `sofia/internal-webrtc/sip:${username}@127.0.0.1:1234;transport=ws`;
  const op = {
    id: randomUUID(),
    call_id: randomUUID(),
    target_uuid: randomUUID(),
    request: {
      endpoint,
      sipUsername: username,
      intent: { deskSessionId: randomUUID(), bindingGeneration: "9007199254740993" }
    }
  } as unknown as DurableCommand;
  for (const command_kind of ["originate", "rebridge"] as const) {
    const operation = { ...op, command_kind };
    const command = serviceInviteCommand(operation);
    assert.ok(command.endsWith(`${endpoint} &park()`));
    assert.ok(command.includes("media_webrtc=true"));
    assert.doesNotMatch(command, /ice_lite=/);
    assert.match(command, /originate_timeout=10,/);
    assert.ok(command.includes(`sip_h_X-Outbound-Dialer-Leg-ID=${op.target_uuid}`));
    assert.ok(command.includes(`sip_h_X-Outbound-Dialer-Operation-ID=${op.id}`));
    assert.ok(command.includes("Binding-Generation=9007199254740993"));
    assert.ok(!command.includes("user/"));
  }
  const inbound = { ...op, request: { ...op.request, inboundConnection: true } };
  assert.match(serviceInviteCommand(inbound), /media_webrtc=true,ice_lite=true,/);
  const warm = serviceInviteCommand({ ...op, request: { ...op.request, inboundPreparation: true } }, [
    "park_timeout=35",
    "outbound_dialer_leg_type=agent"
  ]);
  assert.match(warm, /Invite-Kind=inbound_prepare,park_timeout=35,/);
  assert.doesNotMatch(warm, /outbound_dialer_call_id=/);
  assert.ok(warm.endsWith(`${endpoint} &park()`));
  const sipEndpoint = endpoint.replace("transport=ws", "transport=udp");
  assert.doesNotMatch(
    serviceInviteCommand({ ...inbound, request: { ...inbound.request, endpoint: sipEndpoint } }),
    /ice_lite=/
  );
  for (const change of [
    { endpoint: `user/${username}@fixture.invalid` },
    { endpoint: `${endpoint}|sofia/external/attacker` },
    { endpoint: `{execute_on_answer=system}${endpoint}` },
    { intent: { ...(op.request.intent as object), bindingGeneration: "1},execute_on_answer=system" } }
  ])
    assert.throws(() => serviceInviteCommand({ ...op, request: { ...op.request, ...change } }));
  assert.throws(() => serviceInviteCommand({ ...op, id: "bad" }));
});

test("service INVITE has time for authorization and ICE within the connection operation", () => {
  const { authorizationTimeoutMs, iceGatheringTimeoutMs, originateTimeoutSeconds, connectionTimeoutMs } =
    serviceInviteTiming;
  assert.ok(authorizationTimeoutMs + iceGatheringTimeoutMs < originateTimeoutSeconds * 1000);
  assert.ok(originateTimeoutSeconds * 1000 < connectionTimeoutMs);
});
