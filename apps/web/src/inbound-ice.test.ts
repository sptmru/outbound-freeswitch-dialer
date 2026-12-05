import { expect, it } from "vitest";
import { preferRelayInInboundAnswer } from "./inbound-ice";

const direct = [
  "v=0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 0",
  "c=IN IP4 0.0.0.0",
  "a=rtcp-mux",
  "a=ice-ufrag:fixture",
  "a=candidate:1 1 udp 200 192.0.2.10 30000 typ srflx raddr 0.0.0.0 rport 0"
];
const relay = "a=candidate:2 1 udp 100 198.51.100.10 32000 typ relay raddr 0.0.0.0 rport 0";

it("advertises the allocated UDP relay in the initial inbound audio answer", () => {
  const sdp = preferRelayInInboundAnswer([...direct, relay, ""].join("\r\n"));
  expect(sdp).toContain("m=audio 32000 UDP/TLS/RTP/SAVPF 0\r\nc=IN IP4 198.51.100.10");
  expect(sdp).toContain("a=ice-ufrag:fixture");
  expect(sdp).toContain(relay);
  expect(sdp).not.toContain("typ srflx");
});

it("keeps all candidates when no UDP relay or no RTCP mux was negotiated", () => {
  const noRelay = [...direct, ""].join("\r\n");
  const noMux = [...direct.filter((line) => line !== "a=rtcp-mux"), relay, ""].join("\r\n");
  const privateRelay = [...direct, relay.replace("198.51.100.10", "172.20.1.10"), ""].join("\r\n");
  expect(preferRelayInInboundAnswer(noRelay)).toBe(noRelay);
  expect(preferRelayInInboundAnswer(noMux)).toBe(noMux);
  expect(preferRelayInInboundAnswer(privateRelay)).toBe(privateRelay);
});
