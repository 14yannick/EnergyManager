import { and, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { effectiveSensorProfile, isVzevMember, type VzevLiveView } from "@energy-manager/shared";
import { db } from "../../db/client.js";
import { intervalMetrics, parties, tariffPeriods } from "../../db/schema/index.js";
import { toNumber } from "../../lib/numeric.js";
import { activeSensors } from "../partySensors/service.js";
import { loadVzevSettlement } from "../vzev/settlement.js";
import { getDailySavings } from "../savings/service.js";
import { fetchHaNumericStates, fetchStatisticMeans } from "./haClient.js";
import { localHourMinute } from "./skyReference.js";
import { loadChargeSources } from "./batteryCharge.js";
import { SITE_TZ, localDayHour } from "./forecastCurve.js";

/**
 * The vZEV right now and today so far, as a participant sees it (see
 * VzevLiveView): what the plants make and feed in, summed over the
 * producers, and what the participants draw — the viewer's own, and the
 * others' together.
 *
 * `viewerPartyId` is whose view it is. The route decides that: a
 * participant is always themselves, an admin or a viewer may name anybody
 * on the site. Nobody's consumption but the viewer's is returned on its
 * own; the rest only ever as one sum.
 *
 * Returns null when the viewer is not on this site.
 */
export async function getVzevLiveView(
  siteId: string,
  viewerPartyId: string | null,
  /** The instant "today" is read against — the present, unless a caller is checking another day. */
  now: Date = new Date(),
): Promise<VzevLiveView | null> {
  const siteParties = await db.select().from(parties).where(eq(parties.siteId, siteId));
  const viewerRow = viewerPartyId ? siteParties.find((p) => p.id === viewerPartyId) : undefined;
  if (viewerPartyId && !viewerRow) return null;

  const producers = new Set(siteParties.filter((p) => effectiveSensorProfile(p).feedIn).map((p) => p.id));
  // Who draws from the vZEV: every member with a meter in it. A producer is
  // one of them. What their plant makes and keeps is in the production
  // figures; what their meter draws — at night, or from another producer's
  // plant — is consumption like anyone's, and the vZEV's feed-in covers it
  // on the same terms.
  const consumers = siteParties.filter((p) => isVzevMember(p.role));
  const viewerConsumes = viewerRow != null && consumers.some((p) => p.id === viewerRow.id);
  const otherIds = new Set(consumers.filter((p) => p.id !== viewerRow?.id).map((p) => p.id));

  const viewerId = viewerConsumes ? viewerRow!.id : null;
  const [power, today, ownCurve] = await Promise.all([
    readPower(siteId, producers, viewerId, otherIds),
    readToday(siteId, now, viewerId, otherIds, producers),
    viewerId ? readOwnCurve(siteId, viewerId, now) : Promise.resolve([]),
  ]);
  // Closed by this instant's reading, so the curve reaches "now".
  const ownPower =
    ownCurve.length > 0 && power.ownW != null ? [...ownCurve, { ts: now.toISOString(), w: Math.round(power.ownW) }] : ownCurve;

  return {
    at: now.toISOString(),
    producerCount: producers.size,
    viewer: viewerRow
      ? { partyId: viewerRow.id, name: viewerRow.name, isProducer: producers.has(viewerRow.id), consumes: viewerConsumes }
      : null,
    power,
    ownPower,
    today,
  };
}

/**
 * The 5-minute statistics move every five minutes while the page asks every
 * minute: kept two minutes per member.
 */
const OWN_CURVE_TTL_MS = 2 * 60 * 1000;
const ownCurveCache = new Map<string, { at: number; samples: Array<{ ts: string; w: number }> }>();

/**
 * One member's draw at their meter since local midnight, from Home
 * Assistant's 5-minute means — their import sensor, or for a producer
 * without one the import side of their export sensor, as `readPower` reads
 * it at the instant. Best-effort: empty when Home Assistant cannot be read.
 */
async function readOwnCurve(siteId: string, partyId: string, now: Date): Promise<Array<{ ts: string; w: number }>> {
  const sensors = (await activeSensors(siteId, "live")).filter((s) => s.partyId === partyId);
  const imports = sensors.filter((s) => s.kind === "live_import_power");
  const source = imports.length > 0 ? imports : sensors.filter((s) => s.kind === "live_export_power");
  if (source.length === 0) return [];
  const key = `${partyId}:${source.map((s) => `${s.entityId}:${s.inverted ? 1 : 0}`).sort().join(",")}`;
  const cached = ownCurveCache.get(key);
  if (cached && now.getTime() - cached.at < OWN_CURVE_TTL_MS) return cached.samples;
  try {
    const { hour, minute } = localHourMinute(now);
    const start = new Date(now.getTime() - (hour * 60 + minute) * 60 * 1000);
    start.setUTCSeconds(0, 0);
    const means = await fetchStatisticMeans([...new Set(source.map((s) => s.entityId))], start, now, "5minute");
    const byBucket = new Map<number, number>();
    for (const s of source) {
      for (const b of means.get(s.entityId) ?? []) {
        const value = s.inverted ? -b.mean : b.mean;
        // An import sensor counts the draw floored; an export sensor counts
        // it as its other sign.
        const draw = imports.length > 0 ? Math.max(value, 0) : -value;
        byBucket.set(b.start.getTime(), (byBucket.get(b.start.getTime()) ?? 0) + draw);
      }
    }
    const samples = [...byBucket.entries()]
      .sort(([a], [b]) => a - b)
      .map(([t, w]) => ({ ts: new Date(t).toISOString(), w: Math.max(Math.round(w), 0) }));
    ownCurveCache.set(key, { at: now.getTime(), samples });
    return samples;
  } catch {
    return cached?.samples ?? [];
  }
}

/** The instant's watts, from the participants' live sensors. */
async function readPower(
  siteId: string,
  producers: Set<string>,
  viewerId: string | null,
  otherIds: Set<string>,
): Promise<VzevLiveView["power"]> {
  const sensors = await activeSensors(siteId, "live");
  const states = sensors.length > 0 ? await fetchHaNumericStates([...new Set(sensors.map((s) => s.entityId))]) : new Map<string, number>();

  /** One kind's readings among some participants, each turned the way its kind names. */
  const values = (kind: (typeof sensors)[number]["kind"], of: (partyId: string) => boolean): number[] =>
    sensors
      .filter((s) => s.kind === kind && of(s.partyId))
      .map((s) => {
        const value = states.get(s.entityId);
        return value == null ? null : s.inverted ? -value : value;
      })
      .filter((v): v is number => v != null);
  const sum = (list: number[]): number | null => (list.length === 0 ? null : list.reduce((a, b) => a + b, 0));

  const isProducer = (id: string) => producers.has(id);
  /**
   * What one member is drawing at their meter. Their import sensor where
   * they map one. Failing that, a producer's export sensor read the other
   * way: it is the same meter, and it reads one direction at a time. Null
   * when neither says anything.
   */
  const drawOf = (partyId: string): number | null => {
    const imported = sum(values("live_import_power", (id) => id === partyId).map((v) => Math.max(v, 0)));
    if (imported != null) return imported;
    return sum(values("live_export_power", (id) => id === partyId).map((v) => Math.max(-v, 0)));
  };
  const known = [...otherIds].map(drawOf).filter((v): v is number => v != null);
  const ownW = viewerId ? drawOf(viewerId) : null;
  const ownLoadW = viewerId ? sum(values("live_load_power", (id) => id === viewerId)) : null;

  return {
    productionW: sum(values("live_pv_power", isProducer)),
    // Each producer's own surplus, never netted against another's draw: a
    // plant importing at this moment takes nothing off what its neighbour
    // is feeding in.
    feedInW: sum(values("live_export_power", isProducer).map((v) => Math.max(v, 0))),
    ownW,
    othersW: known.length > 0 ? known.reduce((a, b) => a + b, 0) : null,
    // The viewer's whole house, where they map its load: what it runs on,
    // the grid's share and their own plant's together.
    ownLoadW,
    // A producer's house runs on their own plant for whatever its meter does
    // not draw. A participant without a plant has no such share: any gap
    // between their load and their meter is sensor disagreement.
    ownSolarW:
      viewerId && producers.has(viewerId) && ownLoadW != null && ownW != null ? Math.max(ownLoadW - ownW, 0) : null,
  };
}

/**
 * The plant's own use today as the revenue chart counts it: direct use plus
 * what the battery gave back to the house — so the vZEV picture, the
 * revenue and the consumption page say the same of it. Kept two minutes per
 * site and day: the picture asks every minute, the readings move with the
 * sync. Null when it cannot be worked out; the caller then falls back.
 */
const OWN_USE_TTL_MS = 2 * 60 * 1000;
const ownUseCache = new Map<string, { at: number; kwh: number | null }>();

async function plantOwnUseKwh(siteId: string, day: string): Promise<number | null> {
  const key = `${siteId}:${day}`;
  const cached = ownUseCache.get(key);
  if (cached && Date.now() - cached.at < OWN_USE_TTL_MS) return cached.kwh;
  try {
    const [row] = await getDailySavings(siteId, day, day, "daily");
    const kwh = row ? Math.max(row.directUseKwh, 0) + Math.max(row.batteryDischargeConsumedKwh, 0) : null;
    ownUseCache.set(key, { at: Date.now(), kwh });
    return kwh;
  } catch {
    return cached?.kwh ?? null;
  }
}

/**
 * The day's kWh so far, from the readings — and how the participants'
 * consumption was covered, settled one interval at a time.
 *
 * The settlement cannot be done on the day's totals: what the plants feed in
 * at noon covers nobody's evening. So each stored interval is settled on
 * its own (see vzev/settlement.ts) — the feed-in of that quarter-hour
 * against what each member drew in it — and the results are summed.
 */
async function readToday(
  siteId: string,
  now: Date,
  viewerId: string | null,
  otherIds: Set<string>,
  producers: Set<string>,
): Promise<VzevLiveView["today"]> {
  const { day } = localDayHour(now);
  // The zone as a literal — a constant of ours — as in liveView.ts.
  const zone = sql.raw(`'${SITE_TZ}'`);
  const fromBound = sql`(${day}::date at time zone ${zone})`;
  const toBoundExclusive = sql`((${day}::date + interval '1 day') at time zone ${zone})`;
  const viewerProduces = viewerId != null && producers.has(viewerId);
  const [made, settlement, house, plantOwnUse, vzevRates, chargeSources] = await Promise.all([
    db
      .select({
        productionKwh: sql<string>`coalesce(sum(${intervalMetrics.valueKwh}) filter (where ${intervalMetrics.metricKind} = 'production'), 0)`,
        batteryChargeKwh: sql<string>`coalesce(sum(${intervalMetrics.valueKwh}) filter (where ${intervalMetrics.metricKind} = 'battery_charge'), 0)`,
      })
      .from(intervalMetrics)
      .where(
        and(
          eq(intervalMetrics.siteId, siteId),
          sql`${intervalMetrics.ts} >= ${fromBound}`,
          sql`${intervalMetrics.ts} < ${toBoundExclusive}`,
          inArray(intervalMetrics.metricKind, ["production", "battery_charge"]),
        ),
      ),
    // The same settlement the revenue is priced from: the grid provider's
    // split of a member's consumption where that is in, else what their
    // import sensor metered, shared by the vZEV's rule.
    loadVzevSettlement(siteId, fromBound, toBoundExclusive),
    // The viewer's whole house today, from their house consumption counter
    // — own production and battery included. Counted rows too, so a house
    // with no counter reads as unknown rather than as nothing consumed.
    viewerId
      ? db
          .select({
            kwh: sql<string>`coalesce(sum(${intervalMetrics.valueKwh}), 0)`,
            rows: sql<number>`count(*)::int`,
          })
          .from(intervalMetrics)
          .where(
            and(
              eq(intervalMetrics.siteId, siteId),
              eq(intervalMetrics.partyId, viewerId),
              eq(intervalMetrics.metricKind, "consumption_own"),
              sql`${intervalMetrics.ts} >= ${fromBound}`,
              sql`${intervalMetrics.ts} < ${toBoundExclusive}`,
            ),
          )
      : Promise.resolve([]),
    viewerProduces ? plantOwnUseKwh(siteId, day) : Promise.resolve(null),
    // Whether the vZEV exists yet: it does once its rate is in force.
    db
      .select({ id: tariffPeriods.id })
      .from(tariffPeriods)
      .where(
        and(
          eq(tariffPeriods.siteId, siteId),
          eq(tariffPeriods.kind, "neighbor_sell"),
          lte(tariffPeriods.startTs, now),
          gt(tariffPeriods.endTs, now),
        ),
      ),
    loadChargeSources(siteId, fromBound, toBoundExclusive),
  ]);
  // Before then nothing is shared: everybody's draw came off the grid, and
  // every kWh fed in went on to it — as the revenue and the bills count it.
  const vzevExists = vzevRates.length > 0;

  // What the plants made is their AC production plus what went into their
  // batteries, which production alone never counted — the same "made" the
  // day's curve shows.
  // Only the battery charge the panels supplied: a night trickle from the
  // grid is no part of what the plants made (see splitBatteryCharge).
  const gridChargeKwh = [...chargeSources.values()].reduce((sum, c) => sum + c.gridKwh, 0);
  const producedKwh = Math.max(
    toNumber(made[0]?.productionKwh ?? "0") + toNumber(made[0]?.batteryChargeKwh ?? "0") - gridChargeKwh,
    toNumber(made[0]?.productionKwh ?? "0"),
  );

  const members = new Set([...otherIds, ...(viewerId ? [viewerId] : [])]);
  const covered = new Map<string, { local: number; grid: number }>();
  let feedInKwh = 0;
  let surplusKwh = 0;
  for (const interval of settlement) {
    feedInKwh += interval.exportKwh;
    surplusKwh += vzevExists ? interval.gridKwh : interval.exportKwh;
    for (const share of interval.shares) {
      // A producer whose meter both fed in and drew within one quarter-hour
      // keeps the share of that feed-in the vZEV's rule gives them: the
      // grid provider most likely counts it as vZEV consumption too.
      if (!members.has(share.partyId)) continue;
      const sum = covered.get(share.partyId) ?? { local: 0, grid: 0 };
      sum.local += vzevExists ? share.local : 0;
      sum.grid += vzevExists ? share.grid : share.local + share.grid;
      covered.set(share.partyId, sum);
    }
  }

  const own = viewerId ? covered.get(viewerId) : undefined;
  const ownLoadKwh = house[0] && house[0].rows > 0 ? toNumber(house[0].kwh) : null;
  // A producer's own use of their plant: the revenue engine's figure (see
  // plantOwnUseKwh). Failing that, what their house counter consumed that
  // their meter did not draw — a separate sensor, which can differ from
  // production less export by a few hundred Wh a day.
  const ownSolarKwh = !viewerProduces
    ? null
    : (plantOwnUse ??
      (ownLoadKwh != null ? Math.max(ownLoadKwh - (own ? own.local + own.grid : 0), 0) : null));
  const others = [...otherIds].map((id) => covered.get(id)).filter((c): c is { local: number; grid: number } => c != null);
  const othersLocalKwh = others.length > 0 ? others.reduce((sum, c) => sum + c.local, 0) : null;
  const othersGridKwh = others.length > 0 ? others.reduce((sum, c) => sum + c.grid, 0) : null;

  return {
    producedKwh,
    feedInKwh,
    // A battery discharging to the grid can push the feed-in past what was
    // made; that is not negative own use.
    keptKwh: Math.max(producedKwh - feedInKwh, 0),
    ownKwh: own ? own.local + own.grid : null,
    ownLoadKwh,
    ownSolarKwh,
    othersKwh: othersLocalKwh != null && othersGridKwh != null ? othersLocalKwh + othersGridKwh : null,
    ownLocalKwh: own?.local ?? null,
    ownGridKwh: own?.grid ?? null,
    othersLocalKwh,
    othersGridKwh,
    surplusKwh,
  };
}
