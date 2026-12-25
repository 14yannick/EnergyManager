import { eq } from "drizzle-orm";
import {
  DEFAULT_DASHBOARD_PREFERENCES,
  DEFAULT_DASHBOARD_SETTINGS,
  isTileId,
  type DashboardPreferences,
  type DashboardSettings,
} from "@energy-manager/shared";
import { db } from "../../db/client.js";
import { dashboardSettings, userPreferences } from "../../db/schema/index.js";

/** Stored under this while authentication is off: there is one operator and no address. */
const NO_ADDRESS = "local";

const keyOf = (email: string | null) => email?.toLowerCase() ?? NO_ADDRESS;

/** A tile the app has since dropped may still be named in a stored list. */
export async function getDashboardSettings(siteId: string): Promise<DashboardSettings> {
  const [row] = await db.select().from(dashboardSettings).where(eq(dashboardSettings.siteId, siteId));
  if (!row) return DEFAULT_DASHBOARD_SETTINGS;
  return { tiles: row.settings.tiles ?? {}, order: (row.settings.order ?? []).filter(isTileId) };
}

export async function saveDashboardSettings(siteId: string, settings: DashboardSettings): Promise<DashboardSettings> {
  await db
    .insert(dashboardSettings)
    .values({ siteId, settings })
    .onConflictDoUpdate({ target: dashboardSettings.siteId, set: { settings, updatedAt: new Date() } });
  return settings;
}

export async function getPreferences(email: string | null): Promise<DashboardPreferences> {
  const [row] = await db.select().from(userPreferences).where(eq(userPreferences.email, keyOf(email)));
  if (!row) return DEFAULT_DASHBOARD_PREFERENCES;
  const d = row.dashboard;
  return {
    favourites: (d.favourites ?? []).filter(isTileId),
    hidden: (d.hidden ?? []).filter(isTileId),
    order: (d.order ?? []).filter(isTileId),
    ...(d.hiddenSeries ? { hiddenSeries: d.hiddenSeries } : {}),
  };
}

export async function savePreferences(
  email: string | null,
  dashboard: DashboardPreferences,
): Promise<DashboardPreferences> {
  await db
    .insert(userPreferences)
    .values({ email: keyOf(email), dashboard })
    .onConflictDoUpdate({ target: userPreferences.email, set: { dashboard, updatedAt: new Date() } });
  return dashboard;
}
