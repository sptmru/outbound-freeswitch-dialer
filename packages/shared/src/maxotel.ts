export type MaxotelRegistrationState = "registered" | "unregistered" | "unknown";
export type MaxotelApplyState = "pending" | "deferred" | "applied" | "error";
export type MaxotelDiagnostic =
  | "switch_unavailable"
  | "configuration_failed"
  | "registration_failed"
  | "registration_pending"
  | "active_call";

export interface MaxotelAgent {
  id: string;
  userId: string;
  name: string;
  email: string;
  active: boolean;
}

export interface MaxotelExtension {
  extension: string;
  agentId: string | null;
  state: MaxotelRegistrationState;
  id?: string;
  agent?: MaxotelAgent | null;
  sipUsername?: string;
  enabled?: boolean;
  deleting?: boolean;
  revision?: number;
  appliedRevision?: number | null;
  applyState?: MaxotelApplyState;
  checkedAt?: string | null;
  diagnostic?: MaxotelDiagnostic | null;
}

export interface MaxotelExtensionsResponse {
  enabled: boolean;
  mode: "disabled" | "legacy" | "managed";
  limit: number;
  extensions: MaxotelExtension[];
  agents: MaxotelAgent[];
}

export interface MaxotelMutationRequest {
  idempotencyKey: string;
  expectedRevision: number;
}

export interface CreateMaxotelExtensionRequest {
  idempotencyKey: string;
  extension: string;
  sipUsername: string;
  sipPassword: string;
  agentId: string;
  enabled: boolean;
}

export interface UpdateMaxotelExtensionRequest extends MaxotelMutationRequest {
  sipUsername?: string;
  sipPassword?: string;
  agentId?: string;
  enabled?: boolean;
}

export interface MaxotelMutationResponse {
  id: string;
  revision: number;
}
