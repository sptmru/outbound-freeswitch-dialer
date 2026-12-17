import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import type { MaxotelExtensionsResponse } from "@outbound-dialer/shared";
import { requireAdmin, requireUser } from "../auth/routes.js";
import type { AppConfig } from "../config.js";
import { maxotelExtensionLimit, maxotelSipPassword, maxotelSipUsername } from "../maxotel-config.js";
import {
  listManagedMaxotel,
  listMaxotelAgents,
  managedMaxotel,
  MaxotelError,
  mutateMaxotelExtension
} from "../maxotel-extensions.js";
import { maxotelRegistrationStatus } from "../maxotel-ingress.js";

const path = "/admin/maxotel/extensions";
const agentId = z.uuid();
const sipUsername = z.string().regex(maxotelSipUsername);
const sipPassword = z.string().regex(maxotelSipPassword);
const change = z.object({ idempotencyKey: z.uuid(), expectedRevision: z.number().int().positive() }).strict();
const create = z
  .object({
    idempotencyKey: z.uuid(),
    extension: z.string().regex(/^\d{1,12}$/),
    agentId,
    sipUsername,
    sipPassword,
    enabled: z.boolean()
  })
  .strict();
const edit = change
  .extend({
    agentId: agentId.optional(),
    sipUsername: sipUsername.optional(),
    sipPassword: z.union([sipPassword, z.literal("")]).optional(),
    enabled: z.boolean().optional()
  })
  .strict();

function publicMutationError(error: unknown) {
  if (error instanceof MaxotelError) return error;
  if (typeof error === "object" && error !== null && "code" in error) {
    if (error.code === "23505" && "constraint" in error) {
      switch (error.constraint) {
        case "maxotel_extensions_extension_key":
          return new MaxotelError(409, "duplicate_extension", "This extension number is already configured.");
        case "maxotel_extensions_agent_id_key":
          return new MaxotelError(409, "duplicate_agent", "This agent already has an extension.");
        case "maxotel_extensions_sip_username_key":
          return new MaxotelError(409, "duplicate_sip_username", "This SIP username is already configured.");
      }
    }
    if (error.code === "55P03" || error.code === "57014")
      return new MaxotelError(503, "configuration_busy", "Configuration is busy. Retry the request.");
  }
  // SQL and validation errors can contain input values. Never log the exception or echo it.
  return new MaxotelError(500, "configuration_error", "Could not save the MaxoTel extension.");
}

export function registerMaxotelRoutes(
  app: FastifyInstance,
  config: AppConfig,
  pool: pg.Pool,
  wake: () => void
) {
  app.get(path, async (request, reply): Promise<MaxotelExtensionsResponse | void> => {
    if (!(await requireAdmin(request, reply, config, pool))) return;
    reply.header("Cache-Control", "no-store");
    if (managedMaxotel(config)) return listManagedMaxotel(pool, maxotelExtensionLimit);
    const status = await maxotelRegistrationStatus(config);
    const agents = status.enabled ? await listMaxotelAgents(pool) : [];
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    return {
      enabled: status.enabled,
      mode: status.enabled ? "legacy" : "disabled",
      limit: maxotelExtensionLimit,
      agents: [],
      extensions: status.extensions.map((extension) => ({
        ...extension,
        agent: byId.get(extension.agentId) ?? null,
        enabled: true
      }))
    };
  });

  for (const [operation, method, url] of [
    ["create", "POST", path],
    ["edit", "PATCH", `${path}/:id`],
    ["delete", "DELETE", `${path}/:id`],
    ["check", "POST", `${path}/:id/check`],
    ["reregister", "POST", `${path}/:id/reregister`]
  ] as const) {
    app.route({
      method,
      url,
      async handler(request, reply) {
        const user = await requireUser(request, config, pool);
        if (!user) return reply.code(401).send({ message: "Unauthorized" });
        if (user.role !== "admin") return reply.code(403).send({ message: "Admin role required" });
        reply.header("Cache-Control", "no-store");
        const actor = { id: user.id, authVersion: user.auth_version };
        try {
          const id = z.object({ id: z.uuid() }).safeParse(request.params);
          const invalid = new MaxotelError(
            400,
            "invalid_configuration",
            "Check the extension number, SIP credentials, agent and revision."
          );
          let result;
          if (operation === "create") {
            const input = create.safeParse(request.body);
            if (!input.success) throw invalid;
            result = await mutateMaxotelExtension(
              pool,
              config,
              actor,
              { operation, input: input.data },
              maxotelExtensionLimit
            );
          } else if (operation === "edit") {
            const input = edit.safeParse(request.body);
            if (!id.success || !input.success) throw invalid;
            result = await mutateMaxotelExtension(
              pool,
              config,
              actor,
              { operation, id: id.data.id, input: input.data },
              maxotelExtensionLimit
            );
          } else {
            const input = change.safeParse(request.body);
            if (!id.success || !input.success) throw invalid;
            result = await mutateMaxotelExtension(
              pool,
              config,
              actor,
              { operation, id: id.data.id, input: input.data },
              maxotelExtensionLimit
            );
          }
          wake();
          return reply.code(operation === "create" ? 201 : 202).send(result);
        } catch (error) {
          const safe = publicMutationError(error);
          if (safe.status === 500) request.log.warn("MaxoTel configuration mutation failed");
          return reply.code(safe.status).send({ message: safe.message, code: safe.code });
        }
      }
    });
  }
}
