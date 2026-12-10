interface AccentFilter extends AudioNode {
  enable(): void;
  dispose(): void | Promise<void>;
}

interface AccentSdk {
  init(): Promise<void>;
  dispose(): void | Promise<void>;
  createAccentReductionFilter(
    options: { audioContext: AudioContext; stream: MediaStream },
    onReady: () => void,
    onDispose: () => void
  ): Promise<AccentFilter>;
}

interface AccentSdkConstructor {
  isSupported(): boolean;
  new (options: {
    params: { useAR: true; useSharedArrayBuffer: false; models: { modelAR: string } };
    callbacks: { errorCallback: () => void };
  }): AccentSdk;
}

async function loadKrispSdk(): Promise<AccentSdkConstructor> {
  const url = new URL("/krisp/krispsdk.mjs", window.location.origin).href;
  const module: { default: AccentSdkConstructor } = await import(/* @vite-ignore */ url);
  return module.default;
}

const startupTimeoutMs = 10_000;

async function dispose(resource: { dispose(): void | Promise<void> } | undefined) {
  try {
    await resource?.dispose();
  } catch {
    // Teardown must also work after a failed SDK or worker initialization.
  }
}

export function startAgentAccentConversion(
  sender: RTCRtpSender,
  microphone: MediaStreamTrack,
  onFallback: () => void,
  loadSdk = loadKrispSdk
): () => void {
  const lifetime = new AbortController();
  const finished = new Promise<void>((resolve) =>
    lifetime.signal.addEventListener("abort", () => resolve(), { once: true })
  );
  const call = new AbortController();
  const ended = new Promise<void>((resolve) =>
    call.signal.addEventListener("abort", () => resolve(), { once: true })
  );

  function fallBack() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    onFallback();
  }

  const startupTimer = window.setTimeout(fallBack, startupTimeoutMs);
  void run();

  return () => {
    call.abort();
    lifetime.abort();
    // SIP.js closes the track currently attached to the sender. This may be the filter output.
    microphone.stop();
  };

  async function run() {
    let context: AudioContext | undefined;
    let sdk: AccentSdk | undefined;
    let filter: AccentFilter | undefined;
    let processed: MediaStreamTrack | undefined;
    let source: MediaStreamAudioSourceNode | undefined;
    let destination: MediaStreamAudioDestinationNode | undefined;

    const contextChanged = () => {
      if (context?.state !== "running") fallBack();
    };

    try {
      const audioContext = new AudioContext();
      context = audioContext;
      await Promise.race([prepare(audioContext), finished]);
      if (lifetime.signal.aborted || sender.track !== microphone || microphone.readyState !== "live") return;
      processed = destination?.stream.getAudioTracks()[0];
      if (!processed || audioContext.state !== "running") throw new Error("Accent filter is unavailable");
      audioContext.addEventListener("statechange", contextChanged);
      processed.addEventListener("ended", fallBack);
      await sender.replaceTrack(processed);
      window.clearTimeout(startupTimer);
      await finished;
    } catch {
      fallBack();
    } finally {
      lifetime.abort();
      window.clearTimeout(startupTimer);
      context?.removeEventListener("statechange", contextChanged);
      filter?.removeEventListener("error", fallBack);
      filter?.removeEventListener("processorerror", fallBack);
      processed?.removeEventListener("ended", fallBack);
      if (!call.signal.aborted && processed && sender.track === processed) {
        // Keep a direct route through the graph while restoring the negotiated microphone track.
        filter?.disconnect();
        source?.disconnect();
        if (source && destination && context?.state === "running") source.connect(destination);
        const restored = await sender.replaceTrack(microphone).then(
          () => true,
          () => false
        );
        // A still-open sender can keep using the direct route until the call ends.
        if (!restored && sender.track === processed) await ended;
      }
      destination?.stream.getTracks().forEach((track) => track.stop());
      if (context) void context.close().catch(() => undefined);
      await dispose(filter);
      await dispose(sdk);
    }

    async function prepare(audioContext: AudioContext) {
      const [KrispSdk] = await Promise.all([loadSdk(), audioContext.resume()]);
      if (lifetime.signal.aborted) return;
      if (!KrispSdk.isSupported()) throw new Error("Krisp is unavailable in this browser");
      sdk = new KrispSdk({
        params: {
          useAR: true,
          useSharedArrayBuffer: false,
          models: { modelAR: "/krisp/models/modelAR.kef" }
        },
        callbacks: { errorCallback: fallBack }
      });
      await sdk.init();
      if (lifetime.signal.aborted) return;

      const stream = new MediaStream([microphone]);
      let markReady!: () => void;
      const ready = new Promise<void>((resolve) => (markReady = resolve));
      const node = await sdk.createAccentReductionFilter({ audioContext, stream }, markReady, fallBack);
      if (lifetime.signal.aborted) {
        await dispose(node);
        return;
      }
      filter = node;
      node.addEventListener("error", fallBack);
      node.addEventListener("processorerror", fallBack);
      await Promise.race([ready, finished]);
      if (lifetime.signal.aborted) return;

      source = audioContext.createMediaStreamSource(stream);
      destination = audioContext.createMediaStreamDestination();
      destination.channelCount = 1;
      source.connect(node).connect(destination);
      node.enable();
    }
  }
}
