import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { coordinationErrorCodes } from "@outbound-dialer/shared";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { requireUser } from "../auth/routes.js";
import { AdmissionError } from "../call-admission.js";
import { deskMutationSchema } from "../call-coordination-contracts.js";
import { ignoreInboundOffer, readInboundOffer } from "../inbound-dispatcher.js";
import { acceptInboundOffer } from "../inbound-acceptance.js";
import { CapacityError } from "../call-capacity.js";
import { ExecutionError } from "../call-executor.js";
import { mutateTransferOffer } from "../transfer-offers.js";
import {
  activatePreparedMedia,
  discardUnusedInboundMedia,
  prepareInboundMedia
} from "../inbound-media-preparation.js";

export function registerCallOfferRoutes(
  app: FastifyInstance,
  config: AppConfig,
  pool: pg.Pool,
  connection?: { wakeExecutor(operationId: string): Promise<void> },
  transferConnection?: { wakeExecutor(operationId: string): Promise<void> }
) {
  const preparationEnabled = config.CALL_COORDINATION_ENABLED;
  if (preparationEnabled) {
    let cleaning = false;
    const timer = setInterval(() => {
      if (cleaning) return;
      cleaning = true;
      void discardUnusedInboundMedia(pool, config)
        .catch((err) => app.log.warn({ err }, "Inbound media preparation cleanup failed"))
        .finally(() => {
          cleaning = false;
        });
    }, 500);
    timer.unref();
    app.addHook("onClose", async () => {
      clearInterval(timer);
    });
  }
  for (const action of ["prepare-media", "activate-media"] as const) {
    app.post(`/agent/call-offers/:offerId/${action}`, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!preparationEnabled) return reply.code(404).send({ message: "Media preparation is unavailable" });
      const user = await requireUser(request, config, pool);
      if (!user) return reply.code(401).send({ message: "Unauthorized" });
      const agent = (await pool.query("select id from agents where user_id=$1", [user.id])).rows[0];
      if (!agent) return reply.code(409).send({ message: "Agent Desk is unavailable" });
      const actor = { userId: user.id, agentId: agent.id, authVersion: user.auth_version };
      const { offerId } = z.object({ offerId: z.guid() }).parse(request.params);
      if (action === "activate-media")
        return {
          ok: await activatePreparedMedia(
            pool,
            actor,
            offerId,
            z.object({ legUuid: z.guid() }).strict().parse(request.body).legUuid
          )
        };
      const input = deskMutationSchema.parse(request.body);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return {
            ok: await prepareInboundMedia(pool, config, actor, offerId, input, (err) =>
              request.log.warn({ err }, "Inbound media preparation failed")
            )
          };
        } catch (err) {
          if (err instanceof AdmissionError) return { ok: false };
          if (
            typeof err !== "object" ||
            err === null ||
            !("code" in err) ||
            !["55P03", "57014"].includes(String(err.code))
          )
            throw err;
          if (attempt === 0) await delay(40);
        }
      }
      return { ok: false };
    });
  }
  for (const action of ["snapshot", "ignore", "accept"] as const) {
    const method = action === "snapshot" ? "GET" : "POST";
    app.route({
      method,
      url: method === "GET" ? "/agent/call-offers" : `/agent/call-offers/:offerId/${action}`,
      handler: async (request, reply) => {
        const user = await requireUser(request, config, pool);
        if (!user) return reply.code(401).send({ message: "Unauthorized" });
        const agent = (await pool.query("select id from agents where user_id=$1", [user.id])).rows[0];
        if (!agent)
          return reply
            .code(409)
            .send({ message: "Agent Desk is unavailable", code: "coordination_unavailable", revision: null });
        const actor = { userId: user.id, agentId: agent.id, authVersion: user.auth_version };
        reply.header("Cache-Control", "no-store");
        try {
          if (method === "GET") {
            const query = z.object({ deskSessionId: z.guid() }).strict().parse(request.query);
            return await readInboundOffer(pool, actor, query.deskSessionId);
          }
          const { offerId } = z.object({ offerId: z.guid() }).parse(request.params);
          const input = (
            action === "accept"
              ? deskMutationSchema.extend({ preparedLegUuid: z.guid().optional() })
              : deskMutationSchema
          ).parse(request.body);
          const offer = (
            await pool.query("select kind from call_offers where id=$1 and agent_id=$2", [
              offerId,
              actor.agentId
            ])
          ).rows[0];
          const executor = offer?.kind === "transfer" ? transferConnection : connection;
          if (action === "accept" && !executor) throw new AdmissionError("coordination_unavailable");
          const result =
            offer?.kind === "transfer"
              ? await mutateTransferOffer(
                  pool,
                  actor,
                  offerId,
                  input,
                  action === "accept" ? "accept" : "ignore"
                )
              : action === "accept"
                ? await acceptInboundOffer(pool, actor, offerId, input)
                : await ignoreInboundOffer(pool, actor, offerId, input);
          if ("conflict" in result)
            return reply
              .code(409)
              .send({ message: result.conflict, code: result.conflict, revision: input.expectedRevision });
          if ("operationId" in result && executor) {
            // Response never awaits media/ESL. Durable polling recovers a lost wake.
            void executor
              .wakeExecutor(result.operationId)
              .catch((error) => request.log.error({ err: error }, "Call connection wake failed"));
          }
          return result;
        } catch (error) {
          if (
            !(error instanceof AdmissionError) &&
            !(error instanceof ExecutionError) &&
            !(error instanceof CapacityError)
          )
            throw error;
          const code =
            error instanceof CapacityError
              ? "capacity_exhausted"
              : (coordinationErrorCodes.find((code) => code === error.reason) ?? "coordination_unavailable");
          return reply.code(409).send({ message: error.reason, code, revision: null });
        }
      }
    });
  }
}
