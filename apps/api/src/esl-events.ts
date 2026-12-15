import { persistTransferEvent, persistTransferJob } from "./transfer-connection.js";
import { RecoveryPersistenceFence } from "./recovery-persistence-fence.js";
import { commandReceiptAckIntervalMs } from "./command-recovery.js";
import { persistRecoveryCleanupJob } from "./recovery-cleanup.js";
import type { RecoveryBarrier } from "./inbound-recovery.js";
import { persistInboundForwardingEvent } from "./inbound-forwarding.js";
import { persistInboundFallbackJob, persistInboundFallbackEvent } from "./inbound-fallback.js";
import { persistInboundQueueEvent, persistInboundQueueJob } from "./inbound-queue.js";
import { persistInboundConnectionJob } from "./inbound-connection.js";
import { isInitialIngressEvent } from "./inbound-ingress.js";
import { lockEligibilityAgents, withEligibilityTransaction } from "./eligibility.js";
import { persistSupervisorJob, persistCoordinatedSupervisorEvent } from "./supervisor-coordination.js";
import { resolveCustomerHangupOutcome } from "./call-outcomes.js";
import net from "node:net";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import { parseFreeSwitchEventTimestamp, persistCallMediaStats } from "./call-observability.js";
import { CoalescedTask } from "./coalesced-task.js";
import type { AppConfig } from "./config.js";
import { finishAgentCall } from "./agent-availability.js";
import {
  contactStatusForCallOutcome,
  finalizeCallTransaction,
  lockCallOwnerAgent,
  repairFinalizedCallTransaction
} from "./call-finalization.js";
import { sendFreeSwitchApiCommand } from "./esl.js";
import { isCoordinatedCall, persistCoordinatedCallEvent } from "./call-cleanup.js";
import { persistNativeCommandJob } from "./native-call-control.js";
import { persistCoordinatedOutboundJob } from "./coordinated-outbound-execution.js";
import { AdmissionDiscoveryChanged } from "./call-admission.js";
import {
  configureFreeSwitchEventQueueMetrics,
  recordFreeSwitchEslReconnect,
  recordFreeSwitchEventError,
  recordFreeSwitchEventProcessed,
  recordFreeSwitchPersistenceOverflow,
  recordFreeSwitchPersistenceRetry,
  setFreeSwitchEventQueueDepth,
  setFreeSwitchEventListenerConnected
} from "./metrics.js";
import { freeSwitchEventSubscription, persistenceDiagnostic } from "./esl-listener-state.js";
import { OrderedRetryQueue } from "./ordered-retry-queue.js";
import { createEarlyMediaFallbackController } from "./early-media-fallback.js";
import {
  persistSupervisorBackgroundJobFailure,
  persistSupervisorFreeSwitchEvent
} from "./dashboard/supervisor.js";

interface Logger {
  error: (value: unknown, message?: string) => void;
  info: (value: unknown, message?: string) => void;
  warn: (value: unknown, message?: string) => void;
}

interface EslFrame {
  body: string;
  headers: Record<string, string>;
}

const AGENT_SIP_PROFILE = "internal-webrtc";
const VOICEMAIL_PLAYBACK_EVENT_PREFIX = "outbound_dialer::voicemail_playback_";
const VOICEMAIL_DROP_ACTIVE_STATES = [
  "voicemail_drop_requested",
  "voicemail_playback_started",
  "agent_released"
] as const;

type AgentRegistrationEvent = {
  eventSubclass: "sofia::register" | "sofia::unregister" | "sofia::expire";
  registered: boolean;
  sipUsername: string;
};

export function startFreeSwitchEventListener(
  config: AppConfig,
  pool: pg.Pool,
  logger: Logger,
  nativeRecovery?: {
    reconcile(barrier: RecoveryBarrier): Promise<{ calls: Array<{ callId: string; error?: string }> }>;
    acknowledgeReceipts?(): Promise<Array<{ callId: string; error: unknown }>>;
  }
): () => void {
  configureFreeSwitchEventQueueMetrics(config.FREESWITCH_ESL_EVENT_QUEUE_MAX_SIZE);
  if (!config.FREESWITCH_ESL_ENABLED) {
    setFreeSwitchEventListenerConnected(false);
    logger.info({ enabled: false }, "FreeSWITCH event listener disabled");
    return () => undefined;
  }

  let stopped = false;
  let socket: net.Socket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const earlyMediaFallback = createEarlyMediaFallbackController(config, logger);

  const persistenceQueue = new OrderedRetryQueue<EslFrame>({
    initialRetryMilliseconds: config.FREESWITCH_ESL_EVENT_RETRY_INITIAL_MS,
    isTransientError: isTransientPersistenceError,
    maxRetryMilliseconds: Math.max(
      config.FREESWITCH_ESL_EVENT_RETRY_INITIAL_MS,
      config.FREESWITCH_ESL_EVENT_RETRY_MAX_MS
    ),
    maxSize: config.FREESWITCH_ESL_EVENT_QUEUE_MAX_SIZE,
    onDepthChanged: setFreeSwitchEventQueueDepth,
    onPermanentFailure: (error, frame) => {
      recoveryFence.persistenceFailed();
      recordFreeSwitchEventError();
      logger.error(
        persistenceDiagnostic(frame.headers, error),
        "non-retryable FreeSWITCH event persistence failure"
      );
    },
    onRetry: (error, frame, attempt, delayMilliseconds) => {
      recordFreeSwitchPersistenceRetry();
      logger.warn(
        {
          attempt,
          ...persistenceDiagnostic(frame.headers, error),
          delayMilliseconds,
          queueDepth: persistenceQueue.size
        },
        "retrying FreeSWITCH event persistence after transient failure"
      );
    },
    process: async (frame) => {
      await persistFreeSwitchEvent(config, pool, frame, logger);
      recordFreeSwitchEventProcessed(frame.headers["event-name"]);
    }
  });
  const recoveryFence = new RecoveryPersistenceFence(persistenceQueue, () => stopped);

  const reconciliationTask = new CoalescedTask(
    async () => {
      await persistenceQueue.waitForIdle();
      if (recoveryFence.ticket()) {
        const result = await nativeRecovery?.reconcile(recoveryFence);
        for (const call of result?.calls ?? [])
          if (call.error)
            logger.warn(
              { callId: call.callId, event: "native_lifecycle_recovery_failed" },
              "native lifecycle recovery deferred after failure"
            );
        await persistenceQueue.waitForIdle();
      }
      if (recoveryFence.ticket() && !(nativeRecovery && config.CALL_COORDINATION_ENABLED)) {
        await reconcileActiveCalls(config, pool, logger);
      }
    },
    (error) => logger.error(error, "failed to reconcile active calls from FreeSWITCH event listener")
  );

  const reconciliationTimer = setInterval(
    () => reconciliationTask.request(),
    nativeRecovery && config.CALL_COORDINATION_ENABLED
      ? 1000
      : config.FREESWITCH_ESL_RECONCILE_INTERVAL_SECONDS * 1000
  );
  reconciliationTimer.unref?.();

  const receiptTask = new CoalescedTask(
    async () => {
      const failures = await nativeRecovery?.acknowledgeReceipts?.();
      for (const { callId, error } of failures ?? [])
        logger.warn({ callId, error }, "FreeSWITCH command journal ACK deferred");
    },
    (error) => logger.error(error, "failed to query pending FreeSWITCH command journal ACKs")
  );
  const receiptTimer = nativeRecovery?.acknowledgeReceipts
    ? setInterval(() => receiptTask.request(), commandReceiptAckIntervalMs)
    : undefined;
  receiptTimer?.unref();

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) {
      return;
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, 5000);
  };

  const connect = () => {
    if (stopped) {
      return;
    }
    if (persistenceQueue.isAtCapacity) {
      scheduleReconnect();
      return;
    }

    const nextSocket = net.createConnection({
      host: config.FREESWITCH_ESL_HOST,
      port: config.FREESWITCH_ESL_PORT,
      timeout: 5000
    });
    socket = nextSocket;
    nextSocket.setKeepAlive(true, 15000);

    let buffer = "";
    let stage: "auth_request" | "auth_reply" | "subscribe_reply" | "events" = "auth_request";

    nextSocket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const extraction = extractFrames(buffer);
      buffer = extraction.rest;

      for (const [frameIndex, frame] of extraction.frames.entries()) {
        if (stage === "auth_request") {
          if (frame.headers["content-type"] === "auth/request") {
            nextSocket.write(`auth ${config.FREESWITCH_ESL_PASSWORD}\n\n`);
            stage = "auth_reply";
          }
          continue;
        }

        if (stage === "auth_reply") {
          if (frame.headers["reply-text"]?.startsWith("+OK")) {
            nextSocket.write(`event plain ${freeSwitchEventSubscription}\n\n`);
            stage = "subscribe_reply";
            continue;
          }
          nextSocket.destroy(new Error(frame.headers["reply-text"] ?? "FreeSWITCH ESL auth failed"));
          continue;
        }

        if (stage === "subscribe_reply") {
          if (
            frame.headers["content-type"] === "command/reply" &&
            frame.headers["reply-text"]?.startsWith("+OK")
          ) {
            nextSocket.setTimeout(0);
            stage = "events";
            recoveryFence.subscribed();
            setFreeSwitchEventListenerConnected(true);
            logger.info({ events: freeSwitchEventSubscription }, "FreeSWITCH event listener subscribed");
            reconciliationTask.request();
            continue;
          }
          nextSocket.destroy(
            new Error(frame.headers["reply-text"] ?? "FreeSWITCH ESL event subscription failed")
          );
          continue;
        }

        if (stage === "events") {
          recoveryFence.arrived();
          earlyMediaFallback.handle(frame);
          const callId = frame.headers["variable_outbound_dialer_call_id"];
          if (callId) {
            logger.info(
              {
                callId,
                eventName: frame.headers["event-name"] ?? null,
                eventSubclass: frame.headers["event-subclass"] ?? null,
                legType: frame.headers["variable_outbound_dialer_leg_type"] ?? null,
                legUuid: frame.headers["unique-id"] ?? frame.headers["variable_uuid"] ?? null
              },
              "FreeSWITCH tagged event received"
            );
          }
          const enqueued = persistenceQueue.enqueue(frame);
          if (
            enqueued &&
            nativeRecovery &&
            frame.headers["event-subclass"] === "outbound_dialer::inbound_captured"
          )
            reconciliationTask.request();
          if (!enqueued) {
            const unqueuedFrames = extraction.frames.length - frameIndex;
            recordFreeSwitchPersistenceOverflow();
            setFreeSwitchEventListenerConnected(false);
            recoveryFence.disconnected();
            logger.error(
              {
                capacity: persistenceQueue.maxSize,
                eventName: frame.headers["event-name"] ?? null,
                bufferedBytes: Buffer.byteLength(buffer),
                queueDepth: persistenceQueue.size,
                unqueuedFrames
              },
              "FreeSWITCH event persistence queue overflow; disconnecting listener for reconciliation"
            );
            nextSocket.destroy(new Error("FreeSWITCH event persistence queue overflow"));
            break;
          }
        }
      }
    });

    nextSocket.on("connect", () => {
      logger.info(
        { host: config.FREESWITCH_ESL_HOST, port: config.FREESWITCH_ESL_PORT },
        "FreeSWITCH event listener connected"
      );
    });

    nextSocket.on("timeout", () => {
      nextSocket.destroy(new Error("FreeSWITCH event listener timed out"));
    });

    nextSocket.on("error", (error) => {
      if (!stopped) {
        logger.warn({ message: error.message }, "FreeSWITCH event listener error");
      }
    });

    nextSocket.on("close", () => {
      recoveryFence.disconnected();
      setFreeSwitchEventListenerConnected(false);
      if (socket === nextSocket) {
        socket = null;
      }
      if (!stopped) {
        recordFreeSwitchEslReconnect();
      }
      scheduleReconnect();
    });
  };

  connect();

  return () => {
    stopped = true;
    recoveryFence.disconnected();
    setFreeSwitchEventListenerConnected(false);
    clearInterval(reconciliationTimer);
    reconciliationTask.stop();
    clearInterval(receiptTimer);
    receiptTask.stop();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    socket?.destroy();
    socket = null;
    void earlyMediaFallback.stop();
    const discardedEvents = persistenceQueue.stop();
    if (discardedEvents) {
      logger.warn(
        { discardedEvents },
        "FreeSWITCH event listener stopped with unpersisted events still in memory"
      );
    }
  };
}

function isTransientPersistenceError(error: unknown): boolean {
  // Reacquire the complete graph after a concurrent participant/owner change.
  // Dropping this exact event would strand concrete cleanup evidence.
  if (error instanceof AdmissionDiscoveryChanged) return true;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  if (/^(08|40|53)/.test(code) || /^(55P03|57P0[123])$/.test(code)) {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error);
  return /connection (?:ended|lost|refused|reset|terminated)|database (?:is )?unavailable|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|server closed the connection|timeout expired/i.test(
    message
  );
}

async function persistFreeSwitchEvent(
  config: AppConfig,
  pool: pg.Pool,
  frame: EslFrame,
  logger?: Pick<Logger, "info">
): Promise<void> {
  await persistFreeSwitchLifecycleEvent(config, pool, frame, logger);
  // Native inbound/transfer/coordinated handlers return early. Recording is a
  // customer-leg concern shared by every lifecycle, after its evidence commits.
  const event = frame.headers["event-name"];
  if (!["CHANNEL_PROGRESS_MEDIA", "CHANNEL_ANSWER", "CHANNEL_BRIDGE"].includes(event)) return;
  const callId =
    frame.headers["variable_outbound_dialer_ingress_uuid"] ??
    frame.headers["variable_outbound_dialer_call_id"] ??
    frame.headers["outbound-dialer-call-id"];
  const uuid = frame.headers["unique-id"] ?? frame.headers["outbound-dialer-customer-leg-uuid"];
  if (!callId || !isUuid(callId) || !uuid || !isUuid(uuid)) return;
  await startCallRecording(config, pool, {
    callId,
    customerLegUuid: uuid,
    phase: event === "CHANNEL_PROGRESS_MEDIA" ? "early_media" : "answered",
    bridged: event === "CHANNEL_BRIDGE"
  });
}

async function persistFreeSwitchLifecycleEvent(
  config: AppConfig,
  pool: pg.Pool,
  frame: EslFrame,
  logger?: Pick<Logger, "info">
): Promise<void> {
  if (
    frame.headers["event-name"] === "BACKGROUND_JOB" &&
    ((await persistRecoveryCleanupJob(pool, {
      jobUuid: frame.headers["job-uuid"] ?? "",
      body: frame.body,
      headers: frame.headers
    })) ||
      (await persistTransferJob(pool, {
        jobUuid: frame.headers["job-uuid"] ?? "",
        body: frame.body,
        headers: frame.headers
      })) ||
      (await persistInboundFallbackJob(pool, {
        jobUuid: frame.headers["job-uuid"] ?? "",
        body: frame.body,
        headers: frame.headers
      })) ||
      (await persistInboundConnectionJob(pool, {
        jobUuid: frame.headers["job-uuid"] ?? "",
        body: frame.body,
        headers: frame.headers
      })) ||
      (await persistInboundQueueJob(pool, {
        jobUuid: frame.headers["job-uuid"] ?? "",
        body: frame.body,
        headers: frame.headers
      })))
  )
    return;
  const eventName = frame.headers["event-name"];
  const eventLegUuid = frame.headers["unique-id"];
  if (eventName === "CHANNEL_HANGUP_COMPLETE" && eventLegUuid) {
    // The concrete UUID is globally unique. Inbound and forwarding handlers
    // can consume this event, including when a transferred agent has already left.
    const {
      rows: [leg]
    } = await pool.query<{ id: string; call_id: string; type: "agent" | "customer" | "external" }>(
      `select id,call_id,type from call_legs where freeswitch_uuid=$1 and participant_id is not null
       and type in ('agent','customer','external')`,
      [eventLegUuid]
    );
    if (leg)
      await persistCallMediaStats(pool, {
        callId: leg.call_id,
        callLegId: leg.id,
        eventName,
        frame,
        legType: leg.type,
        legUuid: eventLegUuid
      });
  }
  await persistTransferEvent(pool, frame.headers);
  if (await persistInboundForwardingEvent(pool, frame.headers)) return;
  if (await persistInboundFallbackEvent(pool, frame.headers)) return;
  if (await persistInboundQueueEvent(pool, frame.headers, frame.body)) return;
  if (
    isInitialIngressEvent(frame.headers) ||
    frame.headers["variable_outbound_dialer_maxotel_ingress"] === "true"
  )
    return;
  if (
    eventName === "BACKGROUND_JOB" &&
    ((await persistNativeCommandJob(pool, {
      jobUuid: frame.headers["job-uuid"] ?? "",
      body: frame.body,
      headers: frame.headers
    })) ||
      (await persistCoordinatedOutboundJob(pool, {
        jobUuid: frame.headers["job-uuid"] ?? "",
        body: frame.body,
        headers: frame.headers
      })) ||
      (await persistSupervisorJob(pool, {
        jobUuid: frame.headers["job-uuid"] ?? "",
        body: frame.body,
        headers: frame.headers
      })))
  )
    return;
  if (eventName === "CUSTOM" && !isVoicemailPlaybackEvent(frame) && isVoicemailDetectionEvent(frame)) {
    await persistVoicemailDetectionEvent(pool, frame);
    return;
  }

  const supervisorSessionId = frame.headers["variable_outbound_dialer_supervisor_session_id"];
  if (eventName && supervisorSessionId && isUuid(supervisorSessionId)) {
    if (
      await persistCoordinatedSupervisorEvent(pool, {
        eventName,
        sessionId: supervisorSessionId,
        supervisorLegUuid: frame.headers["unique-id"] ?? frame.headers["variable_uuid"] ?? null
      })
    )
      return;
    await persistSupervisorFreeSwitchEvent(pool, {
      eventName,
      sessionId: supervisorSessionId,
      supervisorLegUuid:
        frame.headers["unique-id"] ??
        frame.headers["variable_uuid"] ??
        frame.headers["variable_origination_uuid"] ??
        null,
      hangupCause: frame.headers["hangup-cause"]
    });
    return;
  }

  const concreteCallId =
    frame.headers["outbound-dialer-call-id"] ??
    frame.headers["variable_outbound_dialer_call_id"] ??
    frame.headers["variable_voicemail_drop_call_id"];
  if (
    eventName &&
    concreteCallId &&
    isUuid(concreteCallId) &&
    (await persistCoordinatedCallEvent(pool, {
      callId: concreteCallId,
      legUuid:
        frame.headers["outbound-dialer-customer-leg-uuid"] ??
        frame.headers["unique-id"] ??
        frame.headers["variable_uuid"] ??
        null,
      eventName,
      eventUuid: getFreeSwitchEventUuid(frame),
      eventAt: parseFreeSwitchEventTimestamp(frame.headers),
      peerLegUuid: frame.headers["other-leg-unique-id"],
      hangupCause: frame.headers["hangup-cause"],
      playback: frame.headers["event-subclass"]?.startsWith(VOICEMAIL_PLAYBACK_EVENT_PREFIX)
        ? (frame.headers["event-subclass"].slice(VOICEMAIL_PLAYBACK_EVENT_PREFIX.length) as
            "started" | "completed" | "failed")
        : undefined,
      raw: { headers: frame.headers, body: frame.body }
    }))
  ) {
    const leg = frame.headers["unique-id"] ?? frame.headers["variable_uuid"];
    if (leg && eventName === "CHANNEL_HANGUP_COMPLETE") {
      const {
        rows: [matched]
      } = await pool.query<{ type: "agent" | "customer" }>(
        "select type from call_legs where call_id=$1 and freeswitch_uuid=$2 and type in ('agent','customer')",
        [concreteCallId, leg]
      );
      if (matched)
        await persistCallMediaStats(pool, {
          callId: concreteCallId,
          eventName,
          frame,
          legType: matched.type,
          legUuid: leg
        });
    }
    if (
      leg &&
      ["CHANNEL_PROGRESS_MEDIA", "CHANNEL_ANSWER", "CHANNEL_BRIDGE"].includes(eventName) &&
      (
        await pool.query(
          `select 1 from call_legs l join calls c on c.id=l.call_id where l.call_id=$1 and l.freeswitch_uuid=$2
          and l.type='customer' and l.ended_at is null and c.ended_at is null and c.direction='outbound'`,
          [concreteCallId, leg]
        )
      ).rowCount
    ) {
      await startVoicemailDetection(config, pool, {
        callId: concreteCallId,
        customerLegUuid: leg,
        phase: eventName === "CHANNEL_PROGRESS_MEDIA" ? "early_media" : "answered"
      });
    }
    return;
  }
  if (eventName === "BACKGROUND_JOB") {
    const jobUuid = frame.headers["job-uuid"]?.trim();
    if (jobUuid && isUuid(jobUuid) && isFailedBackgroundJob(frame)) {
      await persistSupervisorBackgroundJobFailure(pool, jobUuid, frame.body.trim().slice(0, 1000));
    }
    await persistBackgroundJobEvent(config, pool, frame);
    return;
  }
  if (eventName === "CUSTOM" && isAgentRegistrationEvent(frame)) {
    await persistAgentRegistrationEvent(config, pool, frame, logger);
    return;
  }
  if (eventName === "CUSTOM" && isVoicemailPlaybackEvent(frame)) {
    await persistVoicemailPlaybackEvent(config, pool, frame);
    return;
  }
  const callId = frame.headers["variable_outbound_dialer_call_id"];
  if (!eventName || !callId || !isUuid(callId)) {
    return;
  }

  const legUuid =
    frame.headers["unique-id"] ??
    frame.headers["variable_uuid"] ??
    frame.headers["variable_origination_uuid"] ??
    null;
  const legType = frame.headers["variable_outbound_dialer_leg_type"] === "agent" ? "agent" : "customer";
  const state = mapEventToCallState(eventName, frame.headers["hangup-cause"], legType);
  const eventType = `freeswitch_${eventName.toLowerCase()}`;
  const freeswitchEventUuid = getFreeSwitchEventUuid(frame);
  const rawPayload = {
    headers: frame.headers,
    body: frame.body
  };
  const raw = JSON.stringify(rawPayload);
  const customerTerminalEvent = isTerminalEvent(eventName) && legType === "customer";

  if (!customerTerminalEvent) {
    await persistGenericFreeSwitchEventState(pool, {
      callId,
      eventName,
      eventType,
      eventUuid: freeswitchEventUuid,
      legType,
      legUuid,
      raw,
      state
    });
  }

  if (eventName === "CHANNEL_HANGUP_COMPLETE") {
    await persistCallMediaStats(pool, {
      callId,
      eventName,
      frame,
      legType,
      legUuid
    });
  }

  if (eventName === "CHANNEL_PROGRESS_MEDIA" && legType === "customer" && legUuid) {
    await startVoicemailDetection(config, pool, {
      callId,
      customerLegUuid: legUuid,
      phase: "early_media"
    });
  }

  if ((eventName === "CHANNEL_ANSWER" && legType === "customer") || eventName === "CHANNEL_BRIDGE") {
    if (legType === "customer" && legUuid) {
      await startVoicemailDetection(config, pool, {
        callId,
        customerLegUuid: legUuid,
        phase: "answered"
      });
    }
  }

  if (customerTerminalEvent) {
    const terminalEventAt = parseFreeSwitchEventTimestamp(frame.headers);
    const call = await pool.query<{
      agent_id: string | null;
      answered_at: Date | null;
      contact_id: string | null;
      ended_at: Date | null;
      outcome: string | null;
      state: string;
      voicemail_signal_status: string | null;
    }>(
      `
        select agent_id, answered_at, contact_id, ended_at, outcome, state, voicemail_signal_status
        from calls
        where id = $1
        limit 1
      `,
      [callId]
    );
    const current = call.rows[0];
    if (!current) {
      return;
    }
    if (!current.ended_at && isVoicemailDropActiveState(current.state)) {
      await persistTaggedFreeSwitchCallEvent(pool, {
        callId,
        eventName,
        eventType,
        eventUuid: freeswitchEventUuid,
        legType,
        legUuid,
        raw,
        state
      });
      const normalHangup = ["NORMAL_CLEARING", "ORIGINATOR_CANCEL"].includes(
        frame.headers["hangup-cause"]?.toUpperCase() ?? ""
      );
      if (normalHangup) {
        await finalizeCompletedVoicemailPlayback(
          config,
          pool,
          callId,
          legUuid,
          {
            headers: frame.headers,
            body: frame.body,
            source: "freeswitch_terminal_event"
          },
          { eventAt: terminalEventAt, eventName, source: "freeswitch_customer_terminal" }
        );
        return;
      }
      await finalizeIncompleteVoicemailPlayback(config, pool, {
        agentId: current.agent_id,
        agentReleased: current.state === "agent_released",
        callId,
        contactId: current.contact_id,
        customerLegUuid: legUuid,
        hangupCause: frame.headers["hangup-cause"],
        raw: { headers: frame.headers, body: frame.body },
        source: "freeswitch_customer_terminal",
        terminalEventAt,
        terminalEventName: eventName
      });
      return;
    }
    await finalizeCallTransaction(pool, {
      callId,
      event: {
        customerLegUuid: legUuid,
        eventType,
        freeswitchEventName: eventName,
        freeswitchEventUuid,
        raw: rawPayload,
        state
      },
      persistEventWhenAlreadyFinalized: true,
      resolve: (lockedCall) => {
        const outcome = resolveCustomerHangupOutcome({
          answered: Boolean(lockedCall.answeredAt),
          hangupCause: frame.headers["hangup-cause"],
          voicemailDetected: lockedCall.voicemailSignalStatus === "detected"
        });
        return {
          outcome,
          state: outcome === "failed" ? "failed" : "completed"
        };
      },
      terminal: {
        eventAt: terminalEventAt,
        eventName,
        source: "freeswitch_customer_terminal"
      }
    });
  }
}

interface TaggedFreeSwitchCallEventInput {
  callId: string;
  eventName: string;
  eventType: string;
  eventUuid: string | null;
  legType: "agent" | "customer";
  legUuid: string | null;
  raw: string;
  state: string;
}

async function persistGenericFreeSwitchEventState(
  pool: pg.Pool,
  input: TaggedFreeSwitchCallEventInput
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    // Keep the same call -> leg lock order as terminal finalization. On an
    // Event-UUID conflict PostgreSQL may not take the parent FK lock for the
    // skipped insert, so the explicit row lock is required on every replay.
    await client.query("select id from calls where id = $1 for update", [input.callId]);
    await persistTaggedFreeSwitchCallEvent(client, input);

    if (input.legUuid) {
      await client.query(
        `
          update call_legs
          set freeswitch_uuid = coalesce(freeswitch_uuid, $2),
              state = case
                when state = 'ended' or $3 = 'ended' then 'ended'
                when state = 'answered' or $3 = 'answered' then 'answered'
                when state = 'started' or $3 = 'started' then 'started'
                else state
              end,
              answered_at = case when $4 then coalesce(answered_at, now()) else answered_at end,
              ended_at = case when $5 then coalesce(ended_at, now()) else ended_at end
          where call_id = $1
            and type = $6
        `,
        [
          input.callId,
          input.legUuid,
          mapEventToLegState(input.eventName),
          input.eventName === "CHANNEL_ANSWER",
          isTerminalEvent(input.eventName),
          input.legType
        ]
      );
    }

    if (input.eventName === "CHANNEL_CREATE" && input.legType === "customer") {
      await client.query(
        `
          update calls
          set state = 'customer_dialing',
              updated_at = now()
          where id = $1
            and ended_at is null
            and state in ('created', 'agent_ringing', 'agent_answered', 'customer_dialing')
        `,
        [input.callId]
      );
    }

    if (input.eventName === "CHANNEL_PROGRESS" && input.legType === "customer") {
      await client.query(
        `
          update calls
          set state = 'customer_ringing',
              updated_at = now()
          where id = $1
            and ended_at is null
            and state in ('created', 'agent_ringing', 'agent_answered', 'customer_dialing', 'customer_ringing')
        `,
        [input.callId]
      );
    }

    if (input.eventName === "CHANNEL_ANSWER" && input.legType === "agent") {
      await client.query(
        `
          update calls
          set state = 'agent_answered',
              updated_at = now()
          where id = $1
            and ended_at is null
            and state in ('created', 'agent_ringing', 'agent_answered')
        `,
        [input.callId]
      );
    }

    if (
      (input.eventName === "CHANNEL_ANSWER" && input.legType === "customer") ||
      input.eventName === "CHANNEL_BRIDGE"
    ) {
      await client.query(
        `
          update calls
          set state = case
                when state in (
                  'created',
                  'agent_ringing',
                  'agent_answered',
                  'customer_dialing',
                  'customer_ringing',
                  'bridged'
                ) then 'bridged'
                else state
              end,
              answered_at = coalesce(answered_at, now()),
              updated_at = now()
          where id = $1
            and ended_at is null
            and state not in ('completed', 'failed', 'canceled')
        `,
        [input.callId]
      );
    }

    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function persistTaggedFreeSwitchCallEvent(
  queryable: pg.Pool | pg.PoolClient,
  input: TaggedFreeSwitchCallEventInput
): Promise<void> {
  await queryable.query(
    `
      insert into call_events (
        call_id,
        agent_id,
        event_type,
        state,
        freeswitch_event_name,
        freeswitch_event_uuid,
        agent_leg_uuid,
        customer_leg_uuid,
        raw_json
      )
      values (
        $1,
        (select agent_id from calls where id = $1),
        $2,
        $3,
        $4,
        $5,
        $6,
        $7,
        $8::jsonb
      )
      on conflict (freeswitch_event_uuid)
        where freeswitch_event_uuid is not null
        do nothing
    `,
    [
      input.callId,
      input.eventType,
      input.state,
      input.eventName,
      input.eventUuid,
      input.legType === "agent" ? input.legUuid : null,
      input.legType === "customer" ? input.legUuid : null,
      input.raw
    ]
  );
}

type FreeSwitchApiCommandSender = typeof sendFreeSwitchApiCommand;
type MediaStartPhase = "early_media" | "answered";

async function startCallRecording(
  config: AppConfig,
  pool: pg.Pool,
  input: { callId: string; customerLegUuid: string; phase?: MediaStartPhase; bridged?: boolean },
  sendApiCommand: FreeSwitchApiCommandSender = sendFreeSwitchApiCommand
): Promise<void> {
  const phase = input.phase ?? "answered";
  const eventState = phase === "early_media" ? "customer_dialing" : "bridged";
  const storageDir = config.CALL_RECORDINGS_STORAGE_DIR ?? "/var/lib/freeswitch/storage/recordings/calls";
  const recordingPath = buildCallRecordingPath(storageDir, input.callId);
  const claimed = await pool.query<{ agent_id: string | null }>(
    `
      update calls
      set call_recording_path = $2,
          call_recording_status = 'recording',
          call_recording_failure_reason = null,
          updated_at = now()
      where id = $1
        and call_recording_enabled = true
        and call_recording_status = 'pending'
        and call_recording_path is null
        and ended_at is null
        and state not in ('completed', 'failed', 'canceled')
        and (direction='outbound' or ($4 and (
          agent_connected_at is not null or exists(select 1 from call_participants p
            where p.call_id=calls.id and p.role='external' and p.connected_at is not null and p.left_at is null)
        )))
        and exists (select 1 from call_legs l where l.call_id=calls.id
          and l.type='customer' and l.freeswitch_uuid=$3 and l.ended_at is null)
      returning agent_id
    `,
    [input.callId, recordingPath, input.customerLegUuid, input.bridged ?? false]
  );
  const call = claimed.rows[0];
  if (!call) {
    return;
  }

  const command = `uuid_record ${input.customerLegUuid} start ${recordingPath}`;
  let response;
  try {
    await mkdir(storageDir, { recursive: true });
    response = await sendApiCommand(config, command);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Retain the single path/claim on timeout or lost response: retrying start
    // could truncate a recorder that FreeSWITCH already attached successfully.
    const rejected = message.startsWith("-ERR");
    await pool.query(
      `update calls set call_recording_status=$3,call_recording_failure_reason=$4,updated_at=now()
       where id=$1 and call_recording_path=$2 and call_recording_status='recording'`,
      [input.callId, recordingPath, rejected ? "failed" : "recording", message]
    );
    await pool.query(
      `insert into call_events(call_id,agent_id,event_type,state,api_command_name,customer_leg_uuid,raw_json)
       values($1,$2,$3,$4,'uuid_record',$5,$6::jsonb)`,
      [
        input.callId,
        call.agent_id,
        rejected ? "call_recording_failed" : "call_recording_start_uncertain",
        eventState,
        input.customerLegUuid,
        JSON.stringify({ command, message, phase, recordingPath })
      ]
    );
    return;
  }
  // A persistence failure after a successful send must not clear the claim.
  await pool.query(
    `
        insert into call_events (
          call_id,
          agent_id,
          event_type,
          state,
          api_command_name,
          customer_leg_uuid,
          raw_json
        )
        values ($1, $2, 'call_recording_started', $3, 'uuid_record', $4, $5::jsonb)
      `,
    [
      input.callId,
      call.agent_id,
      eventState,
      input.customerLegUuid,
      JSON.stringify({ command, phase, recordingPath, response: response.body.trim() })
    ]
  );
}

function buildCallRecordingPath(storageDir: string, callId: string): string {
  if (!isUuid(callId)) {
    throw new Error("Invalid call ID for call recording path");
  }
  if (/\s/.test(storageDir)) {
    throw new Error("CALL_RECORDINGS_STORAGE_DIR must not contain whitespace");
  }
  return join(storageDir, `${callId}.wav`);
}

async function startVoicemailDetection(
  config: AppConfig,
  pool: pg.Pool,
  input: { callId: string; customerLegUuid: string; phase?: MediaStartPhase },
  sendApiCommand: FreeSwitchApiCommandSender = sendFreeSwitchApiCommand
): Promise<void> {
  const phase = input.phase ?? "answered";
  if (phase === "early_media") {
    const enabled = await pool.query<{ early_media_avmd_enabled: boolean }>(
      `
        select early_media_avmd_enabled
        from calls
        where id = $1
          and ended_at is null
          and state not in ('completed', 'failed', 'canceled')
        limit 1
      `,
      [input.callId]
    );
    if (!enabled.rows[0]?.early_media_avmd_enabled) {
      return;
    }
  }

  const priorStarts = await pool.query<{ raw_json: unknown }>(
    `
      select raw_json
      from call_events
      where call_id = $1
        and customer_leg_uuid = $2
        and event_type = 'voicemail_detection_started'
    `,
    [input.callId, input.customerLegUuid]
  );

  const attemptedModules = new Set(
    priorStarts.rows.flatMap((row) => getAttemptedVoicemailDetectionModules(row.raw_json))
  );

  const raw: Record<string, unknown> = {};
  const modules: Array<{ module: "mod_avmd" | "mod_amd"; command: string }> = (
    phase === "early_media"
      ? [{ module: "mod_avmd" as const, command: `avmd ${input.customerLegUuid} start` }]
      : [
          { module: "mod_avmd" as const, command: `avmd ${input.customerLegUuid} start` },
          { module: "mod_amd" as const, command: `amd ${input.customerLegUuid} start` }
        ]
  ).filter(({ module }) => !attemptedModules.has(module));
  if (!modules.length) {
    return;
  }

  for (const module of modules) {
    try {
      const moduleExists = await sendApiCommand(config, `module_exists ${module.module}`);
      if (moduleExists.body.trim() !== "true") {
        raw[module.module] = { status: "unavailable" };
        continue;
      }
      const response = await sendApiCommand(config, module.command);
      raw[module.module] = { command: module.command, status: "started", response: response.body.trim() };
    } catch (error) {
      raw[module.module] = {
        command: module.command,
        error: error instanceof Error ? error.message : String(error),
        status: "failed"
      };
    }
  }

  await pool.query(
    `
      insert into call_events (
        call_id,
        agent_id,
        event_type,
        state,
        api_command_name,
        customer_leg_uuid,
        raw_json
      )
      values (
        $1,
        (select agent_id from calls where id = $1),
        'voicemail_detection_started',
        $2,
        'voicemail detection start',
        $3,
        $4::jsonb
      )
    `,
    [
      input.callId,
      phase === "early_media" ? "customer_dialing" : "bridged",
      input.customerLegUuid,
      JSON.stringify({ phase, modules: raw })
    ]
  );
}

function getAttemptedVoicemailDetectionModules(value: unknown): Array<"mod_avmd" | "mod_amd"> {
  if (!value || typeof value !== "object") {
    return [];
  }
  const record = value as Record<string, unknown>;
  const modules =
    record.modules && typeof record.modules === "object"
      ? (record.modules as Record<string, unknown>)
      : record;
  return (["mod_avmd", "mod_amd"] as const).filter((module) => module in modules);
}

type VoicemailPlaybackEventKind = "completed" | "failed" | "started";

function isVoicemailPlaybackEvent(frame: EslFrame): boolean {
  return mapVoicemailPlaybackEventKind(frame) !== null;
}

function mapVoicemailPlaybackEventKind(frame: EslFrame): VoicemailPlaybackEventKind | null {
  const eventSubclass = normalizedEventSubclass(frame);
  if (!eventSubclass.startsWith(VOICEMAIL_PLAYBACK_EVENT_PREFIX)) {
    return null;
  }
  const suffix = eventSubclass.slice(VOICEMAIL_PLAYBACK_EVENT_PREFIX.length);
  return suffix === "started" || suffix === "completed" || suffix === "failed" ? suffix : null;
}

function getVoicemailPlaybackCallId(frame: EslFrame): string | null {
  const callId = firstHeader(frame.headers, [
    "outbound-dialer-call-id",
    "outbound_dialer_call_id",
    "variable_voicemail_drop_call_id",
    "variable_outbound_dialer_call_id"
  ]);
  return callId && isUuid(callId) ? callId : null;
}

async function persistVoicemailPlaybackEvent(
  config: AppConfig,
  pool: pg.Pool,
  frame: EslFrame
): Promise<void> {
  const kind = mapVoicemailPlaybackEventKind(frame);
  const callId = getVoicemailPlaybackCallId(frame);
  if (!kind || !callId) {
    return;
  }

  const raw = {
    headers: frame.headers,
    body: frame.body
  };
  const eventLegUuid = firstHeader(frame.headers, [
    "outbound-dialer-customer-leg-uuid",
    "outbound_dialer_customer_leg_uuid",
    "unique-id",
    "variable_uuid"
  ]);

  if (kind === "completed") {
    await finalizeCompletedVoicemailPlayback(config, pool, callId, eventLegUuid, raw);
    return;
  }

  if (kind === "failed") {
    const current = await getActiveVoicemailDrop(pool, callId);
    if (!current) {
      return;
    }
    await finalizeIncompleteVoicemailPlayback(config, pool, {
      agentId: current.agent_id,
      agentReleased: current.state === "agent_released",
      callId,
      contactId: current.contact_id,
      customerLegUuid: eventLegUuid ?? current.customer_leg_uuid,
      forceFailed: true,
      raw,
      source: "freeswitch_playback_failed_event"
    });
    return;
  }

  const current = await getActiveVoicemailDrop(pool, callId);
  if (!current) {
    return;
  }
  await pool.query(
    `
      insert into call_events (
        call_id,
        agent_id,
        event_type,
        state,
        freeswitch_event_name,
        agent_leg_uuid,
        customer_leg_uuid,
        raw_json
      )
      values ($1, $2, 'voicemail_playback_started', 'voicemail_playback_started', 'CUSTOM', $3, $4, $5::jsonb)
      on conflict do nothing
    `,
    [
      callId,
      current.agent_id,
      current.agent_leg_uuid,
      eventLegUuid ?? current.customer_leg_uuid,
      JSON.stringify(raw)
    ]
  );
  await pool.query(
    `
      update calls
      set state = 'voicemail_playback_started',
          voicemail_playback_started_at = coalesce(voicemail_playback_started_at, now()),
          updated_at = now()
      where id = $1
        and ended_at is null
        and state in ('voicemail_drop_requested', 'voicemail_playback_started')
    `,
    [callId]
  );
  await releaseAgentAfterVoicemailPlaybackStarts(config, pool, {
    agentId: current.agent_id,
    agentLegUuid: current.agent_leg_uuid,
    callId,
    customerLegUuid: eventLegUuid ?? current.customer_leg_uuid
  });
}

interface ActiveVoicemailDropRow {
  agent_id: string | null;
  agent_leg_uuid: string | null;
  contact_id: string | null;
  customer_leg_uuid: string | null;
  state: string;
}

async function getActiveVoicemailDrop(pool: pg.Pool, callId: string): Promise<ActiveVoicemailDropRow | null> {
  const result = await pool.query<ActiveVoicemailDropRow>(
    `
      select
        calls.agent_id,
        calls.contact_id,
        calls.state,
        agent_leg.freeswitch_uuid as agent_leg_uuid,
        customer_leg.freeswitch_uuid as customer_leg_uuid
      from calls
      left join call_legs agent_leg on agent_leg.call_id = calls.id and agent_leg.type = 'agent'
      left join call_legs customer_leg on customer_leg.call_id = calls.id and customer_leg.type = 'customer'
      where calls.id = $1
        and calls.ended_at is null
        and calls.state in ('voicemail_drop_requested', 'voicemail_playback_started', 'agent_released')
      limit 1
    `,
    [callId]
  );
  return result.rows[0] ?? null;
}

async function releaseAgentAfterVoicemailPlaybackStarts(
  config: AppConfig,
  pool: pg.Pool,
  input: {
    agentId: string | null;
    agentLegUuid: string | null;
    callId: string;
    customerLegUuid: string | null;
  },
  sendApiCommand: FreeSwitchApiCommandSender = sendFreeSwitchApiCommand
): Promise<void> {
  const releaseResult: Record<string, unknown> = {};
  let releaseConfirmed = false;
  if (input.agentLegUuid) {
    try {
      const response = await sendApiCommand(config, `uuid_kill ${input.agentLegUuid}`);
      releaseResult.response = response.body.trim();
      releaseConfirmed = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      releaseResult.message = message;
      // A missing channel confirms the transfer already released the agent. Other
      // ESL failures remain retryable and must not make the database claim success.
      releaseConfirmed = /no such channel/i.test(message);
    }
  } else {
    releaseResult.message = "Agent leg UUID was not persisted";
  }

  if (!releaseConfirmed) {
    await pool.query(
      `
        insert into call_events (
          call_id,
          agent_id,
          event_type,
          state,
          api_command_name,
          agent_leg_uuid,
          customer_leg_uuid,
          raw_json
        )
        values ($1, $2, 'agent_release_failed', 'voicemail_playback_started', 'uuid_kill', $3, $4, $5::jsonb)
      `,
      [input.callId, input.agentId, input.agentLegUuid, input.customerLegUuid, JSON.stringify(releaseResult)]
    );
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    const owner = await lockCallOwnerAgent(client, input.callId);
    if (!owner.found) {
      await client.query("rollback");
      return;
    }
    const call = await client.query<{ state: string }>(
      `
        select state
        from calls
        where id = $1
          and ended_at is null
          and state in ('voicemail_drop_requested', 'voicemail_playback_started', 'agent_released')
        for update
      `,
      [input.callId]
    );
    if (!call.rowCount) {
      await client.query("rollback");
      return;
    }
    await client.query(
      `
        insert into call_events (
          call_id,
          agent_id,
          event_type,
          state,
          api_command_name,
          agent_leg_uuid,
          customer_leg_uuid,
          raw_json
        )
        values ($1, $2, 'agent_released', 'agent_released', 'uuid_kill', $3, $4, $5::jsonb)
        on conflict do nothing
      `,
      [input.callId, owner.agentId, input.agentLegUuid, input.customerLegUuid, JSON.stringify(releaseResult)]
    );
    await client.query(
      `
        update calls
        set state = 'agent_released',
            agent_released_at = coalesce(agent_released_at, now()),
            updated_at = now()
        where id = $1
      `,
      [input.callId]
    );
    await client.query(
      `
        update call_legs
        set state = 'ended',
            ended_at = coalesce(ended_at, now())
        where call_id = $1
          and type = 'agent'
      `,
      [input.callId]
    );
    if (owner.agentId) {
      await finishAgentCall(client, owner.agentId);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function finalizeCompletedVoicemailPlayback(
  config: AppConfig,
  pool: pg.Pool,
  callId: string,
  eventLegUuid: string | null,
  raw: Record<string, unknown>,
  terminal?: { eventAt: Date | null; eventName: string; source: string }
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const owner = await lockCallOwnerAgent(client, callId);
    if (!owner.found) {
      await client.query("rollback");
      return;
    }
    const updated = await client.query<{
      agent_id: string | null;
      agent_released_at: Date | null;
      contact_id: string | null;
    }>(
      `
        with stamp as (
          select clock_timestamp() as persisted_at
        )
        update calls
        set state = 'completed',
            outcome = 'voicemail_dropped',
            voicemail_playback_completed_at = coalesce(voicemail_playback_completed_at, stamp.persisted_at),
            ended_at = stamp.persisted_at,
            freeswitch_terminal_at = coalesce(freeswitch_terminal_at, $2),
            terminal_persisted_at = coalesce(terminal_persisted_at, stamp.persisted_at),
            terminal_source = coalesce(terminal_source, $4),
            terminal_event_name = coalesce(terminal_event_name, $3),
            finalization_latency_ms = coalesce(finalization_latency_ms, case
              when $2::timestamptz is not null
                and $2 <= stamp.persisted_at
                and floor(extract(epoch from (stamp.persisted_at - $2)) * 1000) <= 2147483647
              then floor(extract(epoch from (stamp.persisted_at - $2)) * 1000)::integer
              else null
            end),
            updated_at = stamp.persisted_at
        from stamp
        where id = $1
          and ended_at is null
          and state in ('voicemail_drop_requested', 'voicemail_playback_started', 'agent_released')
        returning agent_id, agent_released_at, contact_id
      `,
      [
        callId,
        terminal?.eventAt ?? null,
        terminal?.eventName ?? null,
        terminal?.source ?? "voicemail_playback_event"
      ]
    );
    const call = updated.rows[0];
    if (!call) {
      await client.query("rollback");
      return;
    }
    await client.query(
      `
        insert into call_events (
          call_id,
          agent_id,
          event_type,
          state,
          freeswitch_event_name,
          customer_leg_uuid,
          raw_json
        )
        values ($1, $2, 'voicemail_playback_completed', 'voicemail_playback_completed', 'CUSTOM', $3, $4::jsonb)
        on conflict do nothing
      `,
      [callId, call.agent_id, eventLegUuid, JSON.stringify(raw)]
    );
    await client.query(
      `
        update call_legs
        set state = 'ended',
            ended_at = coalesce(ended_at, now())
        where call_id = $1
      `,
      [callId]
    );
    if (call.contact_id) {
      await client.query(
        `
          update contacts
          set status = 'completed',
              updated_at = now()
          where id = $1
            and status = 'calling'
        `,
        [call.contact_id]
      );
    }
    if (call.agent_id && !call.agent_released_at) {
      await finishAgentCall(client, call.agent_id);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function finalizeIncompleteVoicemailPlayback(
  config: AppConfig,
  pool: pg.Pool,
  input: {
    agentId: string | null;
    agentReleased: boolean;
    callId: string;
    contactId: string | null;
    customerLegUuid: string | null;
    forceFailed?: boolean;
    hangupCause?: string;
    raw: Record<string, unknown>;
    source: string;
    terminalEventAt?: Date | null;
    terminalEventName?: string;
  }
): Promise<void> {
  const normalHangup = ["NORMAL_CLEARING", "ORIGINATOR_CANCEL"].includes(
    input.hangupCause?.toUpperCase() ?? ""
  );
  const failed = Boolean(input.forceFailed) || !normalHangup;
  const eventType = failed ? "voicemail_playback_failed" : "voicemail_playback_interrupted";
  const terminalState = failed ? "failed" : "completed";
  const outcome = failed ? "failed" : "customer_hung_up";
  const client = await pool.connect();
  try {
    await client.query("begin");
    const owner = await lockCallOwnerAgent(client, input.callId);
    if (!owner.found) {
      await client.query("rollback");
      return;
    }
    const updated = await client.query(
      `
        with stamp as (
          select clock_timestamp() as persisted_at
        )
        update calls
        set state = $2,
            outcome = $3,
            ended_at = stamp.persisted_at,
            freeswitch_terminal_at = coalesce(freeswitch_terminal_at, $4),
            terminal_persisted_at = coalesce(terminal_persisted_at, stamp.persisted_at),
            terminal_source = coalesce(terminal_source, $6),
            terminal_event_name = coalesce(terminal_event_name, $5),
            finalization_latency_ms = coalesce(finalization_latency_ms, case
              when $4::timestamptz is not null
                and $4 <= stamp.persisted_at
                and floor(extract(epoch from (stamp.persisted_at - $4)) * 1000) <= 2147483647
              then floor(extract(epoch from (stamp.persisted_at - $4)) * 1000)::integer
              else null
            end),
            updated_at = stamp.persisted_at
        from stamp
        where id = $1
          and ended_at is null
          and state in ('voicemail_drop_requested', 'voicemail_playback_started', 'agent_released')
      `,
      [
        input.callId,
        terminalState,
        outcome,
        input.terminalEventAt ?? null,
        input.terminalEventName ?? null,
        input.source
      ]
    );
    if (!updated.rowCount) {
      await client.query("rollback");
      return;
    }
    await client.query(
      `
        insert into call_events (
          call_id,
          agent_id,
          event_type,
          state,
          freeswitch_event_name,
          customer_leg_uuid,
          raw_json
        )
        values ($1, $2, $3, $4, 'CUSTOM', $5, $6::jsonb)
        on conflict do nothing
      `,
      [
        input.callId,
        owner.agentId,
        eventType,
        eventType,
        input.customerLegUuid,
        JSON.stringify({ ...input.raw, hangupCause: input.hangupCause ?? null, source: input.source })
      ]
    );
    await client.query(
      `
        update call_legs
        set state = 'ended',
            ended_at = coalesce(ended_at, now())
        where call_id = $1
      `,
      [input.callId]
    );
    if (input.contactId) {
      await client.query(
        `
          update contacts
          set status = 'new',
              updated_at = now()
          where id = $1
            and status = 'calling'
        `,
        [input.contactId]
      );
    }
    if (owner.agentId && !input.agentReleased) {
      await finishAgentCall(client, owner.agentId);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function persistVoicemailDetectionEvent(pool: pg.Pool, frame: EslFrame): Promise<void> {
  const legUuid = frame.headers["unique-id"] ?? frame.headers["variable_uuid"] ?? null;
  if (!legUuid) {
    return;
  }

  const signal = mapVoicemailDetectionSignal(frame);
  if (!signal) {
    return;
  }

  const raw = JSON.stringify({
    headers: frame.headers,
    body: frame.body
  });
  const eventUuid = getFreeSwitchEventUuid(frame);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const call = await client.query<{
      agent_id: string | null;
      call_id: string;
      call_state: string;
      customer_leg_uuid: string | null;
    }>(
      `
        select
          calls.id as call_id,
          calls.agent_id,
          calls.state as call_state,
          customer_leg.freeswitch_uuid as customer_leg_uuid
        from call_legs event_leg
        join calls on calls.id = event_leg.call_id
        left join call_legs customer_leg
          on customer_leg.call_id = calls.id
         and customer_leg.type = 'customer'
        where event_leg.freeswitch_uuid = $1
          and event_leg.type = 'customer'
          and calls.ended_at is null
          and calls.state not in ('completed', 'failed', 'canceled')
        order by calls.created_at desc
        limit 1
        for update of calls
      `,
      [legUuid]
    );
    const row = call.rows[0];
    if (!row) {
      await client.query("rollback");
      return;
    }

    const claimed = await client.query<{ id: string }>(
      `
        insert into call_events (
          call_id,
          agent_id,
          event_type,
          state,
          freeswitch_event_name,
          freeswitch_event_uuid,
          customer_leg_uuid,
          raw_json
        )
        values ($1, $2, $3, $4, 'CUSTOM', $5, $6, $7::jsonb)
        on conflict (freeswitch_event_uuid)
          where freeswitch_event_uuid is not null
          do nothing
        returning id
      `,
      [
        row.call_id,
        row.agent_id,
        signal.eventType,
        row.call_state,
        eventUuid,
        row.customer_leg_uuid ?? legUuid,
        raw
      ]
    );
    if (eventUuid && !claimed.rowCount) {
      await client.query("rollback");
      return;
    }

    await client.query(
      `
        insert into voicemail_detection_events (call_id, signal_type, confidence, raw_json)
        values ($1, $2, $3, $4::jsonb)
      `,
      [row.call_id, signal.signalType, signal.confidence, raw]
    );
    await client.query(
      `
        update calls
        set voicemail_signal_status = $2,
            updated_at = now()
        where id = $1
          and state not in ('completed', 'failed', 'canceled')
          and ($2 = 'detected' or voicemail_signal_status is null or voicemail_signal_status = 'none')
      `,
      [row.call_id, signal.status]
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function persistAgentRegistrationEvent(
  config: AppConfig,
  pool: pg.Pool,
  frame: EslFrame,
  logger?: Pick<Logger, "info">
): Promise<void> {
  const registrationEvent = mapAgentRegistrationEvent(config, frame);
  if (!registrationEvent) {
    return;
  }

  const result = await withEligibilityTransaction(pool, async (client) => {
    const affected = await client.query<{ id: string }>(
      "select id from agents where sip_username=$1 order by id",
      [registrationEvent.sipUsername]
    );
    await lockEligibilityAgents(
      client,
      affected.rows.map((a) => a.id)
    );
    return client.query<{
      id: string;
      user_id: string;
      last_registered_at: Date | null;
      last_unregistered_at: Date | null;
    }>(
      `
      update agents
      set registered = $2,
          last_registered_at = case when $2 then now() else last_registered_at end,
          last_unregistered_at = case when $2 then last_unregistered_at else now() end,
          status = case
            when $2 and status = 'offline' then 'ready'
            when not $2
              and status in ('ready', 'registered')
              and not exists (
                select 1
                from calls
                where calls.agent_id = agents.id
                  and calls.ended_at is null
                  and calls.state not in ('completed', 'failed', 'canceled')
              )
              then 'offline'
            else status
          end,
          updated_at = now()
      where sip_username = $1
      returning id, user_id, last_registered_at, last_unregistered_at
    `,
      [registrationEvent.sipUsername, registrationEvent.registered]
    );
  });
  for (const agent of result.rows) {
    logger?.info(
      {
        event: "agent_registration_updated",
        source: "sofia_event",
        eventSubclass: registrationEvent.eventSubclass,
        freeSwitchEventAt: parseFreeSwitchEventTimestamp(frame.headers),
        agentId: agent.id,
        userId: agent.user_id,
        sipUsername: registrationEvent.sipUsername,
        registered: registrationEvent.registered,
        lastRegisteredAt: agent.last_registered_at,
        lastUnregisteredAt: agent.last_unregistered_at
      },
      "Agent registration updated"
    );
  }
}

async function persistBackgroundJobEvent(config: AppConfig, pool: pg.Pool, frame: EslFrame): Promise<void> {
  const jobUuid = frame.headers["job-uuid"];
  if (!jobUuid || !isFailedBackgroundJob(frame)) {
    return;
  }

  const result = await pool.query<{
    call_id: string;
    customer_leg_uuid: string | null;
  }>(
    `
      select
        calls.id as call_id,
        call_legs.freeswitch_uuid as customer_leg_uuid
      from call_events
      join calls on calls.id = call_events.call_id
      left join call_legs on call_legs.call_id = calls.id and call_legs.type = 'customer'
      where call_events.event_type in ('freeswitch_originate_queued', 'freeswitch_agent_bridge_originate_queued')
        and call_events.raw_json ->> 'jobUuid' = $1
      order by call_events.created_at desc
      limit 1
    `,
    [jobUuid]
  );
  const row = result.rows[0];
  if (!row) {
    return;
  }

  const raw = JSON.stringify({
    headers: frame.headers,
    body: frame.body
  });

  await finalizeCallTransaction(pool, {
    callId: row.call_id,
    event: {
      apiCommandName: frame.headers["job-command"] ?? "bgapi originate",
      customerLegUuid: row.customer_leg_uuid,
      eventType: "freeswitch_background_job_failed",
      freeswitchEventName: "BACKGROUND_JOB",
      freeswitchEventUuid: getFreeSwitchEventUuid(frame),
      raw: JSON.parse(raw) as Record<string, unknown>,
      state: "failed"
    },
    persistEventWhenAlreadyFinalized: true,
    resolve: () => ({ outcome: "failed", state: "failed" }),
    terminal: { source: "background_job_failure" }
  });
}

interface ReconciledCallRow {
  agent_id: string | null;
  agent_leg_uuid: string | null;
  answered_at: Date | null;
  call_id: string;
  contact_id: string | null;
  created_at: Date;
  customer_leg_uuid: string | null;
  state: string;
  voicemail_drop_requested_at: Date | null;
}

export async function reconcileActiveCalls(
  config: AppConfig,
  pool: pg.Pool,
  logger: Logger,
  sendApiCommand: FreeSwitchApiCommandSender = sendFreeSwitchApiCommand
): Promise<void> {
  const result = await pool.query<ReconciledCallRow>(
    `
      select
        calls.id as call_id,
        calls.agent_id,
        calls.contact_id,
        calls.state,
        calls.answered_at,
        calls.created_at,
        calls.voicemail_drop_requested_at,
        agent_leg.freeswitch_uuid as agent_leg_uuid,
        customer_leg.freeswitch_uuid as customer_leg_uuid
      from calls
      left join call_legs agent_leg on agent_leg.call_id = calls.id and agent_leg.type = 'agent'
      left join call_legs customer_leg on customer_leg.call_id = calls.id and customer_leg.type = 'customer'
      where calls.ended_at is null
        and calls.state not in ('completed', 'failed', 'canceled')
      order by calls.created_at asc
    `
  );

  let closed = 0;
  let missing = 0;
  let errors = 0;
  for (const call of result.rows) {
    try {
      // Native H01 recovery must resolve old senders and concrete legs. The
      // legacy uuid_exists heuristic cannot establish either guarantee.
      if (await isCoordinatedCall(pool, call.call_id)) continue;
      const customerExists = await freeSwitchUuidExists(config, call.customer_leg_uuid, sendApiCommand);
      if (isVoicemailDropActiveState(call.state)) {
        if (customerExists) {
          const requestTimedOut =
            call.state === "voicemail_drop_requested" &&
            call.voicemail_drop_requested_at !== null &&
            Date.now() - call.voicemail_drop_requested_at.getTime() >=
              (config.VOICEMAIL_DROP_START_TIMEOUT_SECONDS ?? 120) * 1000;
          if (requestTimedOut) {
            await abortTimedOutVoicemailDrop(config, pool, call, logger, sendApiCommand);
            closed += 1;
            continue;
          }
          if (call.state === "voicemail_playback_started") {
            await releaseAgentAfterVoicemailPlaybackStarts(
              config,
              pool,
              {
                agentId: call.agent_id,
                agentLegUuid: call.agent_leg_uuid,
                callId: call.call_id,
                customerLegUuid: call.customer_leg_uuid
              },
              sendApiCommand
            );
          }
          continue;
        }
        missing += 1;
        await finalizeIncompleteVoicemailPlayback(config, pool, {
          agentId: call.agent_id,
          agentReleased: call.state === "agent_released",
          callId: call.call_id,
          contactId: call.contact_id,
          customerLegUuid: call.customer_leg_uuid,
          forceFailed: true,
          raw: { stateBeforeReconciliation: call.state },
          source: "esl_reconnect_reconciliation"
        });
        closed += 1;
        continue;
      }

      // Originate reserves UUIDs before both channels necessarily exist. Let the
      // existing watchdog own young calls so reconnect recovery does not race it.
      if (Date.now() - call.created_at.getTime() < 60_000 || customerExists) {
        continue;
      }
      missing += 1;

      const agentExists = await freeSwitchUuidExists(config, call.agent_leg_uuid, sendApiCommand);
      if (agentExists && call.agent_leg_uuid) {
        try {
          await sendApiCommand(config, `uuid_kill ${call.agent_leg_uuid}`);
        } catch (error) {
          logger.warn(
            { callId: call.call_id, message: error instanceof Error ? error.message : String(error) },
            "failed to release orphaned agent leg during reconciliation"
          );
        }
      }
      await finalizeMissingActiveCall(config, pool, call);
      closed += 1;
    } catch (error) {
      errors += 1;
      logger.warn(
        { callId: call.call_id, message: error instanceof Error ? error.message : String(error) },
        "failed to reconcile active call"
      );
    }
  }

  let repaired = 0;
  try {
    repaired = await repairFinalizedCallConsistency(pool);
  } catch (error) {
    errors += 1;
    logger.warn(
      { message: error instanceof Error ? error.message : String(error) },
      "failed to repair finalized call consistency"
    );
  }

  await pool.query(
    `
      update telephony_observability_state
      set active_calls_db_count = $1,
          active_calls_missing_in_freeswitch = $2,
          active_calls_closed_last_run = $3,
          active_call_reconcile_status = $4,
          active_calls_reconciled_at = clock_timestamp(),
          updated_at = now()
      where singleton = true
    `,
    [result.rows.length, missing, closed, errors > 0 ? "partial" : "ok"]
  );

  logger.info(
    { checked: result.rows.length, closed, errors, missing, repaired },
    "FreeSWITCH active-call reconciliation completed"
  );
}

export async function repairFinalizedCallConsistency(pool: pg.Pool, limit = 100): Promise<number> {
  const candidates = await pool.query<{ call_id: string }>(
    `
      select calls.id as call_id
      from calls
      left join agents on agents.id = calls.agent_id
      left join contacts on contacts.id = calls.contact_id
      where (calls.ended_at is not null or calls.state in ('completed', 'failed', 'canceled'))
        and (
          (calls.ended_at is null and calls.state in ('completed', 'failed', 'canceled'))
          or (
            calls.ended_at is not null
            and (calls.state not in ('completed', 'failed', 'canceled') or calls.outcome is null)
          )
          or (
            contacts.status = 'calling'
            and not exists (
              select 1
              from calls newer_active_call
              where newer_active_call.contact_id = calls.contact_id
                and newer_active_call.id <> calls.id
                and newer_active_call.ended_at is null
                and newer_active_call.state not in ('completed', 'failed', 'canceled')
            )
          )
          or exists (
            select 1
            from call_legs
            where call_legs.call_id = calls.id
              and (call_legs.state <> 'ended' or call_legs.ended_at is null)
          )
          or (
            agents.status = 'in_call'
            and not exists (
              select 1
              from calls active_call
              where active_call.agent_id = calls.agent_id
                and active_call.ended_at is null
                and active_call.state not in ('completed', 'failed', 'canceled', 'agent_released')
            )
          )
        )
      order by coalesce(calls.ended_at, calls.updated_at) asc
      limit $1
    `,
    [limit]
  );

  let repaired = 0;
  for (const candidate of candidates.rows) {
    if (await repairFinalizedCallTransaction(pool, candidate.call_id)) {
      repaired += 1;
    }
  }
  return repaired;
}

async function abortTimedOutVoicemailDrop(
  config: AppConfig,
  pool: pg.Pool,
  call: ReconciledCallRow,
  logger: Logger,
  sendApiCommand: FreeSwitchApiCommandSender
): Promise<void> {
  if (call.customer_leg_uuid) {
    await sendApiCommand(config, `uuid_kill ${call.customer_leg_uuid}`);
  }
  if (call.agent_leg_uuid) {
    try {
      await sendApiCommand(config, `uuid_kill ${call.agent_leg_uuid}`);
    } catch (error) {
      if (!/no such channel/i.test(error instanceof Error ? error.message : String(error))) {
        logger.warn(
          { callId: call.call_id, message: error instanceof Error ? error.message : String(error) },
          "failed to release agent leg after a timed-out voicemail drop"
        );
      }
    }
  }
  await finalizeIncompleteVoicemailPlayback(config, pool, {
    agentId: call.agent_id,
    agentReleased: false,
    callId: call.call_id,
    contactId: call.contact_id,
    customerLegUuid: call.customer_leg_uuid,
    forceFailed: true,
    raw: {
      requestedAt: call.voicemail_drop_requested_at?.toISOString() ?? null,
      timeoutSeconds: config.VOICEMAIL_DROP_START_TIMEOUT_SECONDS ?? 120
    },
    source: "reconciliation_voicemail_start_timeout"
  });
}

async function freeSwitchUuidExists(
  config: AppConfig,
  uuid: string | null,
  sendApiCommand: FreeSwitchApiCommandSender
): Promise<boolean> {
  if (!uuid) {
    return false;
  }
  const response = await sendApiCommand(config, `uuid_exists ${uuid}`);
  return response.body.trim().toLowerCase().startsWith("true");
}

async function finalizeMissingActiveCall(
  _config: AppConfig,
  pool: pg.Pool,
  call: ReconciledCallRow
): Promise<void> {
  await finalizeCallTransaction(pool, {
    callId: call.call_id,
    event: {
      agentLegUuid: call.agent_leg_uuid,
      apiCommandName: "uuid_exists",
      customerLegUuid: call.customer_leg_uuid,
      eventType: "freeswitch_reconciliation_closed_missing_call",
      raw: { answered: Boolean(call.answered_at) },
      state: call.answered_at ? "completed" : "failed"
    },
    resolve: (lockedCall) => {
      const outcome = lockedCall.answeredAt ? "customer_hung_up" : "failed";
      return {
        outcome,
        state: outcome === "failed" ? "failed" : "completed"
      };
    },
    terminal: { source: "active_call_reconciliation" }
  });
}

function extractFrames(buffer: string): { frames: EslFrame[]; rest: string } {
  const frames: EslFrame[] = [];
  let rest = buffer;

  while (true) {
    const headerEnd = rest.indexOf("\n\n");
    if (headerEnd === -1) {
      break;
    }

    const headers = parseHeaders(rest.slice(0, headerEnd));
    const contentLength = Number(headers["content-length"] ?? 0);
    const bodyStart = headerEnd + 2;
    const bodyEnd = bodyStart + contentLength;
    if (contentLength > 0 && Buffer.byteLength(rest.slice(bodyStart), "utf8") < contentLength) {
      break;
    }

    const frame = {
      headers,
      body: contentLength > 0 ? rest.slice(bodyStart, bodyEnd) : (headers["reply-text"] ?? "")
    };
    frames.push(unwrapPlainEvent(frame));
    rest = rest.slice(contentLength > 0 ? bodyEnd : bodyStart);
  }

  return { frames, rest };
}

function unwrapPlainEvent(frame: EslFrame): EslFrame {
  if (frame.headers["content-type"] !== "text/event-plain") {
    return frame;
  }

  const separator = frame.body.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
  const headerEnd = frame.body.indexOf(separator);
  if (headerEnd === -1) {
    return frame;
  }

  const eventHeaders = parseHeaders(frame.body.slice(0, headerEnd));
  if (!eventHeaders["event-name"]) {
    return frame;
  }

  // Native CUSTOM subclasses are percent-encoded by event-plain. Normalize
  // once at the wire boundary so every lifecycle consumer sees the same token.
  if (eventHeaders["event-subclass"])
    eventHeaders["event-subclass"] = normalizedEventSubclass({ headers: eventHeaders, body: "" });
  return {
    headers: {
      ...frame.headers,
      ...eventHeaders
    },
    body: frame.body.slice(headerEnd + separator.length)
  };
}

function parseHeaders(value: string): Record<string, string> {
  return Object.fromEntries(
    value
      .split(/\r?\n/)
      .map((line) => {
        const separator = line.indexOf(":");
        if (separator === -1) {
          return null;
        }
        return [line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim()];
      })
      .filter((entry): entry is [string, string] => Boolean(entry))
  );
}

function isVoicemailDetectionEvent(frame: EslFrame): boolean {
  const eventSubclass = normalizedEventSubclass(frame);
  if (eventSubclass === "avmd::beep") {
    return true;
  }
  if (eventSubclass.includes("amd")) {
    return true;
  }
  return Object.entries(frame.headers).some(([key, value]) => {
    const normalizedKey = key.toLowerCase();
    return (
      normalizedKey.includes("amd") ||
      normalizedKey.includes("beep") ||
      value.toLowerCase().includes("voicemail")
    );
  });
}

function isAgentRegistrationEvent(frame: EslFrame): boolean {
  const eventSubclass = normalizedEventSubclass(frame);
  return (
    eventSubclass === "sofia::register" ||
    eventSubclass === "sofia::unregister" ||
    eventSubclass === "sofia::expire"
  );
}

function mapAgentRegistrationEvent(config: AppConfig, frame: EslFrame): AgentRegistrationEvent | null {
  const eventSubclass = normalizedEventSubclass(frame);
  if (
    eventSubclass !== "sofia::register" &&
    eventSubclass !== "sofia::unregister" &&
    eventSubclass !== "sofia::expire"
  ) {
    return null;
  }

  const profileName = firstHeader(frame.headers, ["profile-name", "sofia-profile-name", "profile"]);
  if (profileName && profileName !== AGENT_SIP_PROFILE) {
    return null;
  }

  const domain = firstHeader(frame.headers, ["from-host", "domain-name", "realm", "sip-auth-realm"]);
  if (domain && domain !== config.FREESWITCH_DOMAIN) {
    return null;
  }

  const sipUsername = firstHeader(frame.headers, [
    "from-user",
    "username",
    "user-name",
    "sip-auth-username",
    "user"
  ]);
  if (!sipUsername) {
    return null;
  }

  return {
    eventSubclass,
    registered: eventSubclass === "sofia::register",
    sipUsername
  };
}

function mapVoicemailDetectionSignal(frame: EslFrame): {
  confidence: number | null;
  eventType: string;
  signalType: string;
  status: "possible" | "detected";
} | null {
  const eventSubclass = normalizedEventSubclass(frame);
  if (eventSubclass === "avmd::beep") {
    return {
      confidence: null,
      eventType: "voicemail_beep_detected",
      signalType: "beep",
      status: "detected"
    };
  }

  const values = Object.values(frame.headers).join(" ").toLowerCase();
  const result =
    frame.headers["amd-result"] ??
    frame.headers["amd-status"] ??
    frame.headers["answering-machine-detection"] ??
    frame.headers["machine"] ??
    "";
  const normalizedResult = result.toLowerCase();

  if (normalizedResult.includes("human") || values.includes("amd_status=human")) {
    return null;
  }

  if (
    eventSubclass.includes("amd") &&
    (normalizedResult.includes("machine") ||
      normalizedResult.includes("voicemail") ||
      normalizedResult.includes("answering") ||
      values.includes("machine") ||
      values.includes("voicemail"))
  ) {
    return {
      confidence: parseConfidence(frame.headers["amd-confidence"] ?? frame.headers["confidence"]),
      eventType: "voicemail_machine_detected",
      signalType: "machine",
      status: "detected"
    };
  }

  if (eventSubclass.includes("amd")) {
    return {
      confidence: parseConfidence(frame.headers["amd-confidence"] ?? frame.headers["confidence"]),
      eventType: "voicemail_machine_possible",
      signalType: "machine_possible",
      status: "possible"
    };
  }

  return null;
}

function parseConfidence(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizedEventSubclass(frame: EslFrame): string {
  const value = frame.headers["event-subclass"] ?? "";
  try {
    return decodeURIComponent(value).toLowerCase();
  } catch {
    return value.toLowerCase();
  }
}

function firstHeader(headers: Record<string, string>, keys: string[]): string | null {
  for (const key of keys) {
    const value = headers[key]?.trim();
    if (value) {
      return value;
    }
  }
  return null;
}

function mapEventToCallState(eventName: string, hangupCause?: string, legType = "customer"): string {
  if (eventName === "CHANNEL_ANSWER" && legType === "agent") {
    return "agent_answered";
  }
  if ((eventName === "CHANNEL_ANSWER" && legType === "customer") || eventName === "CHANNEL_BRIDGE") {
    return "bridged";
  }
  if (eventName === "CHANNEL_PROGRESS" && legType === "customer") {
    return "customer_ringing";
  }
  if (isTerminalEvent(eventName)) {
    if (legType === "agent") {
      return "agent_released";
    }
    return mapHangupCauseToOutcome(hangupCause) === "failed" ? "failed" : "completed";
  }
  return "customer_dialing";
}

function mapEventToLegState(eventName: string): string {
  if (eventName === "CHANNEL_ANSWER" || eventName === "CHANNEL_BRIDGE") {
    return "answered";
  }
  if (isTerminalEvent(eventName)) {
    return "ended";
  }
  return "started";
}

function mapHangupCauseToOutcome(hangupCause?: string): string {
  const normalized = hangupCause?.toUpperCase() ?? "";
  if (["NORMAL_CLEARING", "ORIGINATOR_CANCEL"].includes(normalized)) {
    return "customer_hung_up";
  }
  if (["USER_BUSY"].includes(normalized)) {
    return "busy";
  }
  if (["NO_ANSWER", "NO_USER_RESPONSE", "CALL_REJECTED", "ALLOTTED_TIMEOUT"].includes(normalized)) {
    return "not_answered";
  }
  return "failed";
}

function contactStatusForOutcome(
  outcome:
    | "answered"
    | "busy"
    | "customer_hung_up"
    | "failed"
    | "not_answered"
    | "voicemail_detected"
    | "voicemail_dropped"
    | "agent_canceled"
): "completed" | "new" {
  return contactStatusForCallOutcome(outcome);
}

function isVoicemailDropActiveState(state: string): boolean {
  return (VOICEMAIL_DROP_ACTIVE_STATES as readonly string[]).includes(state);
}

function isFailedBackgroundJob(frame: EslFrame): boolean {
  return frame.body.trimStart().startsWith("-ERR");
}

function isTerminalEvent(eventName: string): boolean {
  return (
    eventName === "CHANNEL_HANGUP" ||
    eventName === "CHANNEL_HANGUP_COMPLETE" ||
    eventName === "CHANNEL_DESTROY"
  );
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function getFreeSwitchEventUuid(frame: EslFrame): string | null {
  const eventUuid = frame.headers["event-uuid"]?.trim();
  return eventUuid && isUuid(eventUuid) ? eventUuid.toLowerCase() : null;
}

export const __testing = {
  buildCallRecordingPath,
  eventNames: freeSwitchEventSubscription,
  extractFrames,
  getAttemptedVoicemailDetectionModules,
  isFailedBackgroundJob,
  isTransientPersistenceError,
  isTerminalEvent,
  isUuid,
  getFreeSwitchEventUuid,
  isAgentRegistrationEvent,
  isVoicemailPlaybackEvent,
  isVoicemailDetectionEvent,
  contactStatusForOutcome,
  freeSwitchUuidExists,
  getVoicemailPlaybackCallId,
  isVoicemailDropActiveState,
  mapVoicemailPlaybackEventKind,
  mapAgentRegistrationEvent,
  mapEventToCallState,
  mapEventToLegState,
  mapHangupCauseToOutcome,
  resolveCustomerHangupOutcome,
  startCallRecording,
  startVoicemailDetection,
  releaseAgentAfterVoicemailPlaybackStarts,
  finalizeCompletedVoicemailPlayback,
  finalizeIncompleteVoicemailPlayback,
  finalizeMissingActiveCall,
  persistFreeSwitchEvent,
  mapVoicemailDetectionSignal,
  parseConfidence,
  parseHeaders
};
