import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicUser } from "./types";

const mocks = vi.hoisted(() => ({
  fetchProvisioning: vi.fn(),
  fetchDesk: vi.fn(),
  authorizeInvite: vi.fn(),
  prepareMedia: vi.fn(),
  createHandler: vi.fn(),
  closeHandler: vi.fn(),
  coldHandler: vi.fn(),
  createDesk: vi.fn(),
  updateDesk: vi.fn(),
  leaveDesk: vi.fn(),
  register: vi.fn(),
  registerers: [] as Array<{ stateListener?: (state: string) => void }>,
  start: vi.fn(),
  reconnect: vi.fn(),
  stop: vi.fn(),
  submitTelemetry: vi.fn(),
  unregister: vi.fn(),
  userAgents: [] as Array<{
    options: {
      delegate?: { onInvite?: (invitation: never) => void; onDisconnect?: (error?: Error) => void };
      sessionDescriptionHandlerFactory?: (invitation: unknown) => unknown;
    };
  }>
}));

vi.mock("./api", () => ({
  fetchSoftphoneProvisioning: mocks.fetchProvisioning,
  fetchAgentDesk: mocks.fetchDesk,
  authorizeServiceInvite: mocks.authorizeInvite,
  prepareInboundMedia: mocks.prepareMedia,
  createDeskSession: mocks.createDesk,
  updateDeskSession: mocks.updateDesk,
  leaveDeskSession: mocks.leaveDesk,
  submitBrowserMediaTelemetry: mocks.submitTelemetry
}));

vi.mock("./browser-media", () => ({
  BrowserMediaTelemetryCollector: class {
    async sample() {}
    snapshot() {
      return { schemaVersion: 1, sampleCount: 6 };
    }
  },
  microphoneConstraints: { echoCancellation: true }
}));

vi.mock("sip.js", () => {
  class UserAgent {
    static makeURI() {
      return { user: "agent" };
    }

    options: {
      delegate?: { onInvite?: (invitation: never) => void; onDisconnect?: (error?: Error) => void };
    };

    constructor(options: { delegate?: { onInvite?: (invitation: never) => void } }) {
      this.options = options;
      mocks.userAgents.push(this);
    }

    start() {
      return mocks.start();
    }

    reconnect() {
      return mocks.reconnect();
    }

    stop() {
      return mocks.stop();
    }

    getLogger() {}
  }

  class Registerer {
    stateChange: { addListener: (listener: (state: string) => void) => void };

    constructor() {
      const record: { stateListener?: (state: string) => void } = {};
      mocks.registerers.push(record);
      this.stateChange = {
        addListener: (listener) => {
          record.stateListener = listener;
        }
      };
    }

    register(options: unknown) {
      return mocks.register(options);
    }

    unregister() {
      return mocks.unregister();
    }
  }

  return {
    Invitation: class {},
    Registerer,
    RegistererState: { Registered: "Registered", Terminated: "Terminated", Unregistered: "Unregistered" },
    SessionState: { Established: "Established", Terminated: "Terminated" },
    UserAgent,
    Web: {
      SessionDescriptionHandler: class {
        constructor(_logger?: unknown, _factory?: unknown, options?: unknown) {
          mocks.createHandler(this, options);
        }

        peerConnection = Object.assign(new EventTarget(), { iceGatheringState: "gathering" });
        iceGatheringComplete = vi.fn();
        getDescription = vi.fn();
        close = () => mocks.closeHandler(this);
      },
      defaultMediaStreamFactory: () => undefined,
      defaultPeerConnectionConfiguration: () => ({}),
      defaultSessionDescriptionHandlerFactory: () => mocks.coldHandler
    }
  };
});

import { Web } from "sip.js";
import { useSoftphoneRegistration } from "./softphone";
import { rememberDeskIdentity, type DeskControl } from "./desk-session";
import { coordinatedDesk } from "./test/coordination-fixtures";

describe("softphone registration lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    window.localStorage.removeItem("outbound_dialer_audio_input_id");
    window.localStorage.removeItem("outbound_dialer_audio_output_id");
    window.localStorage.removeItem("outbound_dialer_audio_processing_profile");
    mocks.registerers.length = 0;
    mocks.userAgents.length = 0;
    mocks.start.mockResolvedValue(undefined);
    mocks.reconnect.mockResolvedValue(undefined);
    mocks.stop.mockResolvedValue(undefined);
    mocks.register.mockResolvedValue(undefined);
    mocks.unregister.mockResolvedValue(undefined);
    mocks.fetchProvisioning.mockResolvedValue(provisioning());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("preserves an established call on transport loss and confirms a refresh without a new Registered event", async () => {
    setGetUserMedia(async () => mediaStream());
    const { result, unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1));
    act(() => mocks.registerers[0].stateListener?.("Registered"));
    let changed: ((state: string) => void) | undefined;
    const invitation = {
      state: "Established",
      invite: vi.fn().mockResolvedValue(undefined),
      accept: vi.fn().mockResolvedValue(undefined),
      bye: vi.fn().mockResolvedValue(undefined),
      reject: vi.fn().mockResolvedValue(undefined),
      remoteIdentity: { displayName: "Existing call" },
      request: { getHeader: () => undefined },
      stateChange: {
        addListener: (listener: (state: string) => void) => {
          changed = listener;
        }
      }
    };
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(invitation as never);
    });
    act(() => changed?.("Established"));
    expect(result.current.callState).toBe("active");
    vi.useFakeTimers();
    act(() => mocks.userAgents[0].options.delegate?.onDisconnect?.(new Error("WSS lost")));
    expect(result.current.registered).toBe(false);
    expect(result.current.callState).toBe("active");
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(invitation.bye).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(mocks.reconnect).toHaveBeenCalledTimes(1);
    const refreshed = mocks.register.mock.calls[1][0] as { requestDelegate: { onAccept: () => void } };
    act(() => refreshed.requestDelegate.onAccept());
    expect(result.current.registered).toBe(true);
    expect(result.current.callState).toBe("active");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12000);
    });
    expect(mocks.reconnect).toHaveBeenCalledTimes(1);
    unmount();
    const calls = mocks.register.mock.calls.length;
    act(() => refreshed.requestDelegate.onAccept());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
    });
    expect(mocks.register).toHaveBeenCalledTimes(calls);
    expect(invitation.bye).toHaveBeenCalledTimes(1);
  });

  it("bounds failed reconnect attempts and preserves media after exhaustion and registration failure", async () => {
    setGetUserMedia(async () => mediaStream());
    const { result, unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1));
    const invitation = {
      state: "Established",
      invite: vi.fn().mockResolvedValue(undefined),
      accept: vi.fn().mockResolvedValue(undefined),
      bye: vi.fn().mockResolvedValue(undefined),
      reject: vi.fn().mockResolvedValue(undefined),
      remoteIdentity: { displayName: "Existing call" },
      request: { getHeader: () => undefined },
      stateChange: { addListener: vi.fn() }
    };
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(invitation as never);
    });
    vi.useFakeTimers();
    mocks.reconnect.mockRejectedValue(new Error("offline"));
    act(() => mocks.userAgents[0].options.delegate?.onDisconnect?.(new Error("WSS lost")));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(mocks.reconnect).toHaveBeenCalledTimes(5);
    expect(result.current.error).toBe("Reconnect attempts exhausted");
    act(() => mocks.registerers[0].stateListener?.("Terminated"));
    expect(invitation.bye).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
    unmount();
  });

  it("late state changes from the previous dialog cannot clear a replacement call", async () => {
    setGetUserMedia(async () => mediaStream());
    const { result, unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.register).toHaveBeenCalled());
    const makeInvitation = () => {
      let listener: ((state: string) => void) | undefined;
      const invitation = {
        state: "Established",
        accept: vi.fn().mockResolvedValue(undefined),
        bye: vi.fn().mockResolvedValue(undefined),
        reject: vi.fn().mockResolvedValue(undefined),
        remoteIdentity: { displayName: "Call" },
        request: { getHeader: () => undefined },
        stateChange: {
          addListener: (changed: (state: string) => void) => {
            listener = changed;
          }
        }
      };
      return { invitation, emit: (state: string) => listener?.(state) };
    };
    const previous = makeInvitation(),
      current = makeInvitation();
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(previous.invitation as never);
    });
    act(() => previous.emit("Established"));
    act(() => previous.emit("Terminated"));
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(current.invitation as never);
    });
    act(() => current.emit("Established"));
    expect(result.current.callState).toBe("active");
    act(() => previous.emit("Terminated"));
    expect(result.current.callState).toBe("active");
    await act(async () => {
      await result.current.hangUpSoftphoneCall();
    });
    expect(current.invitation.bye).toHaveBeenCalledTimes(1);
    unmount();
  });

  async function nativePhone(initial: Partial<DeskControl> = {}) {
    setGetUserMedia(async () => mediaStream());
    const id = "10000000-0000-4000-8000-000000000001";
    const session = {
      id,
      revision: "1",
      bindingGeneration: "2",
      campaignId: null,
      endpointVerified: true,
      ready: true,
      expiresAt: "2099-11-15T12:00:00Z"
    };
    mocks.createDesk.mockResolvedValue({
      session,
      revision: "1",
      sip: {
        username: "desk_fixture",
        password: "fixture",
        domain: "fixture.invalid",
        websocketUrl: "wss://fixture.invalid",
        iceServers: []
      }
    });
    mocks.updateDesk.mockResolvedValue({ session, revision: "1" });
    mocks.leaveDesk.mockResolvedValue({ session: null, revision: "2" });
    const hook = renderHook(
      (control) => useSoftphoneRegistration(user, { campaignId: null, expectedRevision: null, ...control }),
      { initialProps: initial }
    );
    await waitFor(() => expect(mocks.register).toHaveBeenCalled());
    return { ...hook, session };
  }
  it.each(["vacant", "other tab"] as const)("checks ownership after not_controller (%s)", async (mode) => {
    const intervals = vi.spyOn(window, "setInterval");
    const { session, unmount } = await nativePhone({ expectedRevision: "9", occupied: false });
    const tick = intervals.mock.calls.find(([, delay]) => delay === 5000)?.[0];
    intervals.mockRestore();
    if (typeof tick !== "function") throw new Error("Missing desk heartbeat");
    const waiting = coordinatedDesk();
    waiting.coordination!.session = null;
    waiting.coordination!.slot.state = "uncertain";
    const next = coordinatedDesk();
    if (mode === "vacant") next.coordination!.session = null;
    mocks.fetchDesk.mockResolvedValueOnce(waiting).mockResolvedValueOnce(next);
    mocks.updateDesk.mockRejectedValueOnce({ body: { code: "not_controller" } });
    await act(async () => mocks.registerers[0].stateListener?.("Registered"));
    expect(mocks.fetchDesk).toHaveBeenCalledTimes(1);
    expect(mocks.createDesk).toHaveBeenCalledTimes(1);
    await act(async () => {
      tick();
    });
    expect(mocks.fetchDesk).toHaveBeenCalledTimes(2);
    if (mode === "vacant") {
      expect(mocks.createDesk).toHaveBeenCalledTimes(2);
      expect(mocks.createDesk).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: null }));
      expect(mocks.register).toHaveBeenCalledTimes(2);
    } else {
      expect(next.coordination!.session!.id).not.toBe(session.id);
      await act(async () => {
        tick();
      });
      expect(mocks.createDesk).toHaveBeenCalledTimes(1);
      expect(mocks.fetchDesk).toHaveBeenCalledTimes(2);
    }
    expect(mocks.leaveDesk).not.toHaveBeenCalled();
    unmount();
  });

  it.each([true, false])(
    "keeps the microphone closed while preparing an offer (park available=%s)",
    async (ok) => {
      const incoming = serviceInvitation();
      const offerId = incoming.headers["X-Outbound-Dialer-Operation-ID"];
      const callId = incoming.headers["X-Outbound-Dialer-Call-ID"];
      incoming.headers["X-Outbound-Dialer-Invite-Kind"] = "inbound_prepare";
      mocks.prepareMedia.mockResolvedValueOnce({ ok });
      const { result, unmount } = await nativePhone({
        expectedRevision: "1",
        prepareInboundOfferId: offerId,
        pendingInbound: { callId, deadlineAt: new Date(Date.now() + 30000).toISOString() }
      });
      const capture = vi.mocked(navigator.mediaDevices.getUserMedia);
      capture.mockClear();
      await act(async () => mocks.registerers[0].stateListener?.("Registered"));
      expect(mocks.prepareMedia).toHaveBeenCalledWith(
        offerId,
        expect.objectContaining({ expectedRevision: "1" })
      );
      expect(mocks.createHandler).toHaveBeenCalledTimes(ok ? 0 : 1);
      if (ok) {
        const silent = { stop: vi.fn() };
        vi.stubGlobal(
          "AudioContext",
          class {
            createMediaStreamDestination() {
              return { stream: { getAudioTracks: () => [silent] } };
            }
            createConstantSource() {
              return { offset: { value: 1 }, connect: vi.fn(), start: vi.fn() };
            }
            async resume() {}
            async close() {}
          }
        );
        mocks.authorizeInvite.mockImplementationOnce(async (input) => ({ authorized: true, ...input }));
        const peer = { connectionState: "connecting" };
        Object.assign(incoming.invitation, { sessionDescriptionHandler: { peerConnection: peer } });
        await act(async () => {
          await mocks.userAgents[0].options.delegate?.onInvite?.(incoming.invitation as never);
        });
        expect(incoming.invitation.accept).toHaveBeenCalledOnce();
        incoming.emit("Established");
        expect(result.current.getPreparedInboundLeg?.(offerId)).toBeUndefined();
        peer.connectionState = "connected";
        expect(result.current.getPreparedInboundLeg?.(offerId)).toBe(
          incoming.headers["X-Outbound-Dialer-Leg-ID"]
        );
        expect(result.current.getPreparedInboundLeg?.("another")).toBeUndefined();
        incoming.emit("Terminated");
        expect(silent.stop).toHaveBeenCalledOnce();
        expect(result.current.getPreparedInboundLeg?.(offerId)).toBeUndefined();
      }
      expect(capture).not.toHaveBeenCalled();
      unmount();
    }
  );

  it("only assigns gathered inbound candidates to the matching authorized dialog", async () => {
    const incoming = serviceInvitation();
    incoming.headers["X-Outbound-Dialer-Invite-Kind"] = "inbound";
    const callId = incoming.headers["X-Outbound-Dialer-Call-ID"];
    const { rerender, unmount } = await nativePhone({
      pendingInbound: { callId, deadlineAt: new Date(Date.now() + 30000).toISOString() }
    });
    await act(async () => mocks.registerers[0].stateListener?.("Registered"));
    expect(mocks.createHandler).toHaveBeenCalledWith(expect.anything(), {
      peerConnectionConfiguration: { iceCandidatePoolSize: 1, iceServers: [] }
    });
    const [prepared] = mocks.createHandler.mock.calls[0];
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(mocks.authorizeInvite).not.toHaveBeenCalled();

    const choose = mocks.userAgents[0].options.sessionDescriptionHandlerFactory!;
    expect(choose(incoming.invitation)).not.toBe(prepared);
    rerender({ connectingInboundCallId: callId });
    expect(mocks.closeHandler).not.toHaveBeenCalled();
    mocks.authorizeInvite.mockImplementationOnce(async (input) => ({ authorized: true, ...input }));
    let selected: unknown;
    incoming.invitation.accept.mockImplementationOnce(async () => {
      selected = choose(incoming.invitation);
    });
    await act(async () => mocks.userAgents[0].options.delegate?.onInvite?.(incoming.invitation as never));
    expect(incoming.invitation.accept).toHaveBeenCalledTimes(1);
    expect(selected).toBe(prepared);
    expect(choose(incoming.invitation)).not.toBe(prepared);
    unmount();
    expect(mocks.closeHandler).not.toHaveBeenCalled();
  });

  it("closes the prepared peer when the incoming offer disappears", async () => {
    const { rerender, unmount } = await nativePhone({
      pendingInbound: {
        callId: serviceInvitation().headers["X-Outbound-Dialer-Call-ID"],
        deadlineAt: new Date(Date.now() + 30000).toISOString()
      }
    });
    await act(async () => mocks.registerers[0].stateListener?.("Registered"));
    expect(mocks.createHandler).toHaveBeenCalledTimes(1);
    rerender({});
    expect(mocks.closeHandler).toHaveBeenCalledTimes(1);
    expect(mocks.authorizeInvite).not.toHaveBeenCalled();
    unmount();
    expect(mocks.closeHandler).toHaveBeenCalledTimes(1);
  });
  function serviceInvitation(operation = "20000000-0000-4000-8000-000000000001") {
    let listener: ((state: string) => void) | undefined;
    const headers: Record<string, string> = {
      "X-Outbound-Dialer-Call-ID": "30000000-0000-4000-8000-000000000001",
      "X-Outbound-Dialer-Operation-ID": operation,
      "X-Outbound-Dialer-Desk-Session-ID": "10000000-0000-4000-8000-000000000001",
      "X-Outbound-Dialer-Binding-Generation": "2",
      "X-Outbound-Dialer-Leg-ID": "40000000-0000-4000-8000-000000000001",
      "Call-ID": "real-dialog@fixture"
    };
    const invitation = {
      state: "Initial",
      accept: vi.fn().mockResolvedValue(undefined),
      reject: vi.fn().mockResolvedValue(undefined),
      bye: vi.fn().mockResolvedValue(undefined),
      remoteIdentity: { displayName: "Service" },
      request: { getHeader: (key: string) => headers[key] },
      stateChange: {
        addListener: (fn: (state: string) => void) => {
          listener = fn;
        }
      },
      delegate: {} as {
        onRefer?: (r: { reject: () => Promise<void> }) => void;
        onSessionDescriptionHandler?: (handler: Web.SessionDescriptionHandler) => void;
      }
    };
    return {
      invitation,
      headers,
      emit: (state: string) => {
        invitation.state = state;
        listener?.(state);
      }
    };
  }
  it("E04.1: rejects uncorrelated, wrong-session, stale-binding and server-denied service INVITEs without media", async () => {
    const { unmount, result } = await nativePhone();
    for (const key of [
      "X-Outbound-Dialer-Call-ID",
      "X-Outbound-Dialer-Desk-Session-ID",
      "X-Outbound-Dialer-Binding-Generation"
    ]) {
      const s = serviceInvitation();
      s.headers[key] = "wrong";
      await act(async () => {
        mocks.userAgents[0].options.delegate?.onInvite?.(s.invitation as never);
      });
      expect(s.invitation.reject).toHaveBeenCalled();
      expect(s.invitation.accept).not.toHaveBeenCalled();
    }
    expect(mocks.authorizeInvite).not.toHaveBeenCalled();
    mocks.authorizeInvite.mockRejectedValue(new Error("not accepted"));
    const s = serviceInvitation();
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(s.invitation as never);
    });
    expect(s.invitation.reject).toHaveBeenCalled();
    expect(s.invitation.accept).not.toHaveBeenCalled();
    expect(result.current.callState).toBe("none");
    unmount();
  });
  it("G04.2: final delayed telemetry retains the SIP leg captured before ownership changes", async () => {
    const { unmount } = await nativePhone();
    mocks.submitTelemetry.mockResolvedValue(undefined);
    mocks.authorizeInvite.mockImplementation(async (input) => ({ authorized: true, ...input }));
    vi.stubGlobal(
      "MediaStream",
      class {
        addTrack() {}
        getTracks() {
          return [];
        }
      }
    );
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const s = serviceInvitation();
    const invitation = {
      ...s.invitation,
      sessionDescriptionHandler: { peerConnection: { getReceivers: () => [] } }
    };
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(invitation as never);
    });
    await act(async () => s.emit("Established"));
    const oldLeg = s.headers["X-Outbound-Dialer-Leg-ID"];
    expect(mocks.submitTelemetry).toHaveBeenCalledWith(
      s.headers["X-Outbound-Dialer-Call-ID"],
      expect.anything(),
      oldLeg
    );
    s.headers["X-Outbound-Dialer-Leg-ID"] = "50000000-0000-4000-8000-000000000002";
    await act(async () => s.emit("Terminated"));
    await waitFor(() => expect(mocks.submitTelemetry).toHaveBeenCalledTimes(2));
    expect(mocks.submitTelemetry.mock.calls[1][2]).toBe(oldLeg);
    unmount();
  });
  it("E04.2: INVITE before start HTTP response needs durable authorization, admits once and refuses REFER", async () => {
    const { unmount, result } = await nativePhone();
    const auth = deferred<object>();
    mocks.authorizeInvite.mockReturnValue(auth.promise);
    const first = serviceInvitation(),
      duplicate = serviceInvitation();
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(first.invitation as never);
    });
    await act(async () => {
      await result.current.answerIncomingCall();
      mocks.userAgents[0].options.delegate?.onInvite?.(duplicate.invitation as never);
    });
    expect(first.invitation.accept).not.toHaveBeenCalled();
    expect(duplicate.invitation.reject).toHaveBeenCalled();
    expect(mocks.authorizeInvite).toHaveBeenCalledTimes(1);
    const input = mocks.authorizeInvite.mock.calls[0][0];
    await act(async () => {
      auth.resolve({ authorized: true, ...input });
      await auth.promise;
    });
    expect(first.invitation.accept).toHaveBeenCalledTimes(1);
    expect(first.invitation.accept).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionDescriptionHandlerOptions: expect.objectContaining({ iceGatheringTimeout: 6000 })
      })
    );
    const reject = vi.fn().mockResolvedValue(undefined);
    first.invitation.delegate.onRefer?.({ reject });
    expect(reject).toHaveBeenCalledOnce();
    act(() => first.emit("Terminated"));
    const replay = serviceInvitation();
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(replay.invitation as never);
    });
    expect(replay.invitation.accept).not.toHaveBeenCalled();
    expect(replay.invitation.reject).toHaveBeenCalled();
    expect(mocks.authorizeInvite).toHaveBeenCalledTimes(1);
    unmount();
  });
  it.each(["inbound", "outbound"])(
    "keeps %s ICE candidates and releases gathering shortly after UDP relay is available",
    async (direction) => {
      const { unmount } = await nativePhone();
      vi.useFakeTimers();
      mocks.authorizeInvite.mockImplementationOnce(async (input) => ({ authorized: true, ...input }));
      const { headers, invitation } = serviceInvitation();
      if (direction === "inbound") headers["X-Outbound-Dialer-Invite-Kind"] = "inbound";
      const handler = new Web.SessionDescriptionHandler({} as never, vi.fn());
      const peer = handler.peerConnection!;
      const description = {
        contentType: "application/sdp",
        body: [
          "m=audio 32000 UDP/TLS/RTP/SAVPF 0",
          "c=IN IP4 192.0.2.1",
          "a=rtcp-mux",
          "a=candidate:1 1 udp 200 192.0.2.1 32000 typ srflx",
          "a=candidate:2 1 udp 100 198.51.100.1 33000 typ relay",
          ""
        ].join("\r\n")
      };
      vi.mocked(handler.getDescription).mockResolvedValue(description);
      const answer = deferred<void>();
      invitation.accept.mockImplementationOnce(() => {
        invitation.delegate.onSessionDescriptionHandler?.(handler);
        return answer.promise;
      });
      await act(async () => {
        mocks.userAgents[0].options.delegate?.onInvite?.(invitation as never);
      });
      expect(invitation.accept).toHaveBeenCalledOnce();

      const reportCandidate = (type: "srflx" | "relay") =>
        peer.dispatchEvent(
          Object.assign(new Event("icecandidate"), { candidate: { type, protocol: "udp" } })
        );
      reportCandidate("srflx");
      await vi.advanceTimersByTimeAsync(200);
      expect(handler.iceGatheringComplete).not.toHaveBeenCalled();
      reportCandidate("relay");
      await vi.advanceTimersByTimeAsync(200);
      expect(handler.iceGatheringComplete).toHaveBeenCalledOnce();
      expect(await handler.getDescription()).toEqual(description);
      await act(async () => answer.resolve());
      reportCandidate("relay");
      await vi.advanceTimersByTimeAsync(200);
      expect(handler.iceGatheringComplete).toHaveBeenCalledOnce();
      unmount();
    }
  );

  it("E04.2: cancellation while authorization is held cannot accept or clear a newer invitation", async () => {
    const { unmount, result } = await nativePhone();
    const auth = deferred<object>();
    mocks.authorizeInvite.mockReturnValueOnce(auth.promise);
    const old = serviceInvitation();
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(old.invitation as never);
    });
    const input = mocks.authorizeInvite.mock.calls[0][0];
    act(() => old.emit("Terminated"));
    mocks.authorizeInvite.mockImplementationOnce(async (input) => ({ authorized: true, ...input }));
    const next = serviceInvitation("20000000-0000-4000-8000-000000000002");
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(next.invitation as never);
    });
    expect(next.invitation.accept).toHaveBeenCalledOnce();
    await act(async () => {
      auth.resolve({ authorized: true, ...input });
      await auth.promise;
    });
    expect(old.invitation.accept).not.toHaveBeenCalled();
    expect(result.current.callState).toBe("answering");
    expect(next.invitation.bye).not.toHaveBeenCalled();
    unmount();
  });
  it("E04.2: unmount aborts authorization and rejects a late allow", async () => {
    const { unmount } = await nativePhone();
    const auth = deferred<object>();
    mocks.authorizeInvite.mockReturnValue(auth.promise);
    const s = serviceInvitation();
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(s.invitation as never);
    });
    const [input, signal] = mocks.authorizeInvite.mock.calls[0];
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => {
      auth.resolve({ authorized: true, ...input });
      await auth.promise;
    });
    expect(s.invitation.accept).not.toHaveBeenCalled();
  });
  it("E04.2: an authorization response arriving after its abort deadline cannot answer", async () => {
    const { unmount } = await nativePhone();
    vi.useFakeTimers();
    const auth = deferred<object>();
    mocks.authorizeInvite.mockReturnValue(auth.promise);
    const s = serviceInvitation();
    await act(async () => {
      mocks.userAgents[0].options.delegate?.onInvite?.(s.invitation as never);
    });
    const [input, signal] = mocks.authorizeInvite.mock.calls[0];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(signal.aborted).toBe(true);
    await act(async () => {
      auth.resolve({ authorized: true, ...input });
      await auth.promise;
    });
    expect(s.invitation.accept).not.toHaveBeenCalled();
    expect(s.invitation.reject).toHaveBeenCalled();
    unmount();
  });
  it("restores only the occupied Desk binding from this tab and waits for release before registering", async () => {
    setGetUserMedia(async () => mediaStream());
    const session = coordinatedDesk().coordination!.session!;
    rememberDeskIdentity(user.id, session);
    const unready = { ...session, ready: false, endpointVerified: false, revision: "2" };
    let confirm!: (value: { session: typeof unready; revision: string }) => void;
    mocks.updateDesk.mockReturnValue(new Promise((resolve) => (confirm = resolve)));
    mocks.createDesk.mockResolvedValue({
      session: { ...unready, id: crypto.randomUUID(), bindingGeneration: "2", revision: "2" },
      revision: "2",
      sip: {
        username: "desk_new",
        password: "fixture",
        domain: "example.test",
        websocketUrl: "wss://example.test",
        iceServers: []
      }
    });
    const options = {
      campaignId: session.campaignId,
      expectedRevision: session.revision,
      session,
      occupied: true
    };
    const { result, rerender, unmount } = renderHook((control) => useSoftphoneRegistration(user, control), {
      initialProps: options
    });
    await waitFor(() =>
      expect(mocks.updateDesk).toHaveBeenCalledWith(
        expect.objectContaining({
          deskSessionId: session.id,
          bindingGeneration: session.bindingGeneration,
          ready: false
        })
      )
    );
    expect(result.current.deskSession).toBeNull();
    await act(async () => confirm({ session: unready, revision: unready.revision }));
    expect(result.current.deskSession).toMatchObject(unready);
    expect(result.current.audioPlaybackState).toBe("unavailable");
    expect(mocks.createDesk).not.toHaveBeenCalled();
    expect(mocks.register).not.toHaveBeenCalled();
    expect(mocks.authorizeInvite).not.toHaveBeenCalled();
    rerender({ ...options, occupied: false });
    await waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1));
    expect(mocks.leaveDesk).not.toHaveBeenCalled();
    expect(mocks.createDesk).toHaveBeenCalledTimes(1);
    unmount();
  });

  it.each(["foreign tab", "expired binding", "replaced binding"])(
    "refuses occupied Desk recovery for a %s",
    async (mode) => {
      const session = coordinatedDesk().coordination!.session!;
      if (mode !== "foreign tab") rememberDeskIdentity(user.id, session);
      const current =
        mode === "expired binding"
          ? { ...session, expiresAt: new Date(Date.now() - 1).toISOString() }
          : mode === "replaced binding"
            ? { ...session, id: crypto.randomUUID(), bindingGeneration: "2" }
            : session;
      const { result } = renderHook(() =>
        useSoftphoneRegistration(user, {
          campaignId: session.campaignId,
          expectedRevision: session.revision,
          session: current,
          occupied: true
        })
      );
      expect(result.current.deskSession).toBeNull();
      expect(result.current.audioPlaybackState).toBe("unavailable");
      expect(mocks.updateDesk).not.toHaveBeenCalled();
      expect(mocks.createDesk).not.toHaveBeenCalled();
      expect(mocks.register).not.toHaveBeenCalled();
    }
  );

  it("D01 native Desk uses generation credentials, verifies after REGISTER and leaves its own binding", async () => {
    setGetUserMedia(async () => mediaStream());
    const session = {
      id: "10000000-0000-4000-8000-000000000001",
      revision: "1",
      bindingGeneration: "2",
      campaignId: null,
      endpointVerified: false,
      ready: false,
      expiresAt: "2099-11-15T12:00:00Z"
    };
    mocks.createDesk.mockResolvedValue({
      revision: "1",
      session,
      sip: {
        username: "desk_fixture",
        password: "fixture-only",
        domain: "fixture.invalid",
        websocketUrl: "wss://fixture.invalid",
        iceServers: []
      }
    });
    mocks.updateDesk.mockResolvedValue({
      revision: "2",
      session: { ...session, revision: "2", endpointVerified: true, ready: true }
    });
    mocks.leaveDesk.mockResolvedValue({ revision: "3", session: null });
    const { result, unmount } = renderHook(() =>
      useSoftphoneRegistration(user, { campaignId: null, expectedRevision: null })
    );
    await waitFor(() => expect(mocks.register).toHaveBeenCalled());
    expect(mocks.fetchProvisioning).not.toHaveBeenCalled();
    expect(mocks.userAgents[0].options).toEqual(
      expect.objectContaining({ contactName: "desk_fixture", authorizationUsername: "desk_fixture" })
    );
    expect(result.current.deskSession?.ready).toBe(false);
    await act(async () => {
      mocks.registerers[0].stateListener?.("Registered");
    });
    await waitFor(() => expect(result.current.deskSession?.ready).toBe(true));
    expect(mocks.updateDesk).toHaveBeenCalledWith(
      expect.objectContaining({ deskSessionId: session.id, bindingGeneration: "2", ready: true })
    );
    unmount();
    await waitFor(() =>
      expect(mocks.leaveDesk).toHaveBeenCalledWith(
        expect.objectContaining({ deskSessionId: session.id, expectedRevision: "2", bindingGeneration: "2" })
      )
    );
  });

  it("uses the saved microphone and processing profile for registration capture", async () => {
    window.localStorage.setItem("outbound_dialer_audio_input_id", "usb-mic");
    window.localStorage.setItem("outbound_dialer_audio_processing_profile", "headset");
    setGetUserMedia(async () => mediaStream());

    const { unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1));

    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: {
        autoGainControl: false,
        channelCount: 1,
        deviceId: { exact: "usb-mic" },
        echoCancellation: true,
        noiseSuppression: true
      },
      video: false
    });
    unmount();
  });

  it("keeps a Registered event that arrives before the initial register promise resolves", async () => {
    setGetUserMedia(async () => mediaStream());
    const request = deferred<void>();
    mocks.register.mockReturnValue(request.promise);
    const { result, unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.register).toHaveBeenCalled());
    act(() => mocks.registerers[0].stateListener?.("Registered"));
    await act(async () => {
      request.resolve();
      await request.promise;
    });
    expect(result.current.registered).toBe(true);
    unmount();
  });

  it("stops microphone tracks that resolve after the desk unmounts", async () => {
    const microphone = deferred<MediaStream>();
    const stopTrack = vi.fn();
    setGetUserMedia(() => microphone.promise);

    const { unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1));
    unmount();

    await act(async () => {
      microphone.resolve({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream);
      await microphone.promise;
    });

    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(mocks.fetchProvisioning).not.toHaveBeenCalled();
  });

  it("does not construct SIP resources when provisioning resolves after cancellation", async () => {
    setGetUserMedia(async () => mediaStream());
    const provisioningRequest = deferred<ReturnType<typeof provisioning>>();
    mocks.fetchProvisioning.mockReturnValue(provisioningRequest.promise);

    const { unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.fetchProvisioning).toHaveBeenCalledTimes(1));
    unmount();

    await act(async () => {
      provisioningRequest.resolve(provisioning());
      await provisioningRequest.promise;
    });

    expect(mocks.userAgents).toHaveLength(0);
    expect(mocks.registerers).toHaveLength(0);
  });

  it("disposes SIP resources instead of registering when start resolves after cancellation", async () => {
    setGetUserMedia(async () => mediaStream());
    const startRequest = deferred<void>();
    mocks.start.mockReturnValue(startRequest.promise);

    const { unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
    unmount();

    await act(async () => {
      startRequest.resolve();
      await startRequest.promise;
    });

    expect(mocks.unregister).toHaveBeenCalled();
    expect(mocks.stop).toHaveBeenCalled();
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it("rejects late invitations and cleans up when REGISTER resolves after cancellation", async () => {
    setGetUserMedia(async () => mediaStream());
    const registerRequest = deferred<void>();
    mocks.register.mockReturnValue(registerRequest.promise);

    const { unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1));
    const onInvite = mocks.userAgents[0]?.options.delegate?.onInvite;
    unmount();

    const reject = vi.fn().mockResolvedValue(undefined);
    onInvite?.({ reject } as never);
    await waitFor(() => expect(reject).toHaveBeenCalledTimes(1));

    await act(async () => {
      registerRequest.resolve();
      await registerRequest.promise;
    });

    expect(mocks.unregister).toHaveBeenCalled();
    expect(mocks.stop).toHaveBeenCalled();
  });

  it("closes the registerer and transport when REGISTER is rejected", async () => {
    setGetUserMedia(async () => mediaStream());
    const { result, unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1));
    const options = mocks.register.mock.calls[0]?.[0] as {
      requestDelegate?: {
        onReject?: (response: { message: { reasonPhrase: string; statusCode: number } }) => void;
      };
    };

    act(() => {
      options.requestDelegate?.onReject?.({ message: { reasonPhrase: "Forbidden", statusCode: 403 } });
    });

    await waitFor(() => expect(result.current.state).toBe("failed"));
    await waitFor(() => expect(mocks.unregister).toHaveBeenCalledTimes(1));
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("terminates an invitation whose accept resolves after leaving the desk", async () => {
    setGetUserMedia(async () => mediaStream());
    const acceptRequest = deferred<void>();
    const { unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1));
    const onInvite = mocks.userAgents[0]?.options.delegate?.onInvite;
    const reject = vi.fn().mockResolvedValue(undefined);
    const invitation = {
      accept: vi.fn().mockReturnValue(acceptRequest.promise),
      bye: vi.fn().mockResolvedValue(undefined),
      reject,
      remoteIdentity: { displayName: "Outbound call" },
      request: { getHeader: () => undefined },
      state: "Initial",
      stateChange: { addListener: vi.fn() }
    };
    onInvite?.(invitation as never);
    await waitFor(() => expect(invitation.accept).toHaveBeenCalledTimes(1));

    unmount();
    await act(async () => {
      acceptRequest.resolve();
      await acceptRequest.promise;
    });

    expect(reject.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mocks.stop).toHaveBeenCalled();
  });

  it("reports unavailable audio when SIP.js exposes no peer connection", async () => {
    setGetUserMedia(async () => mediaStream());
    const { result, unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1));
    const onInvite = mocks.userAgents[0]?.options.delegate?.onInvite;
    let sessionListener: ((state: string) => void) | undefined;
    const invitation = {
      accept: vi.fn().mockResolvedValue(undefined),
      bye: vi.fn().mockResolvedValue(undefined),
      reject: vi.fn().mockResolvedValue(undefined),
      remoteIdentity: { displayName: "Outbound call" },
      request: { getHeader: () => undefined },
      sessionDescriptionHandler: {},
      state: "Established",
      stateChange: {
        addListener: (listener: (state: string) => void) => {
          sessionListener = listener;
        }
      }
    };
    onInvite?.(invitation as never);
    await waitFor(() => expect(invitation.accept).toHaveBeenCalledTimes(1));
    act(() => sessionListener?.("Established"));

    await waitFor(() => expect(result.current.audioPlaybackState).toBe("unavailable"));
    expect(result.current.error).toMatch(/remote audio connection/);
    unmount();
  });

  it("reports blocked remote audio and retries playback after a user gesture", async () => {
    setGetUserMedia(async () => mediaStream());
    const play = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockRejectedValueOnce(new Error("Autoplay blocked"))
      .mockResolvedValue(undefined);
    vi.stubGlobal(
      "MediaStream",
      class {
        addTrack() {}
      }
    );

    const { result, unmount } = renderHook(() => useSoftphoneRegistration(user));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1));
    const onInvite = mocks.userAgents[0]?.options.delegate?.onInvite;
    let sessionListener: ((state: string) => void) | undefined;
    const invitation = {
      accept: vi.fn().mockResolvedValue(undefined),
      bye: vi.fn().mockResolvedValue(undefined),
      reject: vi.fn().mockResolvedValue(undefined),
      remoteIdentity: { displayName: "Outbound call" },
      request: { getHeader: () => undefined },
      sessionDescriptionHandler: { peerConnection: { getReceivers: () => [] } },
      stateChange: {
        addListener: (listener: (state: string) => void) => {
          sessionListener = listener;
        }
      }
    };
    onInvite?.(invitation as never);
    await waitFor(() => expect(invitation.accept).toHaveBeenCalledTimes(1));

    act(() => sessionListener?.("Established"));
    await waitFor(() => expect(result.current.audioPlaybackState).toBe("blocked"));

    await act(async () => {
      await result.current.retryRemoteAudio();
    });
    expect(play).toHaveBeenCalledTimes(2);
    expect(result.current.audioPlaybackState).toBe("playing");
    unmount();
    play.mockRestore();
  });
});

const user: PublicUser = {
  id: "99999999-9999-4999-8999-999999999999",
  email: "agent@example.com",
  name: "Agent Example",
  role: "agent",
  isActive: true
};

function provisioning() {
  return {
    sipUri: "sip:agent_1000@dialer.local",
    sipUsername: "agent_1000",
    sipPassword: "not-a-real-secret",
    displayName: "Agent Example",
    websocketUrl: "wss://dialer.example.test/freeswitch-ws",
    domain: "dialer.local",
    iceServers: []
  };
}

function mediaStream(): MediaStream {
  return { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
}

function setGetUserMedia(implementation: () => Promise<MediaStream>) {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(implementation) }
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}
