export * from "./call-coordination.js";
import type {
  DeskCoordination,
  DeskMutationRequest,
  InboundPhase,
  ManualStartIntent,
  OutboundStartIntent
} from "./call-coordination.js";

export const callStates = [
  "created",
  "agent_ringing",
  "agent_answered",
  "customer_dialing",
  "customer_ringing",
  "bridged",
  "voicemail_signal_detected",
  "voicemail_drop_requested",
  "voicemail_playback_started",
  "agent_released",
  "voicemail_playback_completed",
  "completed",
  "failed",
  "canceled"
] as const;

export type CallState = (typeof callStates)[number];

export const manualCallOutcomes = [
  "answered",
  "not_answered",
  "busy",
  "failed",
  "voicemail_detected",
  "voicemail_dropped",
  "agent_canceled",
  "customer_hung_up",
  "suppressed"
] as const;

export const callOutcomes = [...manualCallOutcomes, "canceled", "ignored", "answered_elsewhere"] as const;

export type CallOutcome = (typeof callOutcomes)[number];

export const callRecordingStatuses = [
  "disabled",
  "pending",
  "recording",
  "finalizing",
  "available",
  "expired",
  "failed"
] as const;

export type CallRecordingStatus = (typeof callRecordingStatuses)[number];

export const callPcapStatuses = ["pending", "capturing", "available", "failed", "expired"] as const;

export type CallPcapStatus = (typeof callPcapStatuses)[number];

export const userRoles = ["agent", "admin"] as const;

export type UserRole = (typeof userRoles)[number];

export const agentAvailabilityStatuses = ["available", "paused", "wrap_up"] as const;

export type AgentAvailabilityStatus = (typeof agentAvailabilityStatuses)[number];

export const supervisorModes = ["listen", "whisper", "join"] as const;

export type SupervisorMode = (typeof supervisorModes)[number];

export const supervisorSessionStates = ["connecting", "active", "ended", "failed"] as const;

export type SupervisorSessionState = (typeof supervisorSessionStates)[number];

export type CampaignStatus = "active" | "paused" | "draft" | "archived";

export interface HealthResponse {
  status: "ok" | "degraded";
  service: "api";
  uptimeSeconds: number;
  checks: {
    postgres: HealthCheck;
    freeswitchEsl: HealthCheck;
    freeswitchEventListener: HealthCheck;
  };
}

export interface HealthCheck {
  status: "ok" | "error" | "skipped";
  message?: string;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  isActive: boolean;
}

export interface AdminAuditResponse {
  page: number;
  pageSize: number;
  total: number;
  items: Array<{
    id: string;
    actorName: string;
    actorEmail: string;
    method: string;
    route: string;
    statusCode: number;
    sourceIp: string | null;
    metadata: Record<string, unknown>;
    createdAt: string;
  }>;
}

export interface LeadSummary {
  id: string;
  zohoLeadId?: string | null;
  name: string;
  company: string;
  phoneNumber: string;
  status: "ready" | "calling" | "retry_wait" | "exhausted" | "suppressed" | "completed";
  lastCallState?: CallState | null;
  lastCallOutcome?: CallOutcome | null;
  fields: Array<{ label: string; value: string }>;
}

export interface AgentDeskResponse {
  /** Absent on legacy servers. Never infer a free slot or permission from absence. */
  coordination?: DeskCoordination;
  user: PublicUser;
  availability: {
    status: AgentAvailabilityStatus;
    wrapUpUntil: string | null;
  };
  campaign: {
    id: string;
    name: string;
    status: "active" | "paused" | "draft";
    callableLeads: number;
    manualDialingEnabled: boolean;
    callRecordingEnabled: boolean;
    earlyMediaAvmdEnabled: boolean;
    autoAdvanceToNextLeadEnabled: boolean;
  } | null;
  availableCampaigns: Array<{
    id: string;
    name: string;
    status: "active" | "paused" | "draft";
    callableLeads: number;
  }>;
  softphone: {
    registered: boolean;
    microphoneAllowed: boolean;
    status: "ready" | "in_call" | "offline";
  };
  metrics: {
    todayCalls: number;
    voicemailsDropped: number;
    suppressed: number;
    inboundToday?: {
      answered: number;
      expiredOffers: number;
      talkSeconds: number;
      timeZone: string;
    };
  };
  voicemailJobs: Array<{
    callId: string;
    leadName: string;
    phoneNumber: string;
    status: "requested" | "playing" | "completed" | "interrupted" | "failed";
    requestedAt: string;
    updatedAt: string;
  }>;
  recentCalls: AgentRecentCall[];
  leads: LeadSummary[];
  recordings: Array<{
    id: string;
    name: string;
    status: string;
  }>;
  activeCall: {
    id: string;
    direction?: "inbound" | "outbound";
    manualDial?: boolean;
    state: CallState | InboundPhase;
    outcome?: CallOutcome;
    leadName: string;
    phoneNumber: string;
    durationSeconds: number;
    status: "dialing" | "ringing" | "bridged" | "voicemail_drop" | "completed";
    voicemailSignal: "none" | "possible" | "detected";
    recordingId: string | null;
    recordingName: string;
    callRecordingEnabled: boolean;
    callRecordingStatus: CallRecordingStatus;
    actions: {
      dropVoicemail: CallActionAvailability;
      sendDtmf: CallActionAvailability;
    };
    supervisor: {
      active: boolean;
      mode: SupervisorMode | null;
    };
    timeline: Array<{ at: string; label: string }>;
  } | null;
}

export interface UpdateAgentAvailabilityRequest {
  status: Exclude<AgentAvailabilityStatus, "wrap_up">;
  campaignId?: string | null;
}

export interface CallActionAvailability {
  allowed: boolean;
  reason: string | null;
}

export interface SoftphoneProvisioningResponse {
  sipUri: string;
  sipUsername: string;
  sipPassword: string;
  displayName: string;
  websocketUrl: string;
  domain: string;
  iceServers: Array<{
    urls: string[];
    username?: string;
    credential?: string;
  }>;
}

export interface AdminLiveCallItem {
  id: string;
  agentName: string;
  leadName: string;
  phoneNumber: string;
  campaignName: string;
  state: CallState;
  startedAt: string;
  answeredAt: string | null;
  durationSeconds: number;
  activeSupervisorCount: number;
  monitoredByCurrentAdmin: boolean;
}

export interface SupervisorSession {
  id: string;
  callId: string;
  mode: SupervisorMode;
  state: SupervisorSessionState;
  startedAt: string;
  connectedAt: string | null;
  endedAt: string | null;
  failureReason: string | null;
}

export interface AdminLiveCallsResponse {
  calls: AdminLiveCallItem[];
  activeSession: SupervisorSession | null;
}

export interface UpdateSupervisorSessionRequest {
  mode: SupervisorMode;
}

export interface BrowserMediaTelemetryRequest {
  schemaVersion: 1;
  startedAt: string;
  endedAt: string;
  sampleCount: number;
  microphone: {
    sampleRate: number | null;
    sampleSize: number | null;
    channelCount: number | null;
    echoCancellation: boolean | null;
    noiseSuppression: boolean | null;
    autoGainControl: boolean | null;
    latencySeconds: number | null;
  };
  inbound: {
    codec: string | null;
    packetsReceived: number | null;
    packetsLost: number | null;
    packetsDiscarded: number | null;
    jitterSecondsMax: number | null;
    jitterBufferDelaySeconds: number | null;
    jitterBufferEmittedCount: number | null;
    concealedSamples: number | null;
    totalSamplesReceived: number | null;
    concealmentEvents: number | null;
    audioEnergy: number | null;
    audioDurationSeconds: number | null;
  };
  outbound: {
    codec: string | null;
    packetsSent: number | null;
    bytesSent: number | null;
    remotePacketsLost: number | null;
    remoteJitterSecondsMax: number | null;
    roundTripTimeSecondsMax: number | null;
  };
  connection: {
    localCandidateType: string | null;
    remoteCandidateType: string | null;
    protocol: string | null;
    relayProtocol: string | null;
  };
}

export interface AdminOverviewResponse {
  user: PublicUser;
  stats: {
    campaigns: number;
    activeAgents: number;
    callsToday: number;
    suppressionEntries: number;
    liveCalls: number;
    attemptedCallsToday: number;
    answeredCallsToday: number;
    contactRate: number;
    voicemailDropsToday: number;
    voicemailDropCompletionRate: number;
    failedCallsToday: number;
    callsPerHour: number;
    agentUtilization: number;
    outcomeDistribution: Array<{ outcome: string; count: number }>;
  };
  campaigns: Array<{
    id: string;
    name: string;
    status: CampaignStatus;
    loaded: number;
    callable: number;
    attempted: number;
    outcomeDistribution: Array<{ outcome: string; count: number }>;
    voicemailRecordingId: string | null;
    manualDialingEnabled: boolean;
    callRecordingEnabled: boolean;
    earlyMediaAvmdEnabled: boolean;
    autoAdvanceToNextLeadEnabled: boolean;
  }>;
  recordings: Array<{
    id: string;
    name: string;
    campaignId: string;
    campaignName: string;
    isAssigned: boolean;
    durationSeconds: number;
    fileSizeBytes: number;
    status: string;
  }>;
  users: Array<
    PublicUser & {
      agentRegistered: boolean | null;
      callerId: string | null;
    }
  >;
  callHistory: CallHistoryItem[];
  suppression: Array<{
    id: string;
    phoneNumber: string;
    reason: string;
    createdAt: string;
  }>;
}

export interface AdminAnalyticsResponse {
  inbound?: {
    calls: number;
    agentConnected: number;
    queueTimeouts: number;
    averageWaitMs: number | null;
    transfers: number;
  };
  participation?: Array<{
    agentId: string;
    agentName: string;
    direction: "inbound" | "outbound";
    calls: number;
    connectedMs: number;
    mediaLegs: number;
    browserSegments: number;
  }>;

  filters: {
    from: string;
    to: string;
    campaignId: string | null;
    timeZone: string;
  };
  summary: {
    attempts: number;
    uniqueContacts: number;
    answered: number;
    answerRate: number;
    connected: number;
    contactRate: number;
    averageTalkSeconds: number;
    failed: number;
    voicemailCompleted: number;
    voicemailCompletionRate: number;
  };
  funnel: Array<{
    stage: "Attempts" | "Answered" | "Connected" | "Completed";
    count: number;
  }>;
  dailyTrend: Array<{
    date: string;
    attempts: number;
    answered: number;
    connected: number;
    failed: number;
    voicemailCompleted: number;
    averageTalkSeconds: number;
  }>;
  campaignPerformance: Array<{
    id: string;
    name: string;
    status: CampaignStatus;
    loaded: number;
    callable: number;
    attemptedContacts: number;
    attempts: number;
    answered: number;
    connected: number;
    contactRate: number;
    averageTalkSeconds: number;
    retryEfficiency: number;
    voicemailCompleted: number;
  }>;
  agentPerformance: Array<{
    id: string;
    name: string;
    isActive: boolean;
    registered: boolean;
    availabilityStatus: AgentAvailabilityStatus;
    activeCall: boolean;
    attempts: number;
    answered: number;
    connected: number;
    contactRate: number;
    averageTalkSeconds: number;
    voicemailDrops: number;
    failed: number;
  }>;
  dataQuality: {
    snapshotAt: string;
    totalContacts: number;
    callable: number;
    suppressed: number;
    exhausted: number;
    importedRows: number;
    rejectedRows: number;
    duplicateRows: number;
    invalidRows: number;
  };
  voicemail: {
    requested: number;
    started: number;
    agentReleased: number;
    completed: number;
    failedOrInterrupted: number;
    completionRate: number;
    averageReleaseSeconds: number;
  };
  avmdQuality: {
    eligibleCalls: number;
    reviewedCalls: number;
    uncertainReviews: number;
    reviewCoverageRate: number;
    truePositives: number;
    falsePositives: number;
    trueNegatives: number;
    falseNegatives: number;
    precision: number | null;
    recall: number | null;
    falsePositiveRate: number | null;
  };
  mediaQuality: {
    answeredCalls: number;
    observedCalls: number;
    coverageRate: number;
    suspectedOneWayCalls: number;
    averageMos: number | null;
    p95JitterLossRate: number | null;
    averageQualityPercentage: number | null;
    providers: Array<{ provider: string; count: number }>;
    browser: {
      observedCalls: number;
      coverageRate: number;
      averageInboundLossRate: number | null;
      averageConcealedSampleRate: number | null;
      averageJitterBufferMs: number | null;
      p95JitterMs: number | null;
      p95RoundTripTimeMs: number | null;
      paths: Array<{ path: string; count: number }>;
    };
    legs: Array<{
      legType: "agent" | "customer";
      observedCalls: number;
      averageMos: number | null;
      p95JitterLossRate: number | null;
      averageQualityPercentage: number | null;
      codecs: Array<{ codec: string; count: number }>;
    }>;
  };
  telephonyReliability: {
    finalizationSamples: number;
    averageFinalizationMs: number | null;
    p95FinalizationMs: number | null;
    maxFinalizationMs: number | null;
    registrationDatabaseCount: number | null;
    registrationFreeSwitchCount: number | null;
    registrationDriftCount: number | null;
    registrationCorrectionsLastRun: number | null;
    registrationReconciledAt: string | null;
    activeCallsDatabaseCount: number | null;
    activeCallsMissingInFreeSwitch: number | null;
    activeCallsClosedLastRun: number | null;
    activeCallsReconciledAt: string | null;
    reconciliationClosures: number;
  };
}

export interface AdminLibraryPage<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export type AdminCampaignListResponse = AdminLibraryPage<AdminOverviewResponse["campaigns"][number]>;

export type AdminRecordingListResponse = AdminLibraryPage<AdminOverviewResponse["recordings"][number]>;

export type AdminUserListResponse = AdminLibraryPage<AdminOverviewResponse["users"][number]>;

export interface CallHistoryContext {
  source?: "dialler" | "maxotel";
  direction: "inbound" | "outbound";
  did: string | null;
  queueId: string | null;
  queueName: string | null;
  callingNumber: string | null;
  calledNumber: string | null;
  queueWaitMs: number | null;
  queueExit: string | null;
  terminalReason: string | null;
  manualCorrectionAt: string | null;
  agentTalkMs: number | null;
  participantCount: number;
  transferCount: number;
  flowOutcome: string | null;
}

export interface JourneyPage<T> {
  items: T[];
  total: number;
  truncated: boolean;
}
export interface CallJourney {
  participants: JourneyPage<{
    id: string;
    role: string;
    agentId: string | null;
    agentName: string | null;
    externalNumber: string | null;
    joinedAt: string | null;
    connectedAt: string | null;
    leftAt: string | null;
    endReason: string | null;
    connectedMs: number | null;
    legId: string | null;
    legUuid: string | null;
    media: {
      capturedAt: string;
      inboundPackets: number | null;
      outboundPackets: number | null;
      mos: number | null;
    } | null;
    browserMedia: {
      capturedAt: string;
      startedAt: string;
      endedAt: string;
      sampleCount: number;
      packetsReceived: number | null;
      packetsSent: number | null;
    } | null;
  }>;
  offers: JourneyPage<{
    id: string;
    kind: string;
    agentId: string;
    agentName: string;
    attempt: number;
    state: string;
    reason: string | null;
    createdAt: string;
    closedAt: string | null;
  }>;
  transfers: JourneyPage<{
    id: string;
    attempt: number;
    sourceAgentId: string;
    sourceName: string;
    recipientAgentId: string;
    recipientName: string;
    state: string;
    reason: string | null;
    createdAt: string;
    closedAt: string | null;
  }>;
  steps: JourneyPage<{
    id: string;
    step: string | null;
    flowVersionId: string | null;
    action: string;
    state: string;
    outcome: string | null;
    reason: string | null;
    createdAt: string;
    resolvedAt: string | null;
  }>;
}

export interface CallHistoryItem {
  context?: CallHistoryContext;
  id: string;
  leadName: string;
  agentName: string;
  phoneNumber: string;
  campaignName: string;
  campaignId: string | null;
  agentId: string | null;
  state:
    | CallState
    | "received"
    | "queued"
    | "connecting"
    | "agent_connected"
    | "fallback"
    | "audio_playing"
    | "forwarding";
  outcome: CallOutcome | null;
  createdAt: string;
  durationSeconds: number;
  recordingAvailable: boolean;
  pcapStatus: CallPcapStatus | null;
  pcapAvailable: boolean;
  voicemailSignal: string | null;
  avmdReviewStatus: "needs_review" | "reviewed" | "uncertain" | null;
}

export interface CallHistoryResponse {
  items: CallHistoryItem[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface CallDetailResponse {
  journey?: CallJourney;
  call: AdminOverviewResponse["callHistory"][number] & {
    startedAt: string | null;
    answeredAt: string | null;
    endedAt: string | null;
    manualDial: boolean;
    voicemailSignal: string | null;
    voicemailConfidence: number | null;
    avmdAttempted: boolean;
    recordingStatus: CallRecordingStatus;
    recordingDurationSeconds: number | null;
    recordingFileSizeBytes: number | null;
    recordingIntegrityCheckedAt: string | null;
    recordingFailureReason: string | null;
    pcapStatus: CallPcapStatus | null;
    pcapFileSizeBytes: number | null;
    pcapStartedAt: string | null;
    pcapEndedAt: string | null;
    pcapFailureReason: string | null;
    pcapAvailable: boolean;
    lastReasonCode: string | null;
    hangupCause: string | null;
    freeswitchTerminalAt: string | null;
    terminalPersistedAt: string | null;
    terminalSource: string | null;
    terminalEventName: string | null;
    finalizationLatencyMs: number | null;
  };
  avmdReview: CallAvmdReview | null;
  mediaQuality: Array<CallMediaQuality>;
  browserMedia: BrowserMediaTelemetry | null;
  legs: Array<{
    id?: string;
    participantId?: string | null;
    type: "agent" | "customer" | "external";
    state: string;
    freeswitchUuid: string | null;
    sipUri: string | null;
    startedAt: string | null;
    answeredAt: string | null;
    endedAt: string | null;
    hangupCause: string | null;
    reasonCode: string | null;
  }>;
  timeline: Array<{
    at: string;
    eventType: string;
    state: string;
    label: string;
    reasonCode: string | null;
    freeSwitchEventName: string | null;
    apiCommandName: string | null;
    agentLegUuid: string | null;
    customerLegUuid: string | null;
    callEndRequest?: CallEndRequestAudit;
  }>;
  timelineTotal: number;
  timelineTruncated: boolean;
}

export interface BrowserMediaTelemetry extends BrowserMediaTelemetryRequest {
  capturedAt: string;
}

export type AvmdActualParty = "human" | "machine" | "uncertain";

export interface CallAvmdReview {
  actualParty: AvmdActualParty;
  notes: string | null;
  reviewedByName: string;
  reviewedAt: string;
  updatedAt: string;
}

export interface UpsertCallAvmdReviewRequest {
  actualParty: AvmdActualParty;
  notes?: string;
}

export interface CallMediaQuality {
  legType: "agent" | "customer";
  capturedAt: string;
  readCodec: string | null;
  writeCodec: string | null;
  sipGateway: string | null;
  sipProfile: string | null;
  inboundPacketCount: number | null;
  outboundPacketCount: number | null;
  inboundMediaPacketCount: number | null;
  outboundMediaPacketCount: number | null;
  inboundSkipPacketCount: number | null;
  inboundJitterLossRate: number | null;
  inboundJitterMaxVariance: number | null;
  inboundMos: number | null;
  inboundQualityPercentage: number | null;
  suspectedOneWayAudio: boolean;
}

export interface CreateRecordingResponse {
  item: AdminOverviewResponse["recordings"][number];
}

export interface CreateCampaignRequest {
  name: string;
  status: CampaignStatus;
  manualDialingEnabled: boolean;
  callRecordingEnabled: boolean;
  earlyMediaAvmdEnabled: boolean;
  autoAdvanceToNextLeadEnabled?: boolean;
}

export interface UpdateCampaignRequest {
  name: string;
  status: CampaignStatus;
  manualDialingEnabled: boolean;
  callRecordingEnabled: boolean;
  earlyMediaAvmdEnabled: boolean;
  autoAdvanceToNextLeadEnabled?: boolean;
}

export interface ResetCampaignLeadsResponse {
  item: AdminOverviewResponse["campaigns"][number];
  resetCount: number;
}

export interface CreateContactRequest {
  campaignId: string;
  name: string;
  phoneNumber: string;
  company?: string;
  fields?: Array<{ label: string; value: string }>;
}

export interface CreateSuppressionRequest {
  phoneNumber: string;
  reason?: string;
}

export interface CreateUserRequest {
  email: string;
  name: string;
  role: UserRole;
  password: string;
  callerId?: string | null;
}

export interface CreateUserResponse {
  user: PublicUser;
}

export interface UpdateUserRequest {
  email?: string;
  name?: string;
  role?: UserRole;
  isActive?: boolean;
  password?: string;
  callerId?: string | null;
}

export interface UpdateUserResponse {
  user: PublicUser;
}

export interface MediaTicketResponse {
  url: string;
  expiresAt: string;
}

export interface SuppressionListResponse {
  items: AdminOverviewResponse["suppression"];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface SuppressionImportResponse {
  filename: string;
  totalRows: number;
  importedRows: number;
  updatedRows: number;
  failedRows: number;
  failures: Array<{ rowNumber: number; reason: string }>;
}

export interface RetentionRunResponse {
  dryRun: boolean;
  callRetentionDays: number;
  recordingRetentionDays: number;
  pcapRetentionDays: number;
  calls: number;
  recordingFiles: number;
  pcapFiles: number;
}

export interface ImportCsvRequest {
  filename: string;
  csvText: string;
}

export interface ImportCsvResponse {
  importId: string;
  filename: string;
  totalRows: number;
  importedRows: number;
  failedRows: number;
  duplicateRows: number;
  detectedColumns: string[];
}

export interface CsvImportSummary {
  id: string;
  campaignId: string;
  campaignName: string;
  filename: string;
  status: string;
  totalRows: number;
  importedRows: number;
  failedRows: number;
  duplicateRows: number;
  createdAt: string;
  completedAt?: string;
}

export interface CsvImportHistoryResponse {
  imports: CsvImportSummary[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface CsvImportFailure {
  id: string;
  rowNumber: number;
  reason: string;
  row: Record<string, string>;
}

export interface CsvImportDetailResponse {
  import: CsvImportSummary;
  failures: CsvImportFailure[];
  failurePage: number;
  failurePageSize: number;
  failureTotalPages: number;
}

export type CampaignContactStatus = "ready" | "suppressed" | "completed";

export interface CampaignContactListItem {
  id: string;
  name: string;
  company: string;
  phoneNumber: string;
  status: CampaignContactStatus;
  createdAt: string;
  fields: Array<{ label: string; value: string }>;
}

export interface CampaignContactsResponse {
  contacts: CampaignContactListItem[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface SuppressContactRequest {
  reason?: string;
}

export interface StartManualCallRequest {
  phoneNumber: string;
  campaignId?: string;
  intent?: ManualStartIntent;
}

export interface StartNextCallRequest {
  campaignId?: string;
  intent?: OutboundStartIntent;
}

export interface StartLeadCallRequest {
  confirmCompletedLead?: boolean;
  confirmRetryWait?: boolean;
  intent?: ManualStartIntent;
}

export interface CallEndClientContext {
  initiator: "agent_desk_hangup_button";
  browserEventTrusted: boolean;
  clientTimestamp: string;
  pagePath: string;
  visibilityState: "hidden" | "visible";
  activeCallStatus: "dialing" | "ringing" | "bridged" | "voicemail_drop" | "completed" | "missing";
  softphoneCallState: "none" | "incoming" | "answering" | "active";
}

export interface CallEndRequestAudit {
  actorUserId: string;
  actorName: string;
  actorRole: UserRole;
  requestId: string;
  receivedAt: string;
  sourceIp: string | null;
  authTransport: "cookie" | "bearer" | "unknown";
  userAgent: string | null;
  origin: string | null;
  referrer: string | null;
  secFetchSite: string | null;
  secFetchMode: string | null;
  secFetchDest: string | null;
  selectedCampaignId: string | null;
  previousCallState: CallState;
  clientContext: CallEndClientContext | null;
}

export interface EndCallRequest {
  campaignId?: string;
  clientContext?: CallEndClientContext;
  intent?: DeskMutationRequest;
}

export interface CallControlResponse {
  status: "accepted";
  callId: string;
  operationId: string;
  revision: string;
}

export interface UpdateCallStatusRequest {
  outcome: CallOutcome;
}

export interface ManualCallStatusResponse {
  callId: string;
  state: Extract<CallState, "completed" | "failed" | "canceled">;
  outcome: CallOutcome;
  manualStatusLockedAt: string;
}

export interface DropVoicemailRequest {
  campaignId?: string;
  intent?: DeskMutationRequest;
}

export interface SetCampaignVoicemailRequest {
  recordingId: string | null;
}

export interface CampaignVoicemailResponse {
  campaignId: string;
  recordingId: string | null;
}

export interface SendDtmfRequest {
  digit: string;
  campaignId?: string;
  intent?: DeskMutationRequest;
}

export interface MutationResponse<T> {
  item: T;
}

export interface DeleteResponse {
  ok: true;
}

export interface ManualDialValidationResponse {
  normalizedNumber: string;
  allowed: boolean;
  reason: string;
  checks: Array<{
    label: string;
    status: "pass" | "warn" | "fail";
    detail: string;
  }>;
}

export type FreeSwitchTrunkStatus =
  "ready" | "not_configured" | "registration_failed" | "dns_error" | "error" | "unknown";

export interface FreeSwitchDiagnosticsResponse {
  checkedAt: string;
  esl: HealthCheck;
  trunk: {
    mode: "registration" | "ip_auth";
    configured: boolean;
    status: FreeSwitchTrunkStatus;
    summary: string;
    gatewayName?: string;
    proxyConfigured: boolean;
    usernameConfigured: boolean;
    callerIdConfigured: boolean;
    raw?: string;
  };
  controlPlane: {
    safeTestAvailable: boolean;
    listenerEnabled: boolean;
    lastSafeTestAt?: string;
  };
}

export interface FreeSwitchSafeTestResponse {
  ok: boolean;
  checkedAt: string;
  uuidCreated: boolean;
  apiStatusOk: boolean;
  bgapiStatusQueued: boolean;
  generatedUuid?: string;
  jobUuid?: string;
  message: string;
}

export interface AdminSystemSettings {
  defaultPhoneCountryCode: string;
  contactMaxAttempts: number;
  contactRetryDelaySeconds: number;
  callHistoryExportMaxRows: number;
  callLogRetentionDays: number;
  callRecordingRetentionDays: number;
  pcapRetentionDays: number;
  retentionEnabled: boolean;
  pcapCaptureEnabled: boolean;
  sipTrunkCallerId: string | null;
  alertmanagerRepeatInterval: string;
  alertmanagerWebhookEnabled: boolean;
  alertmanagerSlackEnabled: boolean;
  alertmanagerTelegramEnabled: boolean;
  availableAlertChannels: { webhook: boolean; slack: boolean; telegram: boolean };
  alertmanagerApplyStatus?: {
    state: "not_configured" | "pending" | "applied" | "failed";
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    error: string | null;
  };
  updatedAt: string | null;
}

export type UpdateAdminSystemSettingsRequest = Omit<
  AdminSystemSettings,
  "availableAlertChannels" | "alertmanagerApplyStatus" | "updatedAt"
>;
/** Server-authorized service media; this does not accept an offer or grant call control. */
export interface ServiceInviteRequest {
  callId: string;
  operationId: string;
  deskSessionId: string;
  bindingGeneration: string;
  legUuid: string;
  dialogId: string;
}
export interface ServiceInviteResponse extends ServiceInviteRequest {
  authorized: true;
}
export * from "./maxotel.js";

export interface AgentRecentCall {
  id: string;
  phoneNumber: string;
  leadName: string;
  outcome: CallOutcome | null;
  state: CallState;
  createdAt: string;
  direction: "inbound" | "outbound";
  talkSeconds: number | null;
}

export interface AgentHistoryItem extends AgentRecentCall {
  waitSeconds: number | null;
  estimatedAcwSeconds: number | null;
}

export interface AgentHistoryResponse {
  items: AgentHistoryItem[];
  from: string;
  to: string;
  timeZone: string;
  page: number;
  pageSize: number;
  summary: {
    total: number;
    inbound: number;
    outbound: number;
    averageWaitSeconds: number | null;
    totalTalkSeconds: number;
    averageTalkSeconds: number | null;
    totalEstimatedAcwSeconds: number | null;
  };
}
