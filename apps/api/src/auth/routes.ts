import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type {
  CreateUserRequest,
  DeleteResponse,
  PublicUser,
  UpdateUserRequest,
  UpdateUserResponse
} from "@outbound-dialer/shared";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { hashSecret, verifySecret } from "./passwords.js";
import { signAuthToken, verifyAuthToken } from "./tokens.js";
import { SESSION_COOKIE_NAME } from "../security.js";
import {
  createUserWithOptionalAgent,
  ensureAgentForUser,
  findUserByEmail,
  findUserById,
  toPublicUser
} from "../users.js";
import {
  deleteAgentDirectory,
  refreshDeletedAgentRegistrations as refreshFreeSwitchDeletedAgentRegistrations,
  type AgentRegistrationRefreshResult
} from "../freeswitch/provisioning.js";
import { ADMISSION_LOCK_NAMESPACE } from "../call-admission.js";
import { cancelPendingAgentWork } from "../eligibility.js";
import { lockUserMediaAction } from "../user-media-lock.js";

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1)
});

const createUserSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1),
  role: z.enum(["agent", "admin"]),
  password: z.string().min(12),
  callerId: z.string().trim().min(1).max(80).nullable().optional()
}) satisfies z.ZodType<CreateUserRequest>;

const userParamsSchema = z.object({
  userId: z.guid()
});

const updateUserSchema = z
  .object({
    email: z.string().email().optional(),
    name: z.string().min(1).max(160).optional(),
    role: z.enum(["agent", "admin"]).optional(),
    isActive: z.boolean().optional(),
    password: z.string().min(12).optional(),
    callerId: z.string().trim().min(1).max(80).nullable().optional()
  })
  .refine(
    (value) => Object.keys(value).length > 0,
    "At least one user field is required"
  ) satisfies z.ZodType<UpdateUserRequest>;

export function registerAuthRoutes(app: FastifyInstance, config: AppConfig, pool: pg.Pool): void {
  app.post("/auth/login", async (request, reply) => {
    const input = loginSchema.parse(request.body);
    const user = await findUserByEmail(pool, input.email);

    if (!user || user.is_active === false || !(await verifySecret(input.password, user.password_hash))) {
      return reply.code(401).send({ message: "Invalid email or password" });
    }

    const token = signAuthToken(config, {
      sub: user.id,
      email: user.email,
      role: user.role,
      ver: user.auth_version
    });
    reply.setCookie(SESSION_COOKIE_NAME, token, sessionCookieOptions(config));
    return { token, user: toPublicUser(user) };
  });

  app.post("/auth/logout", async (_request, reply) => {
    reply.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions(config));
    return reply.code(204).send();
  });

  app.get("/auth/me", async (request, reply) => {
    const user = await requireUser(request, config, pool);
    if (!user) {
      return reply.code(401).send({ message: "Unauthorized" });
    }

    return { user: toPublicUser(user) };
  });

  app.post("/admin/users", async (request, reply) => {
    const actor = await requireUser(request, config, pool);
    if (!actor) {
      return reply.code(401).send({ message: "Unauthorized" });
    }
    if (actor.role !== "admin") {
      return reply.code(403).send({ message: "Admin role required" });
    }

    const input = createUserSchema.parse(request.body);
    const created = await createUserWithOptionalAgent(pool, config, input, {
      onProvisioningError: (error) =>
        request.log.warn(
          { message: error instanceof Error ? error.message : String(error) },
          "FreeSWITCH agent directory provisioning failed after user creation; reconciliation will retry"
        )
    });
    return reply.code(201).send(created);
  });

  app.patch("/admin/users/:userId", async (request, reply): Promise<UpdateUserResponse | void> => {
    const actor = await requireUser(request, config, pool);
    if (!actor) {
      return reply.code(401).send({ message: "Unauthorized" });
    }
    if (actor.role !== "admin") {
      return reply.code(403).send({ message: "Admin role required" });
    }
    const params = userParamsSchema.parse(request.params);
    const input = updateUserSchema.parse(request.body);
    if (params.userId === actor.id && (input.isActive === false || input.role === "agent")) {
      return reply.code(409).send({ message: "You cannot deactivate or remove your own admin access" });
    }

    const updated = await updateUser(pool, config, params.userId, input, {
      onProvisioningError: (error) =>
        request.log.warn(
          { message: error instanceof Error ? error.message : String(error) },
          "FreeSWITCH agent provisioning failed after user update; reconciliation will retry"
        ),
      onRegistrationRefreshError: (details) =>
        request.log.warn(details, "FreeSWITCH registration refresh failed after user update")
    });
    if (updated === "not_found") {
      return reply.code(404).send({ message: "User not found" });
    }
    if (updated === "active_call") {
      return reply.code(409).send({ message: "User has an active call" });
    }
    if (updated === "active_supervisor") {
      return reply.code(409).send({ message: "User has an active live-call monitoring session" });
    }
    return { user: updated };
  });

  app.delete("/admin/users/:userId", async (request, reply): Promise<DeleteResponse | void> => {
    const actor = await requireUser(request, config, pool);
    if (!actor) {
      return reply.code(401).send({ message: "Unauthorized" });
    }
    if (actor.role !== "admin") {
      return reply.code(403).send({ message: "Admin role required" });
    }

    const params = userParamsSchema.parse(request.params);
    if (params.userId === actor.id) {
      return reply.code(409).send({ message: "You cannot deactivate your own user" });
    }

    const deleted = await deleteUser(pool, config, params.userId, {
      onProvisioningError: (error) => {
        request.log.warn(
          { message: error instanceof Error ? error.message : String(error) },
          "FreeSWITCH agent cleanup failed after user deactivation; reconciliation will retry"
        );
      },
      onRegistrationRefreshError: (details) => {
        request.log.warn(details, "FreeSWITCH agent registration refresh failed after user deactivation");
      }
    });
    if (deleted === "not_found") {
      return reply.code(404).send({ message: "User not found" });
    }
    if (deleted === "active_call") {
      return reply.code(409).send({ message: "User has an active call" });
    }
    if (deleted === "active_supervisor") {
      return reply.code(409).send({ message: "User has an active live-call monitoring session" });
    }
    return { ok: true };
  });
}

async function updateUser(
  pool: pg.Pool,
  config: AppConfig,
  userId: string,
  input: UpdateUserRequest,
  options: DeleteUserOptions = {}
): Promise<ReturnType<typeof toPublicUser> | "not_found" | "active_call" | "active_supervisor"> {
  const passwordHash = input.password ? await hashSecret(input.password) : null;
  const client = await pool.connect();
  const removedSipUsernames: string[] = [];
  let publicUser: ReturnType<typeof toPublicUser> | null = null;
  let deactivated = false;
  try {
    await client.query("begin");
    await client.query("set local lock_timeout='250ms'");
    await client.query("set local statement_timeout='500ms'");
    await client.query("set local idle_in_transaction_session_timeout='1000ms'");
    await client.query("select pg_advisory_xact_lock($1,0)", [ADMISSION_LOCK_NAMESPACE]);
    await lockUserMediaAction(client, userId);
    const current = await client.query<{
      id: string;
      email: string;
      name: string;
      role: "agent" | "admin";
      password_hash: string;
      auth_version: number;
      is_active: boolean;
      created_at: Date;
      updated_at: Date;
    }>("select * from users where id = $1 for update", [userId]);
    const existing = current.rows[0];
    if (!existing) {
      await client.query("rollback");
      return "not_found";
    }

    await client.query("select user_id from admin_supervisor_endpoints where user_id=$1 for update", [
      userId
    ]);
    deactivated = existing.is_active && input.isActive === false;
    const supervisorAccessRemoved = deactivated || (existing.role === "admin" && input.role === "agent");
    const revokeSessions = Boolean(input.password) || deactivated;
    if (deactivated) {
      const activeCalls = await client.query(
        `
          select 1
          from agents a left join agent_call_slots s on s.agent_id=a.id
          where a.user_id=$1 and ((s.state<>'free' and (s.call_id is not null or exists(select 1 from call_admission_migration where not reconciliation_required and reconciled_at is not null))) or exists(
            select 1 from calls where calls.agent_id=a.id and calls.ended_at is null
            and calls.state not in ('completed','failed','canceled','agent_released')))
          limit 1
        `,
        [userId]
      );
      if (activeCalls.rowCount) {
        await client.query("rollback");
        return "active_call";
      }
    }
    if (supervisorAccessRemoved) {
      const activeSupervisor = await client.query(
        `select 1
         from call_supervisor_sessions
         where actor_user_id = $1
           and state in ('connecting', 'active')
         limit 1`,
        [userId]
      );
      if (activeSupervisor.rowCount) {
        await client.query("rollback");
        return "active_supervisor";
      }
    }

    const updated = await client.query<typeof existing>(
      `
        update users
        set email = $2,
            name = $3,
            role = $4,
            is_active = $5,
            password_hash = $6,
            auth_version = auth_version + $7,
            updated_at = now()
        where id = $1
        returning *
      `,
      [
        userId,
        (input.email ?? existing.email).toLowerCase(),
        input.name ?? existing.name,
        input.role ?? existing.role,
        input.isActive ?? existing.is_active,
        passwordHash ?? existing.password_hash,
        revokeSessions ? 1 : 0
      ]
    );
    await client.query(
      `update agents
       set display_name = $2,
           caller_id = case when $3::boolean then $4 else caller_id end,
           updated_at = now()
       where user_id = $1`,
      [userId, input.name ?? existing.name, input.callerId !== undefined, input.callerId ?? null]
    );
    await client.query(
      "update admin_supervisor_endpoints set display_name = $2, updated_at = now() where user_id = $1",
      [userId, `${input.name ?? existing.name} (supervisor)`]
    );
    if (deactivated) {
      await client.query(
        "update agents set status = 'offline', registered = false, updated_at = now() where user_id = $1",
        [userId]
      );
    }
    if (revokeSessions) {
      const affected = await client.query<{ id: string }>(
        "select id from agents where user_id=$1 order by id for update",
        [userId]
      );
      for (const agent of affected.rows)
        await client.query("select agent_id from agent_call_slots where agent_id=$1 for update", [agent.id]);
      await client.query(
        "update agent_desk_sessions set ready=false,revoked_at=coalesce(revoked_at,clock_timestamp()) where agent_id=any($1::uuid[]) and revoked_at is null",
        [affected.rows.map((a) => a.id)]
      );
      await cancelPendingAgentWork(
        client,
        affected.rows.map((a) => a.id),
        "session_revoked"
      );
    }
    if (deactivated) {
      const agents = await client.query<{ sip_username: string }>(
        "select sip_username from agents where user_id = $1",
        [userId]
      );
      removedSipUsernames.push(...agents.rows.map((agent) => agent.sip_username));
    }
    if (supervisorAccessRemoved) {
      const supervisorEndpoints = await client.query<{ sip_username: string }>(
        `update admin_supervisor_endpoints
         set registered = false, updated_at = now()
         where user_id = $1
         returning sip_username`,
        [userId]
      );
      removedSipUsernames.push(...supervisorEndpoints.rows.map((endpoint) => endpoint.sip_username));
    }
    publicUser = toPublicUser(updated.rows[0]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }

  try {
    if (removedSipUsernames.length) {
      await Promise.all(removedSipUsernames.map((sipUsername) => deleteAgentDirectory(config, sipUsername)));
      const refresh = await (
        options.refreshDeletedAgentRegistrations ?? refreshFreeSwitchDeletedAgentRegistrations
      )(config, removedSipUsernames);
      if (refresh.errors.length) {
        options.onRegistrationRefreshError?.({
          errors: refresh.errors,
          sipUsernames: removedSipUsernames,
          userId
        });
      }
    } else if (publicUser?.isActive) {
      const ensuredAgent = await ensureAgentForUser(pool, config, publicUser);
      if (input.callerId !== undefined) {
        await pool.query("update agents set caller_id = $2, updated_at = now() where id = $1", [
          ensuredAgent.id,
          input.callerId
        ]);
      }
    }
  } catch (error) {
    if (!options.onProvisioningError) throw error;
    options.onProvisioningError(error);
  }
  return publicUser ?? "not_found";
}

async function deleteUser(
  pool: pg.Pool,
  config: AppConfig,
  userId: string,
  options: DeleteUserOptions = {}
): Promise<"deleted" | "not_found" | "active_call" | "active_supervisor"> {
  const client = await pool.connect();
  let deletedAgentSipUsernames: string[] = [];
  try {
    await client.query("begin");
    await client.query("set local lock_timeout='250ms'");
    await client.query("set local statement_timeout='500ms'");
    await client.query("set local idle_in_transaction_session_timeout='1000ms'");
    await client.query("select pg_advisory_xact_lock($1,0)", [ADMISSION_LOCK_NAMESPACE]);
    await lockUserMediaAction(client, userId);
    const user = await client.query("select id from users where id = $1 for update", [userId]);
    if (!user.rowCount) {
      await client.query("rollback");
      return "not_found";
    }

    await client.query("select user_id from admin_supervisor_endpoints where user_id=$1 for update", [
      userId
    ]);
    const activeCalls = await client.query(
      `
        select 1
        from agents a left join agent_call_slots s on s.agent_id=a.id
        where a.user_id=$1 and ((s.state<>'free' and (s.call_id is not null or exists(select 1 from call_admission_migration where not reconciliation_required and reconciled_at is not null))) or exists(
          select 1 from calls where calls.agent_id=a.id and calls.ended_at is null
          and calls.state not in ('completed','failed','canceled','agent_released')))
        limit 1
      `,
      [userId]
    );
    if (activeCalls.rowCount) {
      await client.query("rollback");
      return "active_call";
    }

    const activeSupervisor = await client.query(
      `select 1
       from call_supervisor_sessions
       where actor_user_id = $1
         and state in ('connecting', 'active')
       limit 1`,
      [userId]
    );
    if (activeSupervisor.rowCount) {
      await client.query("rollback");
      return "active_supervisor";
    }

    const endpoints = await client.query<{ sip_username: string }>(
      `select sip_username from agents where user_id = $1
       union all
       select sip_username from admin_supervisor_endpoints where user_id = $1`,
      [userId]
    );
    deletedAgentSipUsernames = endpoints.rows.map((endpoint) => endpoint.sip_username);

    const affected = (
      await client.query<{ id: string }>("select id from agents where user_id=$1 order by id for update", [
        userId
      ])
    ).rows.map((a) => a.id);
    for (const agentId of affected)
      await client.query("select agent_id from agent_call_slots where agent_id=$1 for update", [agentId]);
    await client.query(
      "update agent_desk_sessions set ready=false,revoked_at=coalesce(revoked_at,clock_timestamp()) where agent_id=any($1::uuid[]) and revoked_at is null",
      [affected]
    );
    await cancelPendingAgentWork(client, affected, "user_access_changed");
    await client.query(
      "update users set is_active = false, auth_version = auth_version + 1, updated_at = now() where id = $1",
      [userId]
    );
    await client.query(
      "update agents set status = 'offline', registered = false, updated_at = now() where user_id = $1",
      [userId]
    );
    await client.query(
      "update admin_supervisor_endpoints set registered = false, updated_at = now() where user_id = $1",
      [userId]
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }

  try {
    await Promise.all(
      deletedAgentSipUsernames.map((sipUsername) => deleteAgentDirectory(config, sipUsername))
    );
    const registrationRefresh = await (
      options.refreshDeletedAgentRegistrations ?? refreshFreeSwitchDeletedAgentRegistrations
    )(config, deletedAgentSipUsernames);
    if (registrationRefresh.errors.length) {
      options.onRegistrationRefreshError?.({
        errors: registrationRefresh.errors,
        sipUsernames: deletedAgentSipUsernames,
        userId
      });
    }
  } catch (error) {
    if (!options.onProvisioningError) throw error;
    options.onProvisioningError(error);
  }
  return "deleted";
}

type DeleteUserOptions = {
  refreshDeletedAgentRegistrations?: typeof refreshFreeSwitchDeletedAgentRegistrations;
  onRegistrationRefreshError?: (details: {
    errors: AgentRegistrationRefreshResult["errors"];
    sipUsernames: string[];
    userId: string;
  }) => void;
  onProvisioningError?: (error: unknown) => void;
};

export async function requireUser(request: FastifyRequest, config: AppConfig, pool: pg.Pool) {
  const authorization = request.headers.authorization;
  const bearerToken = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : null;
  const token = bearerToken || request.cookies[SESSION_COOKIE_NAME] || null;
  if (!token) {
    return null;
  }

  const payload = verifyAuthToken(config, token);
  if (!payload) {
    return null;
  }

  const user = await findUserById(pool, payload.sub);
  return !user || user.is_active === false || user.auth_version !== payload.ver ? null : user;
}

export async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
  config: AppConfig,
  pool: pg.Pool
): Promise<PublicUser | null> {
  const user = await requireUser(request, config, pool);
  if (!user) {
    reply.code(401).send({ message: "Unauthorized" });
    return null;
  }
  if (user.role !== "admin") {
    reply.code(403).send({ message: "Admin role required" });
    return null;
  }
  return toPublicUser(user);
}

function sessionCookieOptions(config: AppConfig) {
  return {
    httpOnly: true,
    maxAge: config.JWT_EXPIRES_SECONDS,
    path: "/",
    sameSite: "strict" as const,
    secure: config.NODE_ENV === "production"
  };
}

export const __testing = {
  deleteUser,
  updateUser
};
