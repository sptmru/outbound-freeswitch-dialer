import { BlockList, isIP } from "node:net";
import type { AppConfig } from "./config.js";
import { ingressUuid } from "./ingress-journal.js";

export const maxotelExtensionLimit = 40;
export const maxotelGatewayPattern = /^maxotel-(\d{1,12})(?:-([a-f0-9]{32}))?$/;
export const maxotelSipUsername = /^[a-zA-Z0-9_.+~-]{1,128}$/;
export const maxotelSipPassword = /^[\x20-\x7e]{1,256}$/;

export function legacyMaxotelMappings(value: string) {
  const mappings = new Map<string, string>();
  const agents = new Set<string>();
  for (const mapping of value ? value.split(",") : []) {
    const [extension, agentId, extra] = mapping.toLowerCase().split(":");
    if (
      !extension ||
      !/^\d{1,12}$/.test(extension) ||
      !ingressUuid.test(agentId ?? "") ||
      extra !== undefined ||
      mappings.has(extension) ||
      agents.has(agentId!)
    )
      throw new Error("Invalid MAXOTEL_AGENT_EXTENSIONS");
    mappings.set(extension, agentId!);
    agents.add(agentId!);
  }
  if (mappings.size > maxotelExtensionLimit) throw new Error("Too many MAXOTEL_AGENT_EXTENSIONS");
  return mappings;
}

export function validateManagedMaxotel(config: AppConfig) {
  if (!config.SIP_SECRET_ENCRYPTION_KEY)
    throw new Error("Managed MaxoTel requires SIP_SECRET_ENCRYPTION_KEY");
  const proxy = /^([a-zA-Z0-9.-]{1,253}|\[[a-fA-F0-9:]+\])(?::([1-9][0-9]{0,4}))?$/.exec(
    config.MAXOTEL_SIP_PROXY
  );
  if (!proxy || Number(proxy[2] ?? "5060") > 65535)
    throw new Error("Invalid MAXOTEL_SIP_PROXY for managed MaxoTel");
}

export function maxotelConfiguration(config: AppConfig) {
  if (!config.MAXOTEL_ENABLED) return null;
  if (!config.CALL_COORDINATION_ENABLED || !config.FREESWITCH_ESL_ENABLED)
    throw new Error("MaxoTel requires coordinated call control and ESL");

  const managed = config.MAXOTEL_PROVISIONING === "managed";
  if (managed) validateManagedMaxotel(config);
  const mappings = managed
    ? new Map<string, string>()
    : legacyMaxotelMappings(config.MAXOTEL_AGENT_EXTENSIONS);
  if (!managed && !mappings.size) throw new Error("Invalid MAXOTEL_AGENT_EXTENSIONS");
  if (config.PCAP_CAPTURE_ENABLED) throw new Error("MaxoTel requires PCAP_CAPTURE_ENABLED=false");

  const trusted = new BlockList();
  for (const cidr of config.MAXOTEL_TRUSTED_CIDRS.split(",")) {
    const [address, prefix] = cidr.split("/");
    const family = ipFamily(address);
    if (
      !family ||
      !/^[1-9]\d{0,2}$/.test(prefix ?? "") ||
      cidr.split("/").length !== 2 ||
      Number(prefix) > (family === "ipv4" ? 32 : 128)
    )
      throw new Error("Invalid MAXOTEL_TRUSTED_CIDRS");
    trusted.addSubnet(address!, Number(prefix), family);
  }
  const header = (name: string) => {
    if (!name) return null;
    if (!/^X-[a-z\d-]{1,60}$/i.test(name) || /^X-Outbound-Dialer-/i.test(name))
      throw new Error("Invalid MaxoTel metadata header name");
    return `variable_sip_h_${name.toLowerCase()}`;
  };
  return {
    managed,
    mappings,
    trusts(address: string | undefined) {
      const family = ipFamily(address);
      return Boolean(family && trusted.check(address!, family));
    },
    didHeader: header(config.MAXOTEL_DID_HEADER),
    queueHeader: header(config.MAXOTEL_QUEUE_HEADER),
    callIdHeader: header(config.MAXOTEL_CALL_ID_HEADER)
  };
}

function ipFamily(address: string | undefined) {
  const family = isIP(address ?? "");
  return family === 4 ? "ipv4" : family === 6 ? "ipv6" : null;
}

export type MaxotelConfiguration = NonNullable<ReturnType<typeof maxotelConfiguration>>;
