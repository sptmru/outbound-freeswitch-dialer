import { createHmac } from "node:crypto";
import type pg from "pg";
import type {
  CreateMaxotelExtensionRequest,
  MaxotelAgent,
  MaxotelApplyState,
  MaxotelDiagnostic,
  MaxotelExtensionsResponse,
  MaxotelMutationRequest,
  MaxotelMutationResponse,
  MaxotelRegistrationState,
  UpdateMaxotelExtensionRequest
} from "@outbound-dialer/shared";
import { decryptSecret, encryptSecret } from "./auth/crypto.js";
import { ADMISSION_LOCK_NAMESPACE } from "./call-admission.js";
import { requestFingerprint } from "./call-coordination-contracts.js";
import type { AppConfig } from "./config.js";

export type MaxotelOperation = "create" | "edit" | "delete" | "check" | "reregister";
export interface MaxotelExtensionRow {
  id: string;
  extension: string;
  agent_id: string | null;
  sip_username: string;
  sip_password_encrypted: string | null;
  enabled: boolean;
  gateway_token: string;
  revision: number;
  applied_revision: number | null;
  apply_state: MaxotelApplyState;
  registration_state: MaxotelRegistrationState;
  checked_at: Date | null;
  diagnostic: MaxotelDiagnostic | null;
  deleted_at: Date | null;
}

type Mutation =
  | { operation: "create"; input: CreateMaxotelExtensionRequest }
  | { operation: "edit"; id: string; input: UpdateMaxotelExtensionRequest }
  | { operation: "delete" | "check" | "reregister"; id: string; input: MaxotelMutationRequest };

export class MaxotelError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export const managedMaxotel = (config: AppConfig) =>
  config.MAXOTEL_ENABLED && config.MAXOTEL_PROVISIONING === "managed";

export const gatewayName = (row: Pick<MaxotelExtensionRow, "extension" | "gateway_token">) =>
  `maxotel-${row.extension}-${row.gateway_token.replaceAll("-", "")}`;

export const maxotelEncrypt = (config: AppConfig, password: string) =>
  encryptSecret({ ...config, SIP_SECRET_WRITE_VERSION: "v2" }, password);

const agentsSql = `select a.id,u.id as "userId",u.name,u.email,(u.is_active and u.role='agent') as active
  from agents a join users u on u.id=a.user_id`;

export function listMaxotelAgents(db: pg.Pool | pg.PoolClient) {
  return db.query<MaxotelAgent>(`${agentsSql} order by u.name,u.email`).then(({ rows }) => rows);
}

export async function listManagedMaxotel(pool: pg.Pool, limit: number): Promise<MaxotelExtensionsResponse> {
  const [agents, { rows }] = await Promise.all([
    listMaxotelAgents(pool),
    pool.query<Omit<MaxotelExtensionRow, "sip_password_encrypted">>(
      `select id,extension,agent_id,sip_username,enabled,gateway_token,revision,applied_revision,
        apply_state,registration_state,checked_at,diagnostic,deleted_at
       from maxotel_extensions order by length(extension),extension`
    )
  ]);
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  return {
    enabled: true,
    mode: "managed",
    limit,
    agents: agents.filter((agent) => agent.active),
    extensions: rows.map((row) => {
      const agent = byId.get(row.agent_id ?? "") ?? null;
      const fresh = row.checked_at && Date.now() - row.checked_at.getTime() < 15_000;
      const enabled = row.enabled && Boolean(agent?.active);
      return {
        id: row.id,
        extension: row.extension,
        agentId: row.agent_id,
        agent,
        sipUsername: row.sip_username,
        enabled,
        deleting: Boolean(row.deleted_at),
        revision: row.revision,
        appliedRevision: row.applied_revision,
        applyState: row.apply_state,
        state:
          fresh &&
          row.applied_revision === row.revision &&
          row.apply_state === "applied" &&
          (enabled || row.registration_state === "unregistered")
            ? row.registration_state
            : "unknown",
        checkedAt: row.checked_at?.toISOString() ?? null,
        diagnostic: !fresh && enabled && row.apply_state === "applied" ? "switch_unavailable" : row.diagnostic
      };
    })
  };
}

export async function withMaxotelConfiguration<T>(pool: pg.Pool, work: (db: pg.PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query("set local lock_timeout='1500ms'");
    await db.query("set local statement_timeout='5000ms'");
    // Shared with admission, Accept and the account lifecycle. No ESL or filesystem work under this lock.
    await db.query("select pg_advisory_xact_lock($1,0)", [ADMISSION_LOCK_NAMESPACE]);
    await db.query("select pg_advisory_xact_lock(hashtext('maxotel-extension-configuration'))");
    const result = await work(db);
    await db.query("commit");
    return result;
  } catch (error) {
    await db.query("rollback");
    throw error;
  } finally {
    db.release();
  }
}

export async function assertMaxotelAgent(db: pg.PoolClient, agentId: string | null) {
  const { rows } = await db.query<MaxotelAgent>(`${agentsSql} where a.id=$1 for share of a,u`, [agentId]);
  if (!rows[0]?.active) throw new MaxotelError(409, "agent_unavailable", "Choose an active Dialler agent.");
}

export async function mutateMaxotelExtension(
  pool: pg.Pool,
  config: AppConfig,
  actor: { id: string; authVersion: number },
  mutation: Mutation,
  limit: number
): Promise<MaxotelMutationResponse> {
  if (!managedMaxotel(config))
    throw new MaxotelError(409, "management_disabled", "Managed MaxoTel provisioning is disabled.");
  const { input, operation } = mutation;
  const password = "sipPassword" in input ? input.sipPassword : undefined;
  const encrypted = password ? maxotelEncrypt(config, password) : null;
  const passwordProof = password
    ? createHmac("sha256", config.SIP_SECRET_ENCRYPTION_KEY!)
        .update("maxotel-extension-replay\0")
        .update(password)
        .digest("hex")
    : undefined;
  const id = "id" in mutation ? mutation.id : null;
  const fingerprint = requestFingerprint(operation, "/admin/maxotel/extensions", id, {
    ...input,
    sipPassword: undefined,
    passwordProof
  });
  return withMaxotelConfiguration(pool, async (db) => {
    const { rows: actors } = await db.query(
      "select role,is_active,auth_version from users where id=$1 for share",
      [actor.id]
    );
    const user = actors[0];
    if (!user?.is_active || user.role !== "admin" || user.auth_version !== actor.authVersion)
      throw new MaxotelError(403, "administrator_access_changed", "Administrator access changed.");
    const replay = (
      await db.query<{ fingerprint: string; id: string; revision: number }>(
        `select fingerprint,extension_id as id,revision from maxotel_extension_mutations
         where actor_user_id=$1 and idempotency_key=$2`,
        [actor.id, input.idempotencyKey]
      )
    ).rows[0];
    if (replay) {
      if (replay.fingerprint !== fingerprint)
        throw new MaxotelError(409, "idempotency_conflict", "This request key was already used.");
      return { id: replay.id, revision: replay.revision };
    }

    let old: MaxotelExtensionRow | undefined;
    let row: MaxotelExtensionRow;
    if (mutation.operation === "create") {
      const { extension, agentId, sipUsername, enabled } = mutation.input;
      const { rows } = await db.query<{ count: number }>(
        "select count(*)::int as count from maxotel_extensions"
      );
      if (rows[0]!.count >= limit)
        throw new MaxotelError(409, "extension_limit", `The limit is ${limit} extensions.`);
      await assertMaxotelAgent(db, agentId);
      row = (
        await db.query<MaxotelExtensionRow>(
          `insert into maxotel_extensions(extension,agent_id,sip_username,sip_password_encrypted,enabled)
           values ($1,$2,$3,$4,$5) returning *`,
          [extension, agentId, sipUsername, encrypted, enabled]
        )
      ).rows[0]!;
    } else {
      old = (
        await db.query<MaxotelExtensionRow>("select * from maxotel_extensions where id=$1 for update", [id])
      ).rows[0];
      if (!old || old.deleted_at)
        throw new MaxotelError(404, "extension_not_found", "This extension no longer exists.");
      if (old.revision !== mutation.input.expectedRevision)
        throw new MaxotelError(409, "revision_conflict", "This extension changed. Refresh and reopen it.");
      row = old;
      if (mutation.operation === "edit") {
        const agent = mutation.input.agentId ?? old.agent_id;
        const enabled = mutation.input.enabled ?? old.enabled;
        const username = mutation.input.sipUsername ?? old.sip_username;
        if (enabled || agent !== old.agent_id) await assertMaxotelAgent(db, agent);
        // A replacement can repair an unreadable stored ciphertext.
        let changedPassword = Boolean(password);
        if (password) {
          try {
            changedPassword = decryptSecret(config, old.sip_password_encrypted!) !== password;
          } catch {
            changedPassword = true;
          }
        }
        const changedCredentials = username !== old.sip_username || changedPassword;
        if (changedCredentials || enabled !== old.enabled || agent !== old.agent_id) {
          row = (
            await db.query<MaxotelExtensionRow>(
              `update maxotel_extensions set
                 agent_id=$2, enabled=$3,sip_username=$4,sip_password_encrypted=coalesce($5,sip_password_encrypted),
                 gateway_token=case when $6 then gen_random_uuid() else gateway_token end,
                 binding_changed_at=case when agent_id is distinct from $2 or enabled<>$3 then clock_timestamp() else binding_changed_at end,
                 revision=revision+1,apply_state='pending',registration_state='unknown',diagnostic=null,checked_at=null
               where id=$1 returning *`,
              [
                id,
                agent,
                enabled,
                username,
                changedPassword ? encrypted : null,
                changedCredentials || (enabled && !old.enabled)
              ]
            )
          ).rows[0]!;
        }
      } else if (mutation.operation === "delete") {
        row = (
          await db.query<MaxotelExtensionRow>(
            `update maxotel_extensions set enabled=false,deleted_at=clock_timestamp(),sip_password_encrypted=null,
               revision=revision+1,apply_state='pending',registration_state='unknown',diagnostic=null,checked_at=null
             where id=$1 returning *`,
            [id]
          )
        ).rows[0]!;
      } else if (mutation.operation === "reregister") {
        if (!old.enabled) throw new MaxotelError(409, "extension_disabled", "Enable the extension first.");
        row = (
          await db.query<MaxotelExtensionRow>(
            `update maxotel_extensions set gateway_token=gen_random_uuid(),revision=revision+1,
               apply_state='pending',registration_state='unknown',diagnostic=null,checked_at=null
             where id=$1 returning *`,
            [id]
          )
        ).rows[0]!;
      }
    }

    if (
      old &&
      old.revision !== row.revision &&
      (!row.enabled || old.agent_id !== row.agent_id || old.gateway_token !== row.gateway_token)
    ) {
      await db.query(
        `update call_offers o set state='canceled',reason='registration_unavailable',closed_at=clock_timestamp()
         from calls c where o.call_id=c.id and c.source='maxotel' and c.maxotel_extension=$1
           and c.ended_at is null and c.state='received' and o.state='pending' and o.kind='inbound'`,
        [row.extension]
      );
    }

    const auditOperation =
      operation === "edit" && old?.enabled !== row.enabled ? (row.enabled ? "enable" : "disable") : operation;
    await db.query(
      `insert into maxotel_extension_audit(actor_user_id,operation,extension_id,extension,previous_agent_id,agent_id,revision,result)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        actor.id,
        auditOperation,
        row.id,
        row.extension,
        old?.agent_id ?? null,
        operation === "delete" ? null : row.agent_id,
        row.revision,
        row !== old ? "pending" : operation === "check" ? "requested" : "unchanged"
      ]
    );
    await db.query(
      `insert into maxotel_extension_mutations(actor_user_id,idempotency_key,fingerprint,extension_id,revision)
       values ($1,$2,$3,$4,$5)`,
      [actor.id, input.idempotencyKey, fingerprint, row.id, row.revision]
    );
    return { id: row.id, revision: row.revision };
  });
}

// Read under the existing call admission lock when admitting or accepting an offer.
// An INVITE parked before reassignment cannot become an offer for the new agent.
export async function maxotelAssignedAgent(
  db: pg.Pool | pg.PoolClient,
  extension: string,
  gateway: string,
  receivedAt: number
): Promise<string | null> {
  const { rows } = await db.query<Pick<MaxotelExtensionRow, "agent_id" | "extension" | "gateway_token">>(
    `select m.agent_id,m.extension,m.gateway_token
     from maxotel_extensions m join agents a on a.id=m.agent_id join users u on u.id=a.user_id
     where m.extension=$1 and m.enabled and m.deleted_at is null and u.is_active and u.role='agent'
       and m.binding_changed_at <= to_timestamp($2::double precision / 1000)`,
    [extension, receivedAt]
  );
  const row = rows[0];
  return row && gatewayName(row) === gateway ? row.agent_id : null;
}
