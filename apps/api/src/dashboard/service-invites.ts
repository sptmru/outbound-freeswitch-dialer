import { setupTimingFields } from "@outbound-dialer/shared";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { AppConfig } from "../config.js";
import { requireUser } from "../auth/routes.js";
import { recordServiceInviteAuthorization } from "../inbound-metrics.js";
import { AdmissionError } from "../call-admission.js";
import { authorizeServiceInvite, serviceInviteSchema } from "../service-invites.js";
import { authorizePreparedMedia } from "../inbound-media-preparation.js";

export function registerServiceInviteRoutes(app: FastifyInstance, config: AppConfig, pool: pg.Pool) {
  const setupSchema = z.partialRecord(z.enum(setupTimingFields), z.number().int().min(-120000).max(120000));
  app.post("/agent/calls/:callId/legs/:legUuid/setup-timing", async (request, reply) => {
    const user = await requireUser(request, config, pool);
    if (!user) return reply.code(401).send({ message: "Unauthorized" });
    const { callId, legUuid } = z.object({ callId: z.guid(), legUuid: z.guid() }).parse(request.params);
    const offsets = setupSchema.parse(request.body);
    const owned = await pool.query(
      `select 1 from call_legs l join call_participants p on p.id=l.participant_id and p.call_id=l.call_id
       join agents a on a.id=p.agent_id where l.call_id=$1 and l.freeswitch_uuid=$2
       and l.type='agent' and p.role='agent' and a.user_id=$3
       and p.created_at>clock_timestamp()-interval '5 minutes'`,
      [callId, legUuid, user.id]
    );
    if (!owned.rowCount) return reply.code(404).send({ message: "Recent participation not found" });
    request.log.info(
      { event: "browser_setup_timing", callId, legUuid, offsets },
      "Browser call setup timing"
    );
    return reply.code(204).send();
  });

  app.post("/agent/service-invites/authorize", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = await requireUser(request, config, pool);
    if (!user) return reply.code(401).send({ message: "Unauthorized" });
    const input = serviceInviteSchema.parse(request.body);
    const agent = (await pool.query("select id from agents where user_id=$1", [user.id])).rows[0];
    let authorized = false;
    try {
      if (agent) {
        const actor = { agentId: agent.id, userId: user.id, authVersion: user.auth_version };
        authorized = await authorizeServiceInvite(pool, actor, input);
        if (!authorized && config.CALL_COORDINATION_ENABLED)
          authorized = await authorizePreparedMedia(pool, actor, input);
      }
    } catch (error) {
      if (!(error instanceof AdmissionError)) throw error;
      recordServiceInviteAuthorization("admission_unavailable");
    }
    if (!authorized) {
      request.log.info(
        {
          event: "service_invite_authorization_refused",
          callId: input.callId,
          operationId: input.operationId
        },
        "Service invitation authorization refused"
      );
      return reply
        .code(409)
        .send({ message: "Service invitation is unavailable", code: "service_invite_unavailable" });
    }
    return { authorized: true, ...input };
  });
}
