import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client.js";
import { intervalMetrics } from "../../db/schema/index.js";
import { splitBatteryCharge } from "./split.js";

/** One interval's battery charge, by where it came from. */
export interface ChargeSources {
  solarKwh: number;
  gridKwh: number;
}

/**
 * Every interval's battery charge over a range, split into what the panels
 * and what the grid supplied (see splitBatteryCharge), keyed by the
 * interval's instant in milliseconds and summed over the site's producers.
 *
 * Decided per producer and hour — their charge, their PV, their own meter's
 * import — and then shared out over the hour's intervals in proportion to
 * each one's charge, so the sub-hour shape survives as it does in the
 * production split.
 *
 * The bounds are SQL instants, half-open, as the callers build them.
 */
export async function loadChargeSources(
  siteId: string,
  fromBound: SQL,
  toBoundExclusive: SQL,
): Promise<Map<number, ChargeSources>> {
  const inRange = and(
    eq(intervalMetrics.siteId, siteId),
    sql`${intervalMetrics.ts} >= ${fromBound}`,
    sql`${intervalMetrics.ts} < ${toBoundExclusive}`,
  );
  const hourOf = sql`date_trunc('hour', ${intervalMetrics.ts})`;
  const [hours, intervals] = await Promise.all([
    db
      .select({
        partyId: intervalMetrics.partyId,
        h: sql<string>`${hourOf}`,
        charge: sql<number>`coalesce(sum(${intervalMetrics.valueKwh}) filter (where ${intervalMetrics.metricKind} = 'battery_charge'), 0)::float8`,
        pv: sql<number | null>`sum(${intervalMetrics.valueKwh}) filter (where ${intervalMetrics.metricKind} = 'pv_dc')::float8`,
        imported: sql<number>`coalesce(sum(${intervalMetrics.valueKwh}) filter (where ${intervalMetrics.metricKind} = 'import_grid'), 0)::float8`,
      })
      .from(intervalMetrics)
      .where(and(inRange, inArray(intervalMetrics.metricKind, ["battery_charge", "pv_dc", "import_grid"])))
      .groupBy(intervalMetrics.partyId, hourOf),
    db
      .select({
        partyId: intervalMetrics.partyId,
        ts: intervalMetrics.ts,
        charge: sql<number>`sum(${intervalMetrics.valueKwh})::float8`,
      })
      .from(intervalMetrics)
      .where(and(inRange, eq(intervalMetrics.metricKind, "battery_charge")))
      .groupBy(intervalMetrics.partyId, intervalMetrics.ts),
  ]);

  // The share of each producer-hour's charge that came from the panels.
  const solarShare = new Map<string, number>();
  for (const h of hours) {
    if (h.charge <= 0) continue;
    const { solarKwh } = splitBatteryCharge({ batteryChargeKwh: h.charge, pvDcKwh: h.pv, importKwh: h.imported });
    solarShare.set(`${h.partyId}|${new Date(h.h).getTime()}`, solarKwh / h.charge);
  }

  const out = new Map<number, ChargeSources>();
  for (const i of intervals) {
    if (i.charge <= 0) continue;
    const hour = new Date(i.ts);
    hour.setUTCMinutes(0, 0, 0);
    const share = solarShare.get(`${i.partyId}|${hour.getTime()}`) ?? 1;
    const key = new Date(i.ts).getTime();
    const sum = out.get(key) ?? { solarKwh: 0, gridKwh: 0 };
    sum.solarKwh += i.charge * share;
    sum.gridKwh += i.charge * (1 - share);
    out.set(key, sum);
  }
  return out;
}
