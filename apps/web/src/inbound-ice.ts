// The initial service INVITE has one audio m-line. FreeSWITCH tries
// non-relay candidates first, even when a TURN allocation is already ready.
// Prefer the available relay here and keep normal SDP when TURN is unavailable.
export function preferRelayInInboundAnswer(sdp: string): string {
  const lines = sdp.split("\r\n");
  if (lines.filter((line) => line.startsWith("m=")).length !== 1 || !lines.includes("a=rtcp-mux")) return sdp;
  const relay = /^a=candidate:\S+ 1 UDP \d+ ([0-9a-f:.]+) ([1-9]\d*) typ relay(?: |$)/i;
  const relays = new Set(
    lines.filter((line) => {
      const candidate = relay.exec(line);
      return candidate && isWanAddress(candidate[1]);
    })
  );
  const match = relay.exec(relays.values().next().value ?? "");
  const audio = lines.findIndex((line) => /^m=audio [1-9]\d* /.test(line));
  if (!match || audio === -1) return sdp;
  const [, address, port] = match;
  const connection = `c=IN IP${address.includes(":") ? "6" : "4"} ${address}`;
  lines[audio] = lines[audio].replace(/^m=audio \d+/, `m=audio ${port}`);
  const connectionLine = lines.findIndex((line, index) => index > audio && line.startsWith("c="));
  if (connectionLine === -1) lines.splice(audio + 1, 0, connection);
  else lines[connectionLine] = connection;
  return lines.filter((line) => !line.startsWith("a=candidate:") || relays.has(line)).join("\r\n");
}

function isWanAddress(address: string) {
  // Keep the unmodified SDP for private-only relays. The product FreeSWITCH
  // profile uses wan.auto for initial candidate selection.
  if (address.includes(":")) return /^[23][0-9a-f]{3}:/i.test(address);
  const [first, second] = address.split(".").map(Number);
  return (
    first > 0 &&
    first < 224 &&
    first !== 10 &&
    first !== 127 &&
    !(first === 100 && second >= 64 && second <= 127) &&
    !(first === 169 && second === 254) &&
    !(first === 172 && second >= 16 && second <= 31) &&
    !(first === 192 && second === 168)
  );
}
