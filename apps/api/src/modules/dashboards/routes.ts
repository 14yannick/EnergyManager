import type { FastifyInstance } from "fastify";
import { dashboardPreferencesSchema, dashboardSettingsSchema } from "@energy-manager/shared";
import { isForeignKeyViolation } from "../../lib/pgErrors.js";
import { getDashboardSettings, getPreferences, saveDashboardSettings, savePreferences } from "./service.js";

export async function dashboardRoutes(app: FastifyInstance) {
  app.get<{ Params: { siteId: string } }>("/api/sites/:siteId/dashboard-settings", async (req) =>
    getDashboardSettings(req.params.siteId),
  );

  app.put<{ Params: { siteId: string } }>("/api/sites/:siteId/dashboard-settings", async (req, reply) => {
    const parsed = dashboardSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid_input", issues: parsed.error.issues });
    }
    try {
      return await saveDashboardSettings(req.params.siteId, parsed.data);
    } catch (err) {
      if (isForeignKeyViolation(err)) return reply.status(404).send({ error: "not_found" });
      throw err;
    }
  });

  // Whose they are comes from the verified identity and from nowhere in the
  // request, so nobody can read or write another person's.
  app.get("/api/me/preferences", async (req) => getPreferences(req.identity.email));

  app.put("/api/me/preferences", async (req, reply) => {
    const parsed = dashboardPreferencesSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid_input", issues: parsed.error.issues });
    }
    return savePreferences(req.identity.email, parsed.data);
  });
}
