import { afterEach, expect, it, vi } from "vitest";
import type { Invitation, Web } from "sip.js";
import { submitSetupTiming } from "./api";
import { beginSetup, recordCallAction, setupTrace } from "./setup-timing";

vi.mock("./api", () => ({ submitSetupTiming: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([false, true])("measures setup on the matching leg, prepared=%s", async (silent) => {
  vi.useFakeTimers();
  const invitation = {
    request: { getHeader: (header: string) => (header.endsWith("Leg-ID") ? "leg" : "call") }
  } as unknown as Invitation;
  const pc = Object.assign(new EventTarget(), {
    connectionState: "new",
    iceGatheringState: "gathering",
    getStats: vi
      .fn()
      .mockResolvedValueOnce([
        { type: "inbound-rtp", kind: "audio", totalSamplesReceived: 40, concealedSamples: 40 }
      ])
      .mockResolvedValueOnce([
        { type: "inbound-rtp", kind: "audio", totalSamplesReceived: 120, concealedSamples: 40 }
      ])
  });
  const localMediaStream = new EventTarget();
  const action = performance.now();
  await vi.advanceTimersByTimeAsync(80);
  beginSetup(invitation);
  const trace = setupTrace(invitation)!;
  trace.observe({ peerConnection: pc, localMediaStream } as unknown as Web.SessionDescriptionHandler, silent);
  await vi.advanceTimersByTimeAsync(50);
  trace.mark("authorizedMs");
  localMediaStream.dispatchEvent(new Event("addtrack"));
  pc.connectionState = "connected";
  pc.dispatchEvent(new Event("connectionstatechange"));
  recordCallAction("call", silent ? performance.now() : action);
  recordCallAction("other", performance.now());
  const reporting = trace.report(pc as unknown as RTCPeerConnection, () => true);
  await vi.advanceTimersByTimeAsync(100);
  await reporting;
  expect(submitSetupTiming).toHaveBeenCalledWith("call", "leg", {
    actionMs: silent ? 50 : -80,
    authorizedMs: 50,
    connectedMs: 50,
    firstAudioSamplesMs: 150,
    ...(silent ? {} : { microphoneMs: 50 })
  });
});
