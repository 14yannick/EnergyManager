import { jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { DashboardPreferences, DashboardSettings } from "@energy-manager/shared";
import { sites } from "./sites.js";

/**
 * Which role sees which dashboard tile on a site, and the order dashboards
 * start from. One row per site, absent until an admin first changes
 * something. Only what departs from the app's defaults is stored (see
 * DashboardSettings), so a tile added later needs no migration to appear.
 */
export const dashboardSettings = pgTable("dashboard_settings", {
  siteId: uuid("site_id")
    .primaryKey()
    .references(() => sites.id, { onDelete: "cascade" }),
  settings: jsonb("settings").$type<DashboardSettings>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A person's own choices, keyed by the address they sign in with — lower
 * case, as the identity carries it. The person's and not the party's: two
 * people of one household are on the same party and arrange their dashboards
 * separately, and an administrator may have no party at all.
 */
export const userPreferences = pgTable("user_preferences", {
  email: text("email").primaryKey(),
  dashboard: jsonb("dashboard").$type<DashboardPreferences>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
