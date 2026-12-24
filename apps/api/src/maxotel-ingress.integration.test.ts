import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { databaseConfig, testDatabaseUrl } from "../../../tests/fixtures/inbound/database.mjs";
import { cleanupFixture } from "../../../tests/fixtures/inbound/cleanup.mjs";
import {
  admitMaxotelOffer,
  maxotelInvite,
  maxotelRegistrationFromStatus,
  maxotelRegistrationStatus
} from "./maxotel-ingress.js";
import { maxotelConfiguration } from "./maxotel-config.js";
import { loadConfig } from "./config.js";
import { readDeskCoordination } from "./dashboard/desk-coordination.js";
import { dispatchInboundOffers, ignoreInboundOffer } from "./inbound-dispatcher.js";
import {
  prepareInboundMedia,
  discardUnusedInboundMedia,
  authorizePreparedMedia,
  activatePreparedMedia
} from "./inbound-media-preparation.js";
import { acceptInboundOffer } from "./inbound-acceptance.js";
import { persistInboundQueueEvent } from "./inbound-queue.js";
import { getAgentHistory } from "./dashboard/agent-history.js";
import { getCallHistoryPage } from "./dashboard/responders.js";
import { admitAutomaticOutbound, admitManualOutbound } from "./manual-outbound.js";

const options = { skip: !process.env.TEST_DATABASE_URL };
const config = loadConfig({
  DATABASE_URL: "postgresql://localhost/test",
  JWT_SECRET: "maxotel-fixture-jwt-secret-disposable"
});

test("MaxoTel validates exact Contact routing, source IP and optional metadata", async () => {
  assert.deepEqual(await maxotelRegistrationStatus(config), { enabled: false, extensions: [] });
  assert.equal(maxotelRegistrationFromStatus("State  REGED\nStatus  UP"), "registered");
  assert.equal(maxotelRegistrationFromStatus("State  TRYING\nStatus  UP"), "unknown");
  assert.equal(maxotelRegistrationFromStatus("State  FAIL_WAIT\nStatus  DOWN"), "unregistered");
  assert.equal(maxotelRegistrationFromStatus("Invalid Gateway!"), "unregistered");

  const agentId = randomUUID();
  const uuid = randomUUID();
  const settings = maxotelConfiguration({
    ...config,
    CALL_COORDINATION_ENABLED: true,
    MAXOTEL_ENABLED: true,
    MAXOTEL_AGENT_EXTENSIONS: `101:${agentId}`,
    MAXOTEL_TRUSTED_CIDRS: "127.0.0.2/32",
    MAXOTEL_DID_HEADER: "X-Lab-DID",
    MAXOTEL_QUEUE_HEADER: "X-Lab-Queue",
    MAXOTEL_CALL_ID_HEADER: "X-Lab-Call"
  })!;
  const channel = [
    `Unique-ID: ${uuid}`,
    "Call-Direction: inbound",
    "variable_outbound_dialer_maxotel_ingress: true",
    "variable_sip_gateway: maxotel-101",
    "variable_sip_req_user: gw+maxotel-101",
    "variable_sip_network_ip: 127.0.0.2",
    "variable_sip_call_id: fixture-dialog",
    "variable_sip_from_tag: fixture-tag",
    "Caller-Caller-ID-Number: +12125550123",
    "variable_sip_h_X-Lab-DID: +12125550124",
    "variable_sip_h_X-Lab-Queue: Test Queue",
    "variable_sip_h_X-Lab-Call: stable-fixture-call"
  ].join("\n");
  const parsed = maxotelInvite(settings, uuid, channel);
  assert.equal(parsed?.agentId, agentId);
  assert.equal(parsed?.caller, "+12125550123");
  assert.equal(parsed?.did, "+12125550124");
  assert.equal(parsed?.queue, "Test Queue");
  assert.match(parsed?.callKey ?? "", /^[0-9a-f]{64}$/);
  assert.equal(maxotelInvite(settings, uuid, channel.replace("127.0.0.2", "127.0.0.3")), null);
  assert.equal(maxotelInvite(settings, uuid, channel.replace("gw+maxotel-101", "101")), null);
  assert.equal(maxotelInvite(settings, uuid, channel.replaceAll("maxotel-101", "maxotel-102")), null);
});

async function fixture() {
  const f = await cleanupFixture(databaseConfig(testDatabaseUrl()));
  const pool: pg.Pool = f.pool;
  const one = (sql: string, values: unknown[] = []) => pool.query(sql, values).then((r) => r.rows[0]);
  const actor = { agentId: f.agentId, userId: f.userId, authVersion: 1 };
  const mutation = () => ({
    deskSessionId: f.input.deskSessionId,
    expectedRevision: "1",
    bindingGeneration: "1",
    idempotencyKey: randomUUID()
  });
  const invite = () => ({
    uuid: randomUUID(),
    dialogKey: randomUUID(),
    callKey: randomUUID(),
    caller: "+12125550123",
    did: null,
    queue: null,
    extension: "101",
    gateway: undefined,
    receivedAt: Date.now(),
    alive: true,
    agentId: f.agentId
  });
  const offer = (callId: string) => one("select * from call_offers where call_id=$1", [callId]);
  const incoming = async (call = invite()) => {
    assert.equal(await admitMaxotelOffer(f.pool, call), true);
    return { ...call, offerId: (await offer(call.uuid)).id as string };
  };
  const end = (id: string, cause: string, leg = id) =>
    persistInboundQueueEvent(f.pool, {
      variable_outbound_dialer_call_id: id,
      "unique-id": leg,
      "event-name": "CHANNEL_HANGUP_COMPLETE",
      "event-uuid": randomUUID(),
      "hangup-cause": cause
    });
  const manual = () =>
    admitManualOutbound(f.pool, config, {
      actorUserId: f.userId,
      actorAuthVersion: 1,
      route: "/agent/manual-dial/start",
      campaignId: f.campaignId,
      phoneNumber: "+12125550155",
      intent: { ...mutation(), startReason: "manual" }
    });
  return { ...f, pool, one, actor, mutation, invite, incoming, offer, end, manual };
}

test(
  "MaxoTel addressed admission, cancellation history, Pause and exact deduplication",
  options,
  async () => {
    const f = await fixture();
    try {
      await f.pool.query("update agent_desk_sessions set campaign_id=null where agent_id=$1", [f.agentId]);
      const tooLate = f.invite();
      await persistInboundQueueEvent(f.pool, {
        variable_outbound_dialer_call_id: tooLate.uuid,
        variable_outbound_dialer_maxotel_ingress: "true",
        "unique-id": tooLate.uuid,
        "event-name": "CHANNEL_HANGUP_COMPLETE",
        "hangup-cause": "ORIGINATOR_CANCEL"
      });
      assert.equal(await admitMaxotelOffer(f.pool, tooLate), false);
      assert.equal(await f.one("select id from calls where id=$1", [tooLate.uuid]), undefined);
      const stale = f.invite();
      assert.equal(await admitMaxotelOffer(f.pool, stale, "sofia/internal-webrtc/stale"), false);
      assert.equal(await f.offer(stale.uuid), undefined);

      const call = await f.incoming();
      assert.equal(await admitMaxotelOffer(f.pool, call), true);
      const projection = await readDeskCoordination(f.pool, f.userId, null);
      assert.equal(projection?.offer?.id, call.offerId);
      assert.equal(projection?.offer?.prepareMedia, true);
      assert.equal(projection?.offer?.campaignId, null);
      assert.equal(projection?.offer?.callingNumber, call.caller);
      await f.end(call.uuid, "ORIGINATOR_CANCEL", randomUUID());
      assert.equal((await f.offer(call.uuid)).state, "pending");
      await f.end(call.uuid, "ORIGINATOR_CANCEL");
      await f.end(call.uuid, "NORMAL_CLEARING");
      assert.equal((await f.offer(call.uuid)).state, "canceled");
      const history = await getCallHistoryPage(f.pool, { page: 1, pageSize: 10 });
      const row = history.items.find((item) => item.id === call.uuid);
      assert.equal(row?.outcome, "canceled");
      assert.equal(row?.agentName, "C06");
      assert.equal(row?.context?.source, "maxotel");
      assert.equal(row?.context?.did, null);
      assert.equal(row?.context?.queueId, null);
      assert.equal(row?.context?.queueName, null);
      const personal = await getAgentHistory(f.pool, f.userId, {
        page: 1,
        pageSize: 10,
        outcome: "canceled"
      });
      const missed = personal.items.find((item) => item.id === call.uuid);
      assert.equal(missed?.phoneNumber, call.caller);
      assert.equal(missed?.direction, "inbound");
      assert.equal(missed?.waitSeconds, null);
      assert.equal(missed?.talkSeconds, null);

      const ignored = await f.incoming();
      assert.equal(
        (await ignoreInboundOffer(f.pool, f.actor, ignored.offerId, f.mutation())).status,
        "applied"
      );
      await f.end(ignored.uuid, "USER_BUSY");
      assert.equal((await f.one("select outcome from calls where id=$1", [ignored.uuid])).outcome, "ignored");
      assert.equal(await admitMaxotelOffer(f.pool, { ...f.invite(), dialogKey: ignored.dialogKey }), false);
      assert.equal(await admitMaxotelOffer(f.pool, { ...f.invite(), callKey: ignored.callKey }), false);
      const next = await f.incoming();
      await f.pool.query("update agents set availability_status='paused' where id=$1", [f.agentId]);
      assert.equal(await dispatchInboundOffers(f.pool, f.agentId), null);
      assert.equal(await admitMaxotelOffer(f.pool, f.invite()), false);
      await f.end(next.uuid, "USER_BUSY");
      await f.pool.query("update agents set availability_status='available' where id=$1", [f.agentId]);
      const resumed = await f.incoming();
      await f.end(resumed.uuid, "ORIGINATOR_CANCEL");
      await f.pool.query("update agent_desk_sessions set ready=false where agent_id=$1", [f.agentId]);
      assert.equal(await admitMaxotelOffer(f.pool, f.invite()), false);
      await assert.rejects(
        f.pool.query(
          `insert into calls(direction,state,calling_number,arrived_at,destination_number,normalized_destination_number)
       values('inbound','received','unknown',clock_timestamp(),'unknown','unknown')`
        ),
        /calls_inbound_identity_check/
      );
    } finally {
      await f.cleanup();
    }
  }
);

for (const order of ["manual first", "accept first", "automatic defers", "automatic first"] as const) {
  test(`MaxoTel shares durable admission with outbound: ${order}`, options, async () => {
    const f = await fixture();
    try {
      await f.pool.query("update campaigns set auto_advance_to_next_lead_enabled=true where id=$1", [
        f.campaignId
      ]);
      const lead = await f.one(
        "insert into contacts(campaign_id,phone_number,normalized_phone_number,status) values($1,'+12125550145','+12125550145','completed') returning id",
        [f.campaignId]
      );
      await f.pool.query(
        "insert into contacts(campaign_id,phone_number,normalized_phone_number) values($1,'+12125550146','+12125550146')",
        [f.campaignId]
      );
      const previous = await f.one(
        `insert into calls(campaign_id,agent_id,contact_id,state,outcome,ended_at,destination_number,normalized_destination_number)
         values($1,$2,$3,'completed','answered',clock_timestamp(),'+12125550145','+12125550145') returning id`,
        [f.campaignId, f.agentId, lead.id]
      );
      const autoIntent = { ...f.mutation(), startReason: "automatic" as const, sourceCallId: previous.id };
      const auto = () =>
        admitAutomaticOutbound(f.pool, config, {
          actorUserId: f.userId,
          actorAuthVersion: 1,
          campaignId: f.campaignId,
          route: "/agent/call-next",
          intent: autoIntent
        });
      if (order === "automatic first") {
        assert.equal((await auto()).status, "started");
        assert.equal(await admitMaxotelOffer(f.pool, f.invite()), false);
        return;
      }

      const call = await f.incoming();
      const accept = () => acceptInboundOffer(f.pool, f.actor, call.offerId, f.mutation());
      if (order === "manual first") {
        assert.equal((await f.manual()).status, "started");
        assert.deepEqual(await accept(), { conflict: "slot_occupied" });
        assert.equal((await f.offer(call.uuid)).reason, "manual_outbound_started");
        return;
      }
      if (order === "automatic defers") assert.equal((await auto()).status, "deferred");
      const accepted = await accept();
      assert.ok("operationId" in accepted);
      assert.equal(
        (await f.one("select call_id from agent_call_slots where agent_id=$1", [f.agentId])).call_id,
        call.uuid
      );
      await assert.rejects(f.manual(), /slot_occupied/);
      assert.equal((await auto()).status, "canceled");
    } finally {
      await f.cleanup();
    }
  });
}

test(
  "Only a received MaxoTel CANCEL with SIP cause 200 proves pickup on another branch",
  options,
  async () => {
    const f = await fixture();
    try {
      for (const [disposition, reason, outcome] of [
        ["recv_cancel", 'SIP;cause=200;text="Call completed elsewhere"', "answered_elsewhere"],
        ["recv_cancel", "SIP;cause=487", "canceled"],
        ["recv_cancel", "Q.850;cause=200", "canceled"],
        ["recv_cancel", "SIP;cause=2001", "canceled"],
        ["recv_cancel", 'SIP;cause=487;text="SIP;cause=200"', "canceled"],
        ["send_refuse", "SIP;cause=200", "canceled"]
      ] as const) {
        const { uuid } = await f.incoming();
        const event = {
          variable_outbound_dialer_call_id: uuid,
          "unique-id": uuid,
          "event-name": "CHANNEL_HANGUP",
          "event-uuid": randomUUID(),
          "hangup-cause": "ORIGINATOR_CANCEL",
          variable_sip_hangup_disposition: disposition,
          variable_sip_reason: encodeURIComponent(reason)
        };
        await persistInboundQueueEvent(f.pool, event);
        await f.end(uuid, "ORIGINATOR_CANCEL");
        assert.equal((await f.offer(uuid)).state, "canceled");
        assert.equal((await f.one("select outcome from calls where id=$1", [uuid])).outcome, outcome);
      }
    } finally {
      await f.cleanup();
    }
  }
);

test("MaxoTel Accept and a simultaneous manual start grant only one interactive slot", options, async () => {
  const f = await fixture();
  try {
    const call = await f.incoming();
    const [accept, manual] = await Promise.allSettled([
      acceptInboundOffer(f.pool, f.actor, call.offerId, f.mutation()),
      f.manual()
    ]);
    const accepted = accept.status === "fulfilled" && "operationId" in accept.value;
    const started = manual.status === "fulfilled" && manual.value.status === "started";
    assert.notEqual(accepted, started);
    const slot = await f.one("select state,call_id from agent_call_slots where agent_id=$1", [f.agentId]);
    assert.ok(["connecting", "reserved"].includes(slot.state));
    assert.equal(slot.call_id, accepted ? call.uuid : started ? manual.value.callId : null);
    assert.equal((await f.offer(call.uuid)).state, accepted ? "accepted" : "ignored");
  } finally {
    await f.cleanup();
  }
});

test(
  "MaxoTel serializes correlated Accept without withdrawing a fallback on connection failure",
  options,
  async () => {
    const f = await fixture();
    try {
      const user = await f.one(
        "insert into users(email,name,role,password_hash) values($1,'Bob','agent','fixture') returning id",
        [`${randomUUID()}@example.test`]
      );
      const agent = await f.one(
        "insert into agents(user_id,sip_username,sip_password_hash,sip_password_encrypted,display_name,registered) values($1,$2,'fixture','fixture','Bob',true) returning id",
        [user.id, randomUUID()]
      );
      const session = await f.one(
        `insert into agent_desk_sessions(agent_id,campaign_id,binding_generation,sip_username,expires_at,ready,verified_endpoint,verified_generation,verified_at,actor_auth_version)
       values($1,$2,1,$3,clock_timestamp()+interval '1 hour',true,'sip:bob@127.0.0.1',1,clock_timestamp(),1) returning id`,
        [agent.id, f.campaignId, randomUUID()]
      );
      await f.pool.query("update agent_call_slots set reconciliation_required=false where agent_id=$1", [
        agent.id
      ]);
      const first = await f.incoming();
      const second = await f.incoming({
        ...f.invite(),
        agentId: agent.id,
        extension: "102",
        callKey: first.callKey
      });
      const accept = [
        () => acceptInboundOffer(f.pool, f.actor, first.offerId, f.mutation()),
        () =>
          acceptInboundOffer(f.pool, { agentId: agent.id, userId: user.id, authVersion: 1 }, second.offerId, {
            ...f.mutation(),
            deskSessionId: session.id
          })
      ];
      const results = await Promise.all(accept.map((start) => start()));
      const winner = results.findIndex((result) => "operationId" in result);
      assert.notEqual(winner, -1);
      const other = 1 - winner;
      assert.deepEqual(results[other], { conflict: "call_outcome_uncertain" });
      const calls = [first, second];
      const id = calls[winner]!.uuid;
      await persistInboundQueueEvent(f.pool, {
        variable_outbound_dialer_call_id: id,
        "unique-id": id,
        "event-name": "CHANNEL_ANSWER",
        "event-uuid": randomUUID()
      });
      assert.deepEqual(await accept[other]!(), { conflict: "call_outcome_uncertain" });
      assert.equal((await f.offer(calls[other]!.uuid)).state, "pending");
      await f.end(id, "NORMAL_CLEARING");
      assert.ok("operationId" in (await accept[other]!()));
      assert.deepEqual(await accept[winner]!(), results[winner]);
    } finally {
      await f.cleanup();
    }
  }
);

test("MaxoTel adopts only an authorized parked leg after manual acceptance", options, async () => {
  const f = await fixture();
  try {
    const call = await f.incoming();
    const username = "desk_" + randomUUID().replaceAll("-", "");
    const endpoint = `sofia/internal-webrtc/sip:${username}@127.0.0.1;transport=wss`;
    await f.pool.query(
      "update agent_desk_sessions set endpoint_pin=$2,verified_endpoint=$2,sip_username=$3 where id=$1",
      [f.input.deskSessionId, endpoint, username]
    );
    let command = "";
    let finish!: (response: { body: string }) => void;
    const pending = new Promise<{ body: string }>((resolve) => {
      finish = resolve;
    });
    const errors: unknown[] = [];
    const prepared = await prepareInboundMedia(
      f.pool,
      { ...config, CALL_COORDINATION_ENABLED: true },
      f.actor,
      call.offerId,
      f.mutation(),
      (err) => errors.push(err),
      async (_, cmd) => {
        command = cmd;
        return pending;
      }
    );
    assert.equal(prepared, true);
    const legUuid = (
      await f.one("select leg_uuid from inbound_media_preparations where offer_id=$1", [call.offerId])
    ).leg_uuid;
    assert.ok(command.includes(`origination_uuid=${legUuid}`));
    assert.ok(command.endsWith(endpoint + " &park()"));
    assert.match(command, /Invite-Kind=inbound_prepare/);
    const identity = {
      callId: call.uuid,
      operationId: call.offerId,
      legUuid,
      dialogId: randomUUID(),
      deskSessionId: f.input.deskSessionId,
      bindingGeneration: "1"
    };
    assert.equal(await authorizePreparedMedia(f.pool, f.actor, identity), true);
    assert.equal(
      await authorizePreparedMedia(f.pool, f.actor, { ...identity, dialogId: randomUUID() }),
      false
    );
    assert.equal(await activatePreparedMedia(f.pool, f.actor, call.offerId, legUuid), false);
    finish({ body: "+OK " + legUuid });
    for (let i = 0; i < 50; i++) {
      if (
        (await f.one("select ready_at from inbound_media_preparations where offer_id=$1", [call.offerId]))
          .ready_at
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(errors, []);
    const result = await acceptInboundOffer(f.pool, f.actor, call.offerId, {
      ...f.mutation(),
      preparedLegUuid: legUuid
    });
    assert.ok("preparedLegUuid" in result);
    assert.equal(result.preparedLegUuid, legUuid);
    assert.equal(await activatePreparedMedia(f.pool, f.actor, call.offerId, legUuid), true);
    assert.equal(
      (await f.one("select pstn_answered_at from calls where id=$1", [call.uuid])).pstn_answered_at,
      null
    );
  } finally {
    await f.cleanup();
  }
});

test("MaxoTel CANCEL retires the unused parked leg without answering", options, async () => {
  const f = await fixture();
  try {
    const call = await f.incoming();
    const leg = randomUUID();
    await f.pool.query(
      `insert into inbound_media_preparations(offer_id,leg_uuid,expires_at,sender_finished_at)
    values($1,$2,clock_timestamp()+interval '15 seconds',clock_timestamp())`,
      [call.offerId, leg]
    );
    const commands: string[] = [];
    const clean = () =>
      discardUnusedInboundMedia(f.pool, config, async (_, cmd) => {
        commands.push(cmd);
        return { body: "false" };
      });
    await clean();
    assert.deepEqual(commands, []);
    await f.end(call.uuid, "ORIGINATOR_CANCEL");
    await clean();
    await clean();
    assert.deepEqual(commands, [`uuid_kill ${leg} NORMAL_CLEARING`, `uuid_exists ${leg}`]);
    assert.ok(
      (await f.one("select retired_at from inbound_media_preparations where offer_id=$1", [call.offerId]))
        .retired_at
    );
  } finally {
    await f.cleanup();
  }
});
