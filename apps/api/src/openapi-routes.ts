import { manualCallOutcomes, setupTimingFields } from "@outbound-dialer/shared";
import type { FastifySchema } from "fastify";

type JsonSchema = Record<string, unknown>;
type DocumentedRouteSchema = FastifySchema & {
  summary: string;
  description: string;
};

type RouteOptions = {
  body?: JsonSchema;
  params?: JsonSchema;
  querystring?: JsonSchema;
  success?: JsonSchema;
  successStatus?: number;
  errors?: number[];
  errorResponses?: Record<number, JsonSchema>;
  consumes?: string[];
  produces?: string[];
};

const routes = new Map<string, DocumentedRouteSchema>();

const ref = (name: string): JsonSchema => ({ $ref: `${name}#` });
const error = ref("ErrorResponse");
const emptyResponse: JsonSchema = { type: "null", description: "No response body" };
const binaryResponse: JsonSchema = { type: "string", format: "binary" };
const textResponse: JsonSchema = { type: "string" };

const uuid = (description: string): JsonSchema => ({ type: "string", format: "uuid", description });
const optionalUuid = (description: string): JsonSchema => ({
  type: "string",
  format: "uuid",
  description
});
const dateTime = (description: string): JsonSchema => ({
  type: "string",
  format: "date-time",
  description
});
const optionalString = (description: string, maxLength?: number): JsonSchema => ({
  type: "string",
  description,
  ...(maxLength ? { maxLength } : {})
});

function object(
  properties: Record<string, JsonSchema>,
  required: string[] = Object.keys(properties),
  description?: string
): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    properties,
    ...(required.length ? { required } : {}),
    ...(description ? { description } : {})
  };
}

function params(name: string, description: string): JsonSchema {
  return object({ [name]: uuid(description) });
}

function pagination(defaultPageSize = 25): Record<string, JsonSchema> {
  return {
    page: { type: "integer", minimum: 1, default: 1, description: "One-based page number" },
    pageSize: {
      type: "integer",
      minimum: 1,
      maximum: 100,
      default: defaultPageSize,
      description: "Number of items per page"
    }
  };
}

function add(
  method: string,
  url: string,
  summary: string,
  description: string,
  options: RouteOptions = {}
): void {
  const successStatus = options.successStatus ?? 200;
  const response: Record<string, JsonSchema> = {
    [successStatus]: options.success ?? emptyResponse
  };
  for (const status of options.errors ?? []) response[status] = error;
  routes.set(`${method} ${url}`, {
    summary,
    description,
    body: options.body,
    params: options.params,
    querystring: options.querystring,
    consumes: options.consumes,
    produces: options.produces,
    response: { ...response, ...options.errorResponses }
  });
}

// F01 mounts the former B05 administrative contracts.
for (const [collection, singular, save, list] of [
  ["inbound-numbers", "InboundNumberSnapshot", "SaveInboundNumberRequest", "InboundNumbersResponse"],
  ["inbound-queues", "InboundQueueSnapshot", "SaveInboundQueueRequest", "InboundQueuesResponse"],
  ["inbound-flows", "InboundFlowSnapshot", "SaveInboundFlowRequest", "InboundFlowsResponse"]
]) {
  const description =
    "Administrator-only versioned configuration. Save does not apply FreeSWITCH routing or enable provider delivery. Mutations require a body idempotencyKey and expectedRevision (null on create); PATCH replaces the full configuration. Linear flow failure continues to the next saved action; exhaustion hangs up. Referenced flows must be unassigned before disable/delete. Queue campaigns are immutable; number deletion requires disabling first. Flow deletion retains historical versions.";
  add("GET", `/admin/${collection}`, "List inbound configuration", description, {
    success: ref(list),
    errors: [401, 403, 500]
  });
  add("POST", `/admin/${collection}`, "Create inbound configuration", description, {
    body: ref(save),
    success: ref(singular),
    errors: [400, 401, 403, 409, 500]
  });
  add("PATCH", `/admin/${collection}/:id`, "Replace inbound configuration", description, {
    params: params("id", "Configuration identifier"),
    body: ref(save),
    success: ref(singular),
    errors: [400, 401, 403, 404, 409, 500]
  });
  add("DELETE", `/admin/${collection}/:id`, "Delete unreferenced inbound configuration", description, {
    params: params("id", "Configuration identifier"),
    body: ref("InboundAdminMutation"),
    success: ref("DeleteResponse"),
    errors: [400, 401, 403, 404, 409, 500]
  });
}

const maxotelPath = "/admin/maxotel/extensions";
const maxotelAgent = object({
  id: uuid("agents.id"),
  userId: uuid("users.id"),
  name: { type: "string" },
  email: { type: "string" },
  active: { type: "boolean" }
});
const maxotelNumber = { type: "string", pattern: "^[0-9]{1,12}$" };
const maxotelState = { type: "string", enum: ["registered", "unregistered", "unknown"] };
const maxotelRevision = { type: "integer", minimum: 1 };
const maxotelKey = uuid("Idempotency key. Keep it when retrying the same request.");
const maxotelMutation = { idempotencyKey: maxotelKey, expectedRevision: maxotelRevision };
const maxotelCredentials = {
  agentId: uuid("Assigned agents.id"),
  sipUsername: { type: "string", minLength: 1, maxLength: 128 },
  sipPassword: { type: "string", maxLength: 256, writeOnly: true },
  enabled: { type: "boolean" }
};

add(
  "GET",
  maxotelPath,
  "Get MaxoTel extensions",
  "Administrator-only extension assignments and observed FreeSWITCH registration. Managed settings and registration have independent lifecycles.",
  {
    success: object({
      enabled: { type: "boolean" },
      mode: { type: "string", enum: ["disabled", "legacy", "managed"] },
      limit: { type: "integer" },
      agents: { type: "array", items: maxotelAgent },
      extensions: {
        type: "array",
        items: object(
          {
            extension: maxotelNumber,
            agentId: { ...uuid("Assigned agents.id"), nullable: true },
            state: maxotelState,
            agent: { ...maxotelAgent, nullable: true },
            id: uuid("Managed extension record"),
            sipUsername: { type: "string" },
            enabled: { type: "boolean" },
            deleting: { type: "boolean" },
            revision: maxotelRevision,
            appliedRevision: { ...maxotelRevision, nullable: true },
            applyState: { type: "string", enum: ["pending", "deferred", "applied", "error"] },
            checkedAt: { ...dateTime("Latest switch observation"), nullable: true },
            diagnostic: {
              type: "string",
              nullable: true,
              enum: [
                "switch_unavailable",
                "configuration_failed",
                "registration_failed",
                "registration_pending",
                "active_call",
                null
              ]
            }
          },
          ["extension", "agentId", "state"]
        )
      }
    }),
    errors: [401, 403, 500]
  }
);

for (const [method, suffix, title, body] of [
  [
    "POST",
    "",
    "Add MaxoTel extension",
    object({
      ...maxotelCredentials,
      sipPassword: { ...maxotelCredentials.sipPassword, minLength: 1 },
      extension: maxotelNumber,
      idempotencyKey: maxotelKey
    })
  ],
  [
    "PATCH",
    "/:id",
    "Edit, enable or disable MaxoTel extension",
    object({ ...maxotelMutation, ...maxotelCredentials }, Object.keys(maxotelMutation))
  ],
  ["DELETE", "/:id", "Delete MaxoTel extension", object(maxotelMutation)],
  ["POST", "/:id/check", "Check MaxoTel registration", object(maxotelMutation)],
  ["POST", "/:id/reregister", "Re-register MaxoTel extension", object(maxotelMutation)]
] as const) {
  add(
    method,
    maxotelPath + suffix,
    title,
    "Administrator-only managed configuration. Poll the extension list for the apply result and SIP registration. An omitted or empty password on edit preserves the current secret.",
    {
      ...(suffix ? { params: params("id", "MaxoTel extension record") } : {}),
      body,
      success: object({ id: uuid("MaxoTel extension record"), revision: maxotelRevision }),
      successStatus: suffix ? 202 : 201,
      errors: [400, 401, 403, 404, 409, 500, 503]
    }
  );
}

const adminErrors = [400, 401, 403, 500];
const agentErrors = [400, 401, 403, 500];
const callParams = params("callId", "Call identifier");
const campaignParams = params("campaignId", "Campaign identifier");
const contactParams = params("contactId", "Contact identifier");
const recordingParams = params("recordingId", "Voicemail recording identifier");
const supervisorSessionParams = params("sessionId", "Supervisor session identifier");
for (const action of ["prepare-media", "activate-media"] as const)
  add(
    "POST",
    `/agent/call-offers/:offerId/${action}`,
    action === "prepare-media"
      ? "Prepare pending inbound browser media"
      : "Activate accepted inbound browser media",
    "Uses the inbound queue's media preparation setting. The original Accept operation retains winner and bridge authority.",
    {
      params: params("offerId", "Inbound offer identifier"),
      body:
        action === "prepare-media"
          ? ref("DeskMutationRequest")
          : object({ legUuid: { type: "string", format: "uuid" } }),
      success: object({ ok: { type: "boolean" } }),
      errors: [400, 401, 403, 404, 409]
    }
  );
add(
  "POST",
  "/agent/call-offers/:offerId/accept",
  "Accept own inbound or transfer offer",
  "Atomically claims one winning slot and durable connection intent. Only a confirmed bridge establishes connection. For verified MaxoTel sibling legs, 409 call_outcome_uncertain leaves the offer pending while another agent connects. Refresh before retrying. A confirmed pickup returns 409 offer_closed on the other pending leg. Requires the staged native executor dependency.",
  {
    params: params("offerId", "Inbound offer identifier"),
    body: ref("AcceptCallOfferRequest"),
    success: ref("AcceptCallOfferResponse"),
    errors: [400, 401, 403, 409]
  }
);

add(
  "GET",
  "/agent/call-offers",
  "Read own inbound or transfer offer",
  "Authoritative controller-scoped snapshot; expires due offers using database time. Realtime events only request a refresh.",
  {
    querystring: object({ deskSessionId: uuid("Controlling Desk session") }),
    success: ref("CallOffersResponse"),
    errors: [400, 401, 409]
  }
);
add(
  "POST",
  "/agent/call-offers/:offerId/ignore",
  "Ignore inbound or decline transfer offer",
  "Atomically closes only the actor's pending inbound offer and persists its permanent call-agent exclusion. Transfer decline preserves the source conversation. Replays never affect a later offer.",
  {
    params: params("offerId", "Inbound offer identifier"),
    body: ref("DeskMutationRequest"),
    success: ref("CoordinationMutationResponse"),
    errors: [400, 401, 403, 409]
  }
);

add(
  "GET",
  "/agent/calls/:callId/transfer-targets",
  "List transfer recipients",
  "Controller-scoped availability hints; create revalidates the selected recipient under admission.",
  {
    params: callParams,
    querystring: object({ deskSessionId: uuid("Controlling Desk session") }),
    success: ref("TransferTargetsResponse"),
    errors: [400, 401, 409]
  }
);
add(
  "POST",
  "/agent/calls/:callId/transfers",
  "Offer a transfer",
  "Creates one pending offer without reserving recipient media. Source ownership and conversation remain unchanged.",
  {
    params: callParams,
    body: ref("CreateTransferRequest"),
    success: ref("CreateTransferResponse"),
    errors: [400, 401, 409]
  }
);
add(
  "DELETE",
  "/agent/calls/:callId/transfers/:transferId",
  "Cancel a pending transfer",
  "Only the initiating owner can cancel an offered transfer. Accepted reservations require G02 reconciliation.",
  {
    params: object({ callId: uuid("Call identifier"), transferId: uuid("Transfer identifier") }),
    body: ref("DeskMutationRequest"),
    success: ref("CoordinationMutationResponse"),
    errors: [400, 401, 409]
  }
);

add("GET", "/", "Get API service status", "Returns the API service name and basic status.", {
  success: ref("RootServiceResponse")
});
add("GET", "/health/live", "Check liveness", "Reports whether the API process is running.", {
  success: ref("LiveHealthResponse")
});
for (const url of ["/health", "/health/ready"]) {
  add("GET", url, "Check readiness", "Checks PostgreSQL, FreeSWITCH ESL, and event-listener readiness.", {
    success: ref("HealthResponse"),
    errors: [503]
  });
}
add(
  "GET",
  "/metrics",
  "Read Prometheus metrics",
  "Returns API and telephony metrics in Prometheus text format.",
  {
    success: textResponse,
    produces: ["text/plain"]
  }
);

add(
  "POST",
  "/auth/login",
  "Log in",
  "Authenticates a user and returns a bearer token while setting the session cookie.",
  {
    body: object({
      email: { type: "string", format: "email", description: "User email address" },
      password: { type: "string", minLength: 1, format: "password", description: "User password" }
    }),
    success: ref("LoginResponse"),
    errors: [400, 401, 429, 500]
  }
);
add("POST", "/auth/logout", "Log out", "Clears the current browser session cookie.", {
  successStatus: 204
});
add(
  "GET",
  "/auth/me",
  "Get current user",
  "Returns the authenticated user represented by the bearer token or session cookie.",
  {
    success: ref("CurrentUserResponse"),
    errors: [401, 500]
  }
);

add(
  "POST",
  "/admin/users",
  "Create user",
  "Creates an administrator or agent user and provisions agent telephony data when needed.",
  {
    body: ref("CreateUserRequest"),
    success: ref("CreateUserResponse"),
    successStatus: 201,
    errors: [...adminErrors, 409]
  }
);
add(
  "PATCH",
  "/admin/users/:userId",
  "Update user",
  "Updates identity, role, active state, or password for a user.",
  {
    params: params("userId", "User identifier"),
    body: ref("UpdateUserRequest"),
    success: ref("UpdateUserResponse"),
    errors: [...adminErrors, 404, 409]
  }
);
add(
  "DELETE",
  "/admin/users/:userId",
  "Deactivate user",
  "Deactivates a user after active-call safety checks.",
  {
    params: params("userId", "User identifier"),
    success: ref("DeleteResponse"),
    errors: [...adminErrors, 404, 409]
  }
);

add(
  "GET",
  "/admin/system-settings",
  "Get runtime settings",
  "Returns mutable system settings and available alert channels.",
  {
    success: ref("AdminSystemSettings"),
    errors: [401, 403, 500]
  }
);
add(
  "PATCH",
  "/admin/system-settings",
  "Update runtime settings",
  "Replaces the mutable runtime settings and renders dependent monitoring configuration.",
  {
    body: ref("UpdateAdminSystemSettingsRequest"),
    success: ref("AdminSystemSettings"),
    errors: [...adminErrors, 409]
  }
);

add(
  "GET",
  "/agent/calls",
  "Get my call history",
  "Only the signed-in user's calls. Supply both inclusive reporting dates or omit both for today. Estimated ACW includes idle time before the next same-day agent call, independent of filters and pagination.",
  {
    querystring: object(
      {
        ...pagination(),
        from: { type: "string", format: "date" },
        to: { type: "string", format: "date" },
        direction: { type: "string", enum: ["inbound", "outbound"] },
        outcome: ref("CallOutcome")
      },
      []
    ),
    success: ref("AgentHistoryResponse"),
    errors: [400, 401, 500]
  }
);
add(
  "GET",
  "/agent/desk",
  "Get Agent Desk",
  "Returns the authenticated agent workflow state, leads, active call, and recent activity.",
  {
    querystring: object(
      {
        campaignId: {
          anyOf: [optionalUuid("Selected campaign identifier"), { const: "" }],
          description: "Pass an empty value for a Desk with no selected campaign."
        }
      },
      []
    ),
    success: ref("AgentDeskResponse"),
    errors: [400, 401, 500]
  }
);
add(
  "PATCH",
  "/agent/availability",
  "Set agent availability",
  "Sets the agent to available or paused and returns refreshed Agent Desk state.",
  {
    body: ref("UpdateAgentAvailabilityRequest"),
    success: ref("AgentDeskResponse"),
    errors: [...agentErrors, 409]
  }
);
for (const [method, requestType] of [
  ["POST", "CreateDeskSessionRequest"],
  ["PATCH", "UpdateDeskSessionRequest"],
  ["DELETE", "DeskMutationRequest"]
]) {
  add(
    method!,
    method === "POST" ? "/agent/desk-sessions" : "/agent/desk-sessions/:sessionId",
    `${method} controlling Desk session`,
    "Authenticated, revision-fenced Desk lifecycle. Positive readiness requires a server-verified SIP contact; takeover requires a reconciled free slot.",
    {
      ...(method === "POST" ? {} : { params: params("sessionId", "Desk session identifier") }),
      body: ref(requestType!),
      success: ref("DeskSessionResponse"),
      errors: [...agentErrors, 409]
    }
  );
}
add(
  "POST",
  "/agent/service-invites/authorize",
  "Authorize one service SIP dialog",
  "Consumes durable media authorization for an already accepted operation and exact controlling Desk binding. Never accepts an offer or updates call ownership.",
  {
    body: ref("ServiceInviteRequest"),
    success: ref("ServiceInviteResponse"),
    errors: [400, 401, 409, 500]
  }
);
add(
  "GET",
  "/agent/softphone/provisioning",
  "Get softphone provisioning",
  "Returns authenticated SIP/WebRTC and ICE credentials for the current agent.",
  {
    success: ref("SoftphoneProvisioningResponse"),
    errors: [401, 500]
  }
);
add(
  "PUT",
  "/agent/calls/:callId/browser-media",
  "Save browser media telemetry",
  "Upserts cumulative browser WebRTC and microphone telemetry for an owned call.",
  {
    params: callParams,
    body: ref("BrowserMediaTelemetryRequest"),
    successStatus: 204,
    errors: [...agentErrors, 404]
  }
);
add(
  "POST",
  "/agent/calls/:callId/legs/:legUuid/setup-timing",
  "Log browser call setup timings",
  "Optional millisecond offsets relative to service INVITE receipt. An earlier Call action is negative. Requires the agent's own leg created within five minutes.",
  {
    params: object({ callId: uuid("Product call"), legUuid: uuid("Concrete FreeSWITCH agent leg") }),
    body: object(
      Object.fromEntries(
        setupTimingFields.map((field) => [field, { type: "integer", minimum: -120000, maximum: 120000 }])
      ),
      []
    ),
    successStatus: 204,
    errors: [...agentErrors, 404]
  }
);
add(
  "PUT",
  "/agent/calls/:callId/legs/:legUuid/browser-media",
  "Save participation browser media telemetry",
  "Accepts delayed cumulative telemetry only for the authenticated agent's exact call leg and participation interval. Equal sample-count replays are inert.",
  {
    params: object({ callId: uuid("Product call"), legUuid: uuid("Concrete FreeSWITCH agent leg") }),
    body: ref("BrowserMediaTelemetryRequest"),
    successStatus: 204,
    errors: [...agentErrors, 404]
  }
);
add(
  "GET",
  "/agent/events",
  "Stream live refresh events",
  "Opens a server-sent event stream used to refresh authenticated Agent Desk state.",
  {
    success: textResponse,
    produces: ["text/event-stream"],
    errors: [401, 500]
  }
);

add(
  "GET",
  "/admin/overview",
  "Get admin overview",
  "Returns operational statistics and compact campaign, recording, user, call, and suppression summaries.",
  {
    success: ref("AdminOverviewResponse"),
    errors: [401, 403, 500]
  }
);
add(
  "GET",
  "/admin/analytics",
  "Get admin analytics",
  "Returns source-backed product and telephony analytics for a bounded period.",
  {
    querystring: object(
      {
        from: dateTime("Inclusive period start; defaults to seven days before to"),
        to: dateTime("Inclusive period end; defaults to now"),
        campaignId: optionalUuid("Optional campaign filter"),
        timeZone: { type: "string", maxLength: 100, default: "UTC", description: "IANA time zone" }
      },
      []
    ),
    success: ref("AdminAnalyticsResponse"),
    errors: adminErrors
  }
);

const libraryQuery = object(
  {
    q: { type: "string", maxLength: 160, default: "", description: "Case-insensitive search text" },
    ...pagination(25)
  },
  []
);
add("GET", "/admin/campaigns", "List campaigns", "Returns a searchable, paginated campaign library.", {
  querystring: libraryQuery,
  success: ref("AdminCampaignListResponse"),
  errors: adminErrors
});
add(
  "HEAD",
  "/admin/campaigns/:campaignId/recordings.zip",
  "Check campaign recording export availability",
  "Checks canonical recording files without creating an archive or an export-start audit event. Returns 200 with X-Recording-Count and X-Recording-Skipped-Count when downloadable files exist, or 404 for a missing campaign or no playable files. No response body; the subsequent GET rechecks availability.",
  {
    params: campaignParams,
    success: emptyResponse,
    errors: [...adminErrors, 404]
  }
);
add(
  "GET",
  "/admin/campaigns/:campaignId/recordings.zip",
  "Export campaign call recordings",
  "Streams a ZIP containing every playable call recording in the campaign plus a spreadsheet-safe manifest. Missing, empty, non-canonical, and non-regular files are excluded and counted; the export is audited.",
  {
    params: campaignParams,
    success: binaryResponse,
    produces: ["application/zip"],
    errors: [...adminErrors, 404]
  }
);
add(
  "GET",
  "/admin/recordings",
  "List campaign audio recordings",
  "Returns campaign-owned audio for outbound voicemail and inbound waiting/no-answer assignments; excludes legacy unassigned recordings. isAssigned describes only outbound voicemail.",
  {
    querystring: {
      ...libraryQuery,
      properties: { ...(libraryQuery.properties as object), campaignId: optionalUuid("Campaign filter") }
    },
    success: ref("AdminRecordingListResponse"),
    errors: adminErrors
  }
);
add("GET", "/admin/users", "List users", "Returns a searchable, paginated user library.", {
  querystring: libraryQuery,
  success: ref("AdminUserListResponse"),
  errors: adminErrors
});

const callHistoryQuery = object(
  {
    ...pagination(25),
    direction: { type: "string", enum: ["inbound", "outbound"], description: "Call direction" },
    did: optionalString("Exact original inbound DID", 64),
    queueId: optionalUuid("Fixed inbound queue"),
    q: optionalString("Search lead, phone, DID, campaign, or current owner", 160),
    campaignId: optionalUuid("Campaign filter"),
    agentId: optionalUuid("Current owner or any historical participant user ID"),
    outcome: { $ref: "CallOutcome#", description: "Terminal outcome filter" },
    from: dateTime("Earliest call creation time"),
    to: dateTime("Latest call creation time"),
    voicemail: { type: "string", enum: ["drop", "signal"], description: "Voicemail activity filter" },
    recording: {
      type: "string",
      enum: ["available", "missing"],
      description: "Recording availability filter"
    },
    avmdReview: {
      type: "string",
      enum: ["needs_review", "reviewed", "uncertain"],
      description: "AVMD review filter"
    }
  },
  []
);
add("GET", "/admin/calls", "List call history", "Returns filtered and paginated durable call history.", {
  querystring: callHistoryQuery,
  success: ref("CallHistoryResponse"),
  errors: adminErrors
});
add(
  "GET",
  "/admin/live-calls",
  "List live calls",
  "Returns bridged calls that are currently eligible for administrator monitoring and the current administrator's active supervisor session.",
  {
    success: ref("AdminLiveCallsResponse"),
    errors: adminErrors
  }
);
add(
  "GET",
  "/admin/supervisor/provisioning",
  "Get supervisor phone provisioning",
  "Returns the dedicated administrator SIP identity used only for live-call monitoring. The browser can register it without microphone access.",
  {
    success: ref("SoftphoneProvisioningResponse"),
    errors: adminErrors
  }
);
add(
  "POST",
  "/admin/live-calls/:callId/supervisor",
  "Start live-call monitoring",
  "Starts a separate FreeSWITCH eavesdrop leg in server-enforced listen-only mode.",
  {
    params: callParams,
    success: ref("SupervisorSession"),
    successStatus: 201,
    errors: [...adminErrors, 404, 409, 502, 503]
  }
);
add(
  "PATCH",
  "/admin/supervisor-sessions/:sessionId",
  "Change supervisor mode",
  "Replaces the supervisor leg with a server-enforced listen, agent-only whisper, or two-party join mode.",
  {
    params: supervisorSessionParams,
    body: ref("UpdateSupervisorSessionRequest"),
    success: ref("SupervisorSession"),
    errors: [...adminErrors, 404, 409, 502, 503]
  }
);
add(
  "DELETE",
  "/admin/supervisor-sessions/:sessionId",
  "Stop live-call monitoring",
  "Disconnects the current administrator's supervisor leg without changing the agent-customer call.",
  {
    params: supervisorSessionParams,
    successStatus: 204,
    errors: [...adminErrors, 404, 409, 502]
  }
);
add(
  "GET",
  "/admin/calls/export.csv",
  "Export call history",
  "Downloads filtered call history as CSV, subject to the configured row limit.",
  {
    querystring: object(
      Object.fromEntries(
        Object.entries((callHistoryQuery.properties as Record<string, JsonSchema>) ?? {}).filter(
          ([key]) => !["page", "pageSize"].includes(key)
        )
      ),
      []
    ),
    success: textResponse,
    produces: ["text/csv"],
    errors: [...adminErrors, 413]
  }
);
add(
  "GET",
  "/admin/calls/:callId",
  "Get call detail",
  "Returns durable call state, legs, timeline, media quality, recording, PCAP, and AVMD review data.",
  {
    params: callParams,
    success: ref("CallDetailResponse"),
    errors: [...adminErrors, 404]
  }
);
add(
  "PUT",
  "/admin/calls/:callId/avmd-review",
  "Review AVMD result",
  "Creates or updates the human review of an AVMD-eligible completed call.",
  {
    params: callParams,
    body: ref("UpsertCallAvmdReviewRequest"),
    success: ref("CallAvmdReview"),
    errors: [...adminErrors, 404, 409]
  }
);

const mediaTicketQuery = object(
  { ticket: { type: "string", minLength: 32, maxLength: 200, description: "Short-lived media ticket" } },
  []
);
add(
  "GET",
  "/admin/calls/:callId/recording",
  "Stream call recording",
  "Streams an authorized call recording with byte-range support.",
  {
    params: callParams,
    querystring: mediaTicketQuery,
    success: binaryResponse,
    produces: ["audio/wav"],
    errors: [...adminErrors, 404, 409, 416]
  }
);
add(
  "POST",
  "/admin/calls/:callId/recording-ticket",
  "Issue call recording ticket",
  "Issues a short-lived URL for browser playback of a call recording.",
  {
    params: callParams,
    success: ref("MediaTicketResponse"),
    errors: [...adminErrors, 404]
  }
);
add(
  "GET",
  "/admin/calls/:callId/pcap",
  "Download call PCAP",
  "Downloads the available packet capture for a call.",
  {
    params: callParams,
    success: binaryResponse,
    produces: ["application/vnd.tcpdump.pcap", "application/octet-stream"],
    errors: [...adminErrors, 404]
  }
);
add(
  "GET",
  "/admin/freeswitch/diagnostics",
  "Get FreeSWITCH diagnostics",
  "Checks ESL, trunk configuration, and safe-test availability without placing a call.",
  {
    success: ref("FreeSwitchDiagnosticsResponse"),
    errors: [401, 403, 500]
  }
);
add(
  "POST",
  "/admin/freeswitch/safe-test",
  "Run safe FreeSWITCH test",
  "Runs non-traffic ESL API and background-job checks.",
  {
    success: ref("FreeSwitchSafeTestResponse"),
    errors: [401, 403, 500]
  }
);
add(
  "POST",
  "/admin/retention/run",
  "Run retention",
  "Previews or executes configured call-log, recording, and PCAP retention.",
  {
    body: object(
      { dryRun: { type: "boolean", default: true, description: "Preview deletions without changing data" } },
      []
    ),
    success: ref("RetentionRunResponse"),
    errors: [...adminErrors, 409]
  }
);

add(
  "GET",
  "/admin/audit-events",
  "List admin audit events",
  "Returns filtered audit events for successful administrator mutations.",
  {
    querystring: object(
      {
        ...pagination(25),
        actorId: optionalUuid("Actor user identifier"),
        method: {
          type: "string",
          enum: ["DELETE", "GET", "PATCH", "POST", "PUT"],
          description: "HTTP method"
        },
        dateFrom: dateTime("Inclusive creation-time lower bound"),
        dateTo: dateTime("Inclusive creation-time upper bound")
      },
      []
    ),
    success: ref("AdminAuditResponse"),
    errors: adminErrors
  }
);
add(
  "GET",
  "/admin/csv-imports",
  "List CSV imports",
  "Returns searchable and paginated contact CSV import history.",
  {
    querystring: object(
      {
        q: { type: "string", maxLength: 160, default: "", description: "Filename or campaign search" },
        ...pagination(20)
      },
      []
    ),
    success: ref("CsvImportHistoryResponse"),
    errors: adminErrors
  }
);
add(
  "GET",
  "/admin/csv-imports/:importId",
  "Get CSV import detail",
  "Returns one import and a paginated failure list.",
  {
    params: params("importId", "CSV import identifier"),
    querystring: object(
      {
        failurePage: { type: "integer", minimum: 1, default: 1, description: "Failure page number" },
        failurePageSize: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 50,
          description: "Failures per page"
        }
      },
      []
    ),
    success: ref("CsvImportDetailResponse"),
    errors: [...adminErrors, 404]
  }
);
add(
  "GET",
  "/admin/campaigns/:campaignId/contacts",
  "List campaign contacts",
  "Returns searchable and paginated contacts for a campaign.",
  {
    params: campaignParams,
    querystring: object(
      {
        q: { type: "string", default: "", description: "Name, company, or phone search" },
        status: {
          type: "string",
          enum: ["all", "ready", "suppressed", "completed"],
          default: "all",
          description: "Contact workflow status"
        },
        ...pagination(50)
      },
      []
    ),
    success: ref("CampaignContactsResponse"),
    errors: [...adminErrors, 404]
  }
);

add(
  "POST",
  "/agent/manual-dial/validate",
  "Validate manual destination",
  "Normalizes a destination and reports validation, suppression, and campaign checks without calling.",
  {
    body: ref("StartManualCallRequest"),
    success: ref("ManualDialValidationResponse"),
    errors: agentErrors
  }
);
add(
  "POST",
  "/agent/manual-dial/start",
  "Start manual call",
  "Starts a manual outbound call. The feature-off release returns Agent Desk state. When coordination is active, a v1 intent returns the durable call and execution operation. Requests without that intent return legacy_initiator_required.",
  {
    body: ref("StartManualCallRequest"),
    success: { anyOf: [ref("AgentDeskResponse"), ref("CoordinationMutationResponse")] },
    errors: [...agentErrors, 409]
  }
);
add(
  "POST",
  "/agent/call-next",
  "Call next lead",
  "Selects and starts the next callable lead. When coordination is active, v1 manual intent uses atomic admission. Automatic intent validates the outbound source and defers when an eligible inbound call is queued. A retry reuses the original admission outcome.",
  {
    body: ref("StartNextCallRequest"),
    success: { anyOf: [ref("AgentDeskResponse"), ref("CoordinationMutationResponse")] },
    errors: [...agentErrors, 409]
  }
);
add(
  "POST",
  "/agent/leads/:contactId/call",
  "Call selected lead",
  "Starts a call to an eligible contact. With coordination active, supply the v1 manual intent and use the returned operation to track durable admission.",
  {
    params: contactParams,
    body: ref("StartLeadCallRequest"),
    success: { anyOf: [ref("AgentDeskResponse"), ref("CoordinationMutationResponse")] },
    errors: [...agentErrors, 404, 409]
  }
);
add(
  "POST",
  "/agent/calls/:callId/end",
  "End active call",
  "Legacy requests end an owned call and return Agent Desk state. V1 intent requests persist fenced native control operations and return accepted identities, not proof of hangup. Native execution is staged behind the C03 dependency; absent bootstrap returns 409 before mutation.",
  {
    params: callParams,
    body: ref("EndCallRequest"),
    success: { anyOf: [ref("AgentDeskResponse"), ref("CallControlResponse")] },
    errors: [...agentErrors, 404, 409]
  }
);
add(
  "PUT",
  "/agent/calls/:callId/status",
  "Set final call status",
  "Sets the terminal outcome of an owned ended call. The first manual status is immutable and cannot be replaced by later API or FreeSWITCH updates.",
  {
    params: callParams,
    body: object({ outcome: { type: "string", enum: [...manualCallOutcomes] } }),
    success: ref("ManualCallStatusResponse"),
    errors: [...agentErrors, 404, 409]
  }
);
add(
  "POST",
  "/agent/calls/:callId/drop-voicemail",
  "Drop voicemail",
  "Starts voicemail using the campaign's recording snapshot. V1 intent persists a transfer and dependent agent-release chain through C03, returns accepted identities, and frees only matching resources after job and concrete event evidence. Native bootstrap remains staged.",
  {
    params: callParams,
    body: ref("DropVoicemailRequest"),
    success: { anyOf: [ref("AgentDeskResponse"), ref("CallControlResponse")] },
    errors: [...agentErrors, 404, 409, 502]
  }
);
add(
  "POST",
  "/agent/calls/:callId/dtmf",
  "Send DTMF",
  "Sends one supported digit to the current owner's exact customer leg. Native intent requests return a durable accepted operation, use a fixed single-send job, and retain uncertainty after response loss. Legacy requests cannot control native calls. Command completion is not far-end reception proof.",
  {
    params: callParams,
    body: ref("SendDtmfRequest"),
    success: { anyOf: [ref("AgentDeskResponse"), ref("CallControlResponse")] },
    errors: [...agentErrors, 404, 409, 502]
  }
);

add(
  "POST",
  "/admin/campaigns",
  "Create campaign",
  "Creates a campaign with dialing, recording, and early-media AVMD policy.",
  {
    body: ref("CreateCampaignRequest"),
    success: object({ item: ref("CampaignSummary") }),
    successStatus: 201,
    errors: [...adminErrors, 409]
  }
);
add(
  "PATCH",
  "/admin/campaigns/:campaignId",
  "Update campaign",
  "Replaces a campaign's name, status, and dialing policies.",
  {
    params: campaignParams,
    body: ref("UpdateCampaignRequest"),
    success: object({ item: ref("CampaignSummary") }),
    errors: [...adminErrors, 404]
  }
);
add(
  "POST",
  "/admin/campaigns/:campaignId/reset-leads",
  "Reset campaign leads",
  "Returns every lead in a campaign to new eligibility while preserving call history and global suppression entries.",
  {
    params: campaignParams,
    success: ref("ResetCampaignLeadsResponse"),
    errors: [...adminErrors, 404, 409]
  }
);
add(
  "DELETE",
  "/admin/campaigns/:campaignId",
  "Delete campaign",
  "Deletes an unused campaign after active-call safety checks.",
  {
    params: campaignParams,
    success: ref("DeleteResponse"),
    errors: [...adminErrors, 404, 409]
  }
);

add(
  "PATCH",
  "/admin/campaigns/:campaignId/voicemail",
  "Assign campaign voicemail",
  "Assigns an owned active recording, or disables voicemail. Affects calls until their drop is claimed.",
  {
    params: campaignParams,
    body: object({ recordingId: { anyOf: [uuid("Owned recording"), { type: "null" }] } }),
    success: object({
      campaignId: uuid("Campaign"),
      recordingId: { anyOf: [uuid("Assigned recording"), { type: "null" }] }
    }),
    errors: [...adminErrors, 404, 409]
  }
);

add(
  "POST",
  "/admin/audio/transcriptions",
  "Transcribe an audio file",
  "Uploads one audio file to the configured provider (Groq or OpenAI) and returns the transcript in the original language in the same response. Requires an administrator and an API key for the selected provider. The API does not store the file or transcript.",
  {
    body: object(
      {
        file: {
          type: "string",
          format: "binary",
          description: "Non-empty FLAC, M4A, MP3, MP4, MPEG, MPGA, OGG, WAV, or WebM, up to 25 MB"
        },
        language: {
          type: "string",
          pattern: "^[a-z]{2}$",
          description:
            "Optional lowercase ISO 639-1 input language code, such as ru or en. Defaults to automatic detection."
        }
      },
      ["file"]
    ),
    consumes: ["multipart/form-data"],
    success: object({ text: { type: "string", description: "Transcribed speech in the input language" } }),
    errors: [401, 403, 500],
    errorResponses: {
      400: { ...error, description: "Invalid multipart form, audio file, or language" },
      413: { ...error, description: "Multipart limits or maximum file size exceeded" },
      415: { ...error, description: "Request must use multipart/form-data" },
      429: {
        ...error,
        description: "Transcription provider rate limit exceeded",
        headers: {
          "Retry-After": {
            type: "integer",
            minimum: 0,
            description: "Seconds to wait, when provided by the transcription provider"
          }
        }
      },
      502: { ...error, description: "Transcription provider request failed or returned an invalid response" },
      503: { ...error, description: "API key for the selected transcription provider is not configured" },
      504: { ...error, description: "Transcription provider request timed out after 45 seconds" }
    }
  }
);

const recordingUpload = object(
  {
    file: { type: "string", format: "binary", description: "WAV or MP3 recording file" },
    name: { type: "string", maxLength: 160, description: "Display name; defaults to the filename" },
    campaignId: uuid("Campaign owning this recording; send before the file part"),
    useForCampaign: { type: "boolean", default: false, description: "Assign this voicemail to its campaign" }
  },
  ["file", "campaignId"]
);
add(
  "POST",
  "/admin/recordings",
  "Upload campaign audio recording",
  "Normalizes WAV/MP3 audio to mono 8 kHz PCM WAV for voicemail or inbound use. Send campaignId and useForCampaign before the file part. Leave useForCampaign false for inbound-only audio; assign it using inbound queue/flow APIs.",
  {
    body: recordingUpload,
    consumes: ["multipart/form-data"],
    success: ref("CreateRecordingResponse"),
    successStatus: 201,
    errors: [...adminErrors, 404, 409, 413, 503]
  }
);
add(
  "PATCH",
  "/admin/recordings/:recordingId/default",
  "Retired global default",
  "Returns 410; assign voicemail through the campaign instead.",
  {
    params: recordingParams,
    success: error,
    successStatus: 410,
    errors: adminErrors
  }
);
add(
  "GET",
  "/admin/recordings/:recordingId/audio",
  "Stream voicemail recording",
  "Streams an authorized voicemail recording with byte-range support.",
  {
    params: recordingParams,
    querystring: mediaTicketQuery,
    success: binaryResponse,
    produces: ["audio/wav"],
    errors: [...adminErrors, 404, 409, 416]
  }
);
add(
  "POST",
  "/admin/recordings/:recordingId/audio-ticket",
  "Issue voicemail audio ticket",
  "Issues a short-lived URL for browser playback of a voicemail recording.",
  {
    params: recordingParams,
    success: ref("MediaTicketResponse"),
    errors: [...adminErrors, 404]
  }
);
add(
  "DELETE",
  "/admin/recordings/:recordingId",
  "Delete voicemail recording",
  "Deletes unreferenced campaign audio and its file. Returns 409 for outbound assignments, inbound queues, immutable flow/published route snapshots, or active/uncertain call work. Disable/replacement does not release retained snapshots.",
  {
    params: recordingParams,
    success: ref("DeleteResponse"),
    errors: [...adminErrors, 404, 409, 503]
  }
);

add("POST", "/admin/contacts", "Create campaign contact", "Normalizes and adds one contact to a campaign.", {
  body: ref("CreateContactRequest"),
  success: object({ item: ref("LeadSummary") }),
  successStatus: 201,
  errors: [...adminErrors, 404, 409]
});
add(
  "POST",
  "/admin/contacts/:contactId/suppress",
  "Suppress campaign contact",
  "Adds the contact's number to the global suppression list.",
  {
    params: contactParams,
    body: ref("SuppressContactRequest"),
    success: object({ item: ref("CampaignContactListItem") }),
    errors: [...adminErrors, 404]
  }
);
add(
  "POST",
  "/admin/contacts/:contactId/complete",
  "Complete campaign contact",
  "Marks a campaign contact completed.",
  {
    params: contactParams,
    success: object({ item: ref("CampaignContactListItem") }),
    errors: [...adminErrors, 404]
  }
);
add(
  "POST",
  "/admin/campaigns/:campaignId/import-csv",
  "Import contacts from CSV text",
  "Imports the minimal name and phone CSV contract supplied as JSON text.",
  {
    params: campaignParams,
    body: ref("ImportCsvRequest"),
    success: ref("ImportCsvResponse"),
    successStatus: 201,
    errors: [...adminErrors, 404]
  }
);
add(
  "POST",
  "/admin/campaigns/:campaignId/import-csv-file",
  "Import contacts from CSV file",
  "Imports a multipart CSV file into a campaign.",
  {
    params: campaignParams,
    body: object({ file: { type: "string", format: "binary", description: "UTF-8 .csv file" } }),
    consumes: ["multipart/form-data"],
    success: ref("ImportCsvResponse"),
    successStatus: 201,
    errors: [...adminErrors, 404, 413]
  }
);

add(
  "POST",
  "/admin/suppression",
  "Create suppression entry",
  "Normalizes and creates or updates a global suppression entry.",
  {
    body: ref("CreateSuppressionRequest"),
    success: object({ item: ref("SuppressionEntry") }),
    successStatus: 201,
    errors: adminErrors
  }
);
add(
  "GET",
  "/admin/suppression",
  "List suppression entries",
  "Returns searchable and paginated global suppression entries.",
  {
    querystring: object(
      {
        q: { type: "string", maxLength: 160, default: "", description: "Phone number or reason search" },
        ...pagination(25)
      },
      []
    ),
    success: ref("SuppressionListResponse"),
    errors: adminErrors
  }
);
add(
  "POST",
  "/admin/suppression/import-csv-file",
  "Import suppression CSV",
  "Imports phone numbers and optional reasons from a multipart CSV file.",
  {
    body: object({ file: { type: "string", format: "binary", description: "UTF-8 .csv file" } }),
    consumes: ["multipart/form-data"],
    success: ref("SuppressionImportResponse"),
    successStatus: 201,
    errors: [...adminErrors, 413]
  }
);
add(
  "DELETE",
  "/admin/suppression/:suppressionId",
  "Delete suppression entry",
  "Removes a suppression entry and records the removal event.",
  {
    params: params("suppressionId", "Suppression entry identifier"),
    success: ref("DeleteResponse"),
    errors: [...adminErrors, 404]
  }
);

export const manualOpenApiSchemas: JsonSchema[] = [
  {
    $id: "ErrorResponse",
    ...object(
      {
        message: { type: "string", description: "Human-readable error message" },
        code: ref("CoordinationErrorCode"),
        revision: { anyOf: [{ type: "string" }, { type: "null" }] },
        issues: {
          type: "array",
          description: "Structured Zod validation issues, present for validation failures",
          items: {
            type: "object",
            additionalProperties: true,
            properties: {
              code: { type: "string" },
              path: { type: "array", items: { type: ["string", "number"] } },
              message: { type: "string" }
            },
            required: ["code", "path", "message"]
          }
        }
      },
      ["message"]
    )
  },
  {
    $id: "RootServiceResponse",
    ...object({
      service: { type: "string", const: "outbound-dialer-api" },
      status: { type: "string", const: "ok" }
    })
  },
  {
    $id: "LiveHealthResponse",
    ...object({
      status: { type: "string", const: "ok" },
      service: { type: "string", const: "api" },
      uptimeSeconds: { type: "integer", minimum: 0 }
    })
  },
  {
    $id: "LoginResponse",
    ...object({
      token: { type: "string", description: "Bearer token for API clients" },
      user: ref("PublicUser")
    })
  },
  { $id: "CurrentUserResponse", ...object({ user: ref("PublicUser") }) },
  {
    $id: "CampaignSummary",
    ...object({
      id: uuid("Campaign identifier"),
      name: { type: "string" },
      status: ref("CampaignStatus"),
      loaded: { type: "integer", minimum: 0 },
      callable: { type: "integer", minimum: 0 },
      attempted: { type: "integer", minimum: 0 },
      outcomeDistribution: {
        type: "array",
        items: object({ outcome: { type: "string" }, count: { type: "integer", minimum: 0 } })
      },
      manualDialingEnabled: { type: "boolean" },
      callRecordingEnabled: { type: "boolean" },
      earlyMediaAvmdEnabled: { type: "boolean" }
    })
  },
  {
    $id: "RecordingSummary",
    ...object({
      id: uuid("Recording identifier"),
      name: { type: "string" },
      durationSeconds: { type: "number", minimum: 0 },
      fileSizeBytes: { type: "integer", minimum: 0 },
      status: { type: "string" }
    })
  },
  {
    $id: "SuppressionEntry",
    ...object({
      id: uuid("Suppression entry identifier"),
      phoneNumber: { type: "string" },
      reason: { type: "string" },
      createdAt: dateTime("Creation time")
    })
  }
];

export function getDocumentedRouteSchema(method: string | string[], url: string): DocumentedRouteSchema {
  const methods = Array.isArray(method) ? method : [method];
  const documentedMethod = methods.find((candidate) => candidate !== "HEAD") ?? methods[0];
  const schema = routes.get(`${documentedMethod.toUpperCase()} ${url}`);
  if (!schema) {
    throw new Error(`Missing detailed OpenAPI schema for ${documentedMethod.toUpperCase()} ${url}`);
  }
  return schema;
}

export const documentedRouteKeys = [...routes.keys()].sort();
