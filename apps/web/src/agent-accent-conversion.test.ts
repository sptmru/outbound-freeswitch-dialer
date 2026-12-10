import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentAccentConversion } from "./agent-accent-conversion";

describe("Agent Desk accent conversion startup", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["startup timeout", "the call ends"])("does not attach a late SDK when %s", async (reason) => {
    vi.useFakeTimers();
    const close = vi.fn(async () => undefined);
    vi.stubGlobal(
      "AudioContext",
      class extends EventTarget {
        resume = async () => undefined;
        close = close;
      }
    );
    const microphone = { readyState: "live", stop: vi.fn() } as unknown as MediaStreamTrack;
    const replaceTrack = vi.fn();
    const sender = { track: microphone, replaceTrack } as unknown as RTCRtpSender;
    const onFallback = vi.fn();
    const sdkSupported = vi.fn();
    class LateSdk {
      static isSupported = sdkSupported;
      init = vi.fn();
      createAccentReductionFilter = vi.fn();
      dispose = vi.fn();
    }
    let provideSdk!: (sdk: typeof LateSdk) => void;
    const loading = new Promise<typeof LateSdk>((resolve) => (provideSdk = resolve));
    const stop = startAgentAccentConversion(sender, microphone, onFallback, () => loading);

    if (reason === "startup timeout") {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onFallback).toHaveBeenCalledOnce();
      expect(microphone.stop).not.toHaveBeenCalled();
    } else {
      stop();
      expect(onFallback).not.toHaveBeenCalled();
    }

    provideSdk(LateSdk);
    await vi.advanceTimersByTimeAsync(0);
    expect(sdkSupported).not.toHaveBeenCalled();
    expect(replaceTrack).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    if (reason === "startup timeout") stop();
    expect(microphone.stop).toHaveBeenCalledOnce();
  });
});
