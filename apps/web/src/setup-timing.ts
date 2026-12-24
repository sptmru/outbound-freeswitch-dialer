import type { SetupTimings } from "@outbound-dialer/shared";
import type { Invitation, Web } from "sip.js";
import { submitSetupTiming } from "./api";

// Match the API response by call ID even when the INVITE beats the response.
const actions = new Map<string, number>();
export function recordCallAction(callId: string, at: number) {
  actions.set(callId, at);
  if (actions.size > 32) actions.delete(actions.keys().next().value!);
}

const traces = new WeakMap<Invitation, ReturnType<typeof createTrace>>();
export function beginSetup(invitation: Invitation) {
  traces.set(invitation, createTrace(invitation));
}
export function setupTrace(invitation: Invitation) {
  return traces.get(invitation);
}

function createTrace(invitation: Invitation) {
  const start = performance.now();
  const offsets: SetupTimings = {};
  const mark = (key: keyof SetupTimings) => {
    offsets[key] ??= Math.round(performance.now() - start);
  };
  function observe(handler: Web.SessionDescriptionHandler, silent: boolean) {
    const pc = handler.peerConnection;
    if (!pc) return;
    const mic = () => mark("microphoneMs");
    if (!silent) handler.localMediaStream?.addEventListener("addtrack", mic, { once: true });
    const connected = () => {
      if (pc.connectionState === "connected") mark("connectedMs");
    };
    const gathered = () => {
      if (pc.iceGatheringState === "complete") mark("gatheringCompleteMs");
    };
    pc.addEventListener("connectionstatechange", connected);
    pc.addEventListener("icegatheringstatechange", gathered);
    connected();
    gathered();
  }

  // Start only on the accepted leg. A parked silent track must not count.
  async function report(pc: RTCPeerConnection, active: () => boolean) {
    const callId = invitation.request.getHeader("X-Outbound-Dialer-Call-ID");
    const leg = invitation.request.getHeader("X-Outbound-Dialer-Leg-ID");
    if (!callId || !leg || !pc.getStats) return;
    const until = performance.now() + 12000;
    while (active() && performance.now() < until) {
      try {
        const stats = await pc.getStats();
        stats.forEach((row) => {
          if (
            row.type === "inbound-rtp" &&
            row.kind === "audio" &&
            row.totalSamplesReceived > (row.concealedSamples ?? 0)
          )
            mark("firstAudioSamplesMs");
        });
      } catch {
        break;
      }
      if (offsets.firstAudioSamplesMs !== undefined) break;
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
    // Manual start can return after the SIP answer and first media.
    for (let i = 0; i < 10 && !actions.has(callId) && active(); i++) {
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
    const action = actions.get(callId);
    if (action !== undefined && Math.abs(action - start) < 120000)
      offsets.actionMs = Math.round(action - start);
    actions.delete(callId);
    await submitSetupTiming(callId, leg, offsets);
  }
  return { mark, observe, report };
}
