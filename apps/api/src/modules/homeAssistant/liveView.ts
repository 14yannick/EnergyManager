import { and, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { isVzevMember, type HourKwh, type LiveDayCurve, type LiveEnergyView, type PartySensorKind, type PowerSample, type TomorrowForecast } from "@energy-manager/shared";
import { db } from "../../db/client.js";
import { intervalMetrics, parties, sites, tariffPeriods } from "../../db/schema/index.js";
import { activeSensors } from "../partySensors/service.js";
import { fetchHaNumericStates, fetchHaSunPosition, fetchSolarForecast, fetchStatisticMeans } from "./haClient.js";
import { SITE_TZ, forecastForDay, localDayHour, mergeForecastSources } from "./forecastCurve.js";
import { bestByHour, localHourMinute, referenceAt } from "./skyReference.js";

/**
 * The forecast, remembered for a few minutes.
 *
 * Home Assistant revises it every few hours, while the participants' page
 * asks every minute — and each ask would otherwise open a websocket session.
 * Site-independent because the forecast is: it belongs to the Home Assistant
 * instance, and every site this app knows shares that instance.
 */
const FORECAST_TTL_MS = 5 * 60 * 1000;
let forecastCache: { at: number; sources: Array<Record<string, number>> } | null = null;

async function cachedForecastSources(): Promise<Array<Record<string, number>>> {
  const now = Date.now();
  if (forecastCache && now - forecastCache.at < FORECAST_TTL_MS) return forecastCache.sources;
  try {
    const sources = await fetchSolarForecast();
    forecastCache = { at: now, sources };
    return sources;
  } catch {
    // A forecast that cannot be read must not take the live figures down
    // with it. Serve the last one if there is one; otherwise draw no line.
    return forecastCache?.sources ?? [];
  }
}

/**
 * How far back the clear-sky reference looks: three weeks holds a few clear
 * days in all but the dullest spells, and is short enough that the sun has
 * not moved far — a reference from two months ago would grade a November
 * noon against an October one.
 */
const REFERENCE_DAYS = 21;
/** The reference changes with the day, not the minute: worked out hourly. */
const REFERENCE_TTL_MS = 60 * 60 * 1000;
const referenceCache = new Map<string, { at: number; profiles: number[][] }>();

/**
 * Each PV sensor's best hourly mean per local hour over the last three
 * weeks (see skyReference.ts), from Home Assistant's long-term statistics —
 * which a power sensor has as soon as it carries a state class. Cached per
 * set of sensors for an hour. An empty list when Home Assistant cannot be
 * read: the mark then falls back to its fixed thresholds.
 */
async function pvReferenceProfiles(entityIds: string[], now: Date): Promise<number[][]> {
  const key = [...entityIds].sort().join(",");
  const cached = referenceCache.get(key);
  if (cached && now.getTime() - cached.at < REFERENCE_TTL_MS) return cached.profiles;
  try {
    const start = new Date(now.getTime() - REFERENCE_DAYS * 24 * 60 * 60 * 1000);
    const means = await fetchStatisticMeans(entityIds, start, now, "hour");
    const profiles = entityIds.map((id) => bestByHour(means.get(id) ?? []));
    referenceCache.set(key, { at: now.getTime(), profiles });
    return profiles;
  } catch {
    return cached?.profiles ?? [];
  }
}

/**
 * Today's production per completed local hour, from the interval store.
 *
 * `production` is the PV share of the inverter's AC output, and it is only
 * derived once the hour's `pv_dc` has arrived — Home Assistant reports that
 * hourly — so the hour in progress usually has no figure yet. It is sent as
 * `currentHour` so the chart can mark whatever it does have as partial
 * rather than draw a dip.
 */
async function todaysCurve(siteId: string, now: Date): Promise<LiveDayCurve | null> {
  const { day, hour: currentHour } = localDayHour(now);
  // The zone goes in as a literal, not a bound parameter: bound twice — once
  // in SELECT, once in GROUP BY — Postgres cannot see the two expressions are
  // the same and refuses the grouping. A constant of ours, so a literal is safe.
  const zone = sql.raw(`'${SITE_TZ}'`);
  const localHour = sql<number>`extract(hour from ${intervalMetrics.ts} at time zone ${zone})::int`;
  const dayFilter = and(
    // The site's whole day, whichever participant produced it: the three
    // metrics below are a plant's, so summing them over the site is summing
    // its producers.
    eq(intervalMetrics.siteId, siteId),
    sql`(${intervalMetrics.ts} at time zone ${zone})::date = ${day}::date`,
  );
  const [rows, sources] = await Promise.all([
    // All three per hour in one pass, so the chart can draw the split —
    // made this hour, and how much of it left — not just the day's totals.
    db
      .select({
        hour: localHour,
        productionKwh: sql<string>`coalesce(sum(${intervalMetrics.valueKwh}) filter (where ${intervalMetrics.metricKind} = 'production'), 0)`,
        batteryChargeKwh: sql<string>`coalesce(sum(${intervalMetrics.valueKwh}) filter (where ${intervalMetrics.metricKind} = 'battery_charge'), 0)`,
        exportLocalKwh: sql<string>`coalesce(sum(${intervalMetrics.valueKwh}) filter (where ${intervalMetrics.metricKind} = 'export'), 0)`,
      })
      .from(intervalMetrics)
      .where(and(dayFilter, inArray(intervalMetrics.metricKind, ["production", "battery_charge", "export"])))
      .groupBy(localHour)
      .orderBy(localHour),
    cachedForecastSources(),
  ]);

  const round = (v: string) => Number(Number(v).toFixed(3));
  // An hour with none of the three yet — night, or one not synced yet —
  // still needs no row at all, same as `production` alone did before.
  const nonZero = rows.filter((r) => round(r.productionKwh) || round(r.batteryChargeKwh) || round(r.exportLocalKwh));
  const actual: HourKwh[] = nonZero.map((r) => ({ hour: r.hour, kwh: round(r.productionKwh) }));
  const batteryCharge: HourKwh[] = nonZero.map((r) => ({ hour: r.hour, kwh: round(r.batteryChargeKwh) }));
  const exportedLocal: HourKwh[] = nonZero.map((r) => ({ hour: r.hour, kwh: round(r.exportLocalKwh) }));
  const forecast = forecastForDay(mergeForecastSources(sources), day);
  if (actual.length === 0 && forecast.length === 0) return null;
  return { day, currentHour, actual, forecast, batteryCharge, exportedLocal, power: [] };
}

/**
 * The 5-minute statistics move every five minutes while the page asks every
 * minute, and each ask opens a websocket session: kept for two minutes per
 * set of sensors.
 */
const POWER_TTL_MS = 2 * 60 * 1000;
const powerCache = new Map<string, { at: number; samples: PowerSample[] }>();

interface PowerSensor {
  partyId: string;
  feedIn: boolean;
  entityId: string;
  kind: PartySensorKind;
  inverted: boolean;
}

/**
 * What the vZEV's members draw at their meters, summed — from each member's
 * import sensor, or, for a producer without one, the import side of their
 * export sensor (the same meter, read the other way; see vzevView). `value`
 * gives a sensor's reading, already turned by its `inverted` flag, or null.
 * Null when no member's sensor said anything.
 */
function membersDraw(
  sensors: PowerSensor[],
  members: ReadonlySet<string>,
  value: (s: PowerSensor) => number | null,
): number | null {
  let total: number | null = null;
  for (const partyId of members) {
    const own = sensors.filter((s) => s.partyId === partyId);
    const imports = own.filter((s) => s.kind === "live_import_power");
    const source = imports.length > 0 ? imports : own.filter((s) => s.kind === "live_export_power");
    const values = source.map(value).filter((v): v is number => v != null);
    if (values.length === 0) continue;
    const draw =
      imports.length > 0
        ? values.reduce((sum, v) => sum + Math.max(v, 0), 0)
        : Math.max(-values.reduce((sum, v) => sum + v, 0), 0);
    total = (total ?? 0) + draw;
  }
  return total;
}

/**
 * Today's power curve since local midnight, from Home Assistant's 5-minute
 * means of the producers' PV and export sensors — each turned the way its
 * `inverted` flag says, summed across producers per bucket, export floored
 * at zero afterwards (a house drawing is no negative export). Best-effort:
 * an empty list when Home Assistant cannot be read, and the chart falls
 * back to the hours.
 */
async function todaysPower(
  sensors: PowerSensor[],
  members: ReadonlySet<string>,
  vzevExists: boolean,
  now: Date,
): Promise<PowerSample[]> {
  // The plant's figures are the producers' sensors; the draw is the members'.
  const isPlant = (s: PowerSensor) =>
    s.feedIn && (s.kind === "live_pv_power" || s.kind === "live_export_power" || s.kind === "live_load_power");
  const isDraw = (s: PowerSensor) =>
    members.has(s.partyId) && (s.kind === "live_import_power" || s.kind === "live_export_power");
  const relevant = sensors.filter((s) => isPlant(s) || isDraw(s));
  if (relevant.length === 0) return [];
  const key = [
    ...relevant.map((s) => `${s.partyId}:${s.kind}:${s.entityId}:${s.inverted ? 1 : 0}`).sort(),
    `members:${[...members].sort().join("|")}`,
    `vzev:${vzevExists}`,
  ].join(",");
  const cached = powerCache.get(key);
  if (cached && now.getTime() - cached.at < POWER_TTL_MS) return cached.samples;
  try {
    const start = localMidnight(now);
    const means = await fetchStatisticMeans([...new Set(relevant.map((s) => s.entityId))], start, now, "5minute");
    // Each bucket's mean per sensor, turned the way its flag says.
    const byBucket = new Map<number, Map<string, number>>();
    for (const s of relevant) {
      for (const b of means.get(s.entityId) ?? []) {
        const t = b.start.getTime();
        const values = byBucket.get(t) ?? new Map<string, number>();
        values.set(s.entityId, b.mean);
        byBucket.set(t, values);
      }
    }
    const read = (values: Map<string, number>) => (s: PowerSensor) => {
      const v = values.get(s.entityId);
      return v == null ? null : s.inverted ? -v : v;
    };
    const plantSum = (values: Map<string, number>, kind: PartySensorKind): number | null => {
      const list = relevant
        .filter((s) => s.feedIn && s.kind === kind)
        .map(read(values))
        .filter((v): v is number => v != null);
      return list.length === 0 ? null : list.reduce((a, b) => a + b, 0);
    };
    const samples = [...byBucket.entries()]
      .sort(([a], [b]) => a - b)
      .map(([t, values]) => {
        const pv = plantSum(values, "live_pv_power");
        const exp = plantSum(values, "live_export_power");
        const load = plantSum(values, "live_load_power");
        const draw = membersDraw(relevant, members, read(values));
        return powerSample(new Date(t).toISOString(), pv, exp, load, draw, vzevExists);
      });
    powerCache.set(key, { at: now.getTime(), samples });
    return samples;
  } catch {
    return cached?.samples ?? [];
  }
}

/**
 * One instant of the curve, from signed sums: the export and the draw
 * floored at zero, and what the feed-in covered of the draw — the smaller
 * of the two, as the vZEV shares it, and nothing before the vZEV exists.
 */
function powerSample(
  ts: string,
  pv: number | null,
  exp: number | null,
  load: number | null,
  draw: number | null,
  vzevExists: boolean,
): PowerSample {
  const exportW = exp == null ? null : Math.max(Math.round(exp), 0);
  const vzevDrawW = draw == null ? null : Math.max(Math.round(draw), 0);
  return {
    ts,
    pvW: pv == null ? null : Math.max(Math.round(pv), 0),
    exportW,
    loadW: load == null ? null : Math.max(Math.round(load), 0),
    vzevDrawW,
    vzevCoveredW: vzevDrawW == null ? null : vzevExists ? Math.min(exportW ?? 0, vzevDrawW) : 0,
  };
}

/** Whether the vZEV exists at an instant: it does once its rate is in force. */
async function vzevExistsAt(siteId: string, now: Date): Promise<boolean> {
  const rows = await db
    .select({ id: tariffPeriods.id })
    .from(tariffPeriods)
    .where(
      and(
        eq(tariffPeriods.siteId, siteId),
        eq(tariffPeriods.kind, "neighbor_sell"),
        lte(tariffPeriods.startTs, now),
        gt(tariffPeriods.endTs, now),
      ),
    );
  return rows.length > 0;
}

/** The instant the site's current local day began. */
function localMidnight(now: Date): Date {
  const { hour, minute } = localHourMinute(now);
  const back = new Date(now.getTime() - (hour * 60 + minute) * 60 * 1000);
  back.setUTCSeconds(0, 0);
  return back;
}

/** The next local calendar day. Noon UTC as the anchor keeps this safe
 * across a DST boundary, which midnight would not be. */
function nextLocalDay(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Tomorrow's forecast, hour by hour — from the same feed as today's, which
 * publishes several days ahead. Empty until the feed actually covers
 * tomorrow, which is usually from the evening before.
 */
async function tomorrowsForecast(today: string): Promise<TomorrowForecast> {
  const day = nextLocalDay(today);
  const sources = await cachedForecastSources();
  const hourly = forecastForDay(mergeForecastSources(sources), day);
  return { day, hourly };
}

/**
 * What the site is doing at this instant, for the participants' view.
 *
 * Read straight from Home Assistant on every call and never written to the
 * database: a current reading is only interesting while it is current, and
 * the interval history that *is* worth keeping already arrives through the
 * statistics sync.
 *
 * Returns null when the site does not exist; a site with nothing configured
 * comes back with `configured: false` and every figure null, which the view
 * shows as "not set up" rather than as a site producing nothing.
 */
export async function getLiveEnergyView(siteId: string): Promise<LiveEnergyView | null> {
  const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
  if (!site) return null;
  // The live readings are the participants' now (see party_sensors): each
  // producer maps their own, and the site's figure is all of theirs
  // together.
  const sensors = await activeSensors(siteId, "live");

  const now = new Date();
  const at = now.toISOString();
  const ids = [...new Set(sensors.filter((s) => s.feedIn).map((s) => s.entityId))];
  // Neither needs a live entity: production comes from the store and the
  // forecast from Home Assistant's own energy setup, so a site with no live
  // sensors mapped can still show its day, or tomorrow's forecast.
  // Best-effort like the forecast: the sun's position needs Home Assistant
  // but no entity of this site's, and a mark that cannot tell night from
  // day is not worth taking the live figures down for.
  const [today, tomorrow, sun] = await Promise.all([
    todaysCurve(siteId, now),
    tomorrowsForecast(localDayHour(now).day),
    fetchHaSunPosition().catch(() => null),
  ]);
  if (ids.length === 0) {
    return {
      today,
      tomorrow,
      at,
      sun,
      pvReferenceW: null,
      exportW: null,
      importW: null,
      pvW: null,
      batteryChargeW: null,
      batteryDischargeW: null,
      batterySocPct: null,
      loadW: null,
      forecastTodayKwh: null,
      forecastRemainingKwh: null,
      forecastTomorrowKwh: null,
      configured: false,
    };
  }

  // The producers' PV sensors, each turned the way its flag says.
  const pvSensors = sensors.filter((s) => s.feedIn && s.kind === "live_pv_power");
  // The vZEV's members — whose draw the curve sums — and whether the vZEV
  // exists yet, which decides whether the feed-in covered any of it.
  const [siteParties, vzevExists] = await Promise.all([
    db.select({ id: parties.id, role: parties.role }).from(parties).where(eq(parties.siteId, siteId)),
    vzevExistsAt(siteId, now),
  ]);
  const members = new Set(siteParties.filter((p) => isVzevMember(p.role)).map((p) => p.id));
  const drawIds = sensors
    .filter((s) => members.has(s.partyId) && (s.kind === "live_import_power" || s.kind === "live_export_power"))
    .map((s) => s.entityId);
  const [states, profiles, power] = await Promise.all([
    fetchHaNumericStates([...new Set([...ids, ...drawIds])]),
    pvSensors.length > 0 ? pvReferenceProfiles(pvSensors.map((s) => s.entityId), now) : Promise.resolve([]),
    today ? todaysPower(sensors, members, vzevExists, now) : Promise.resolve([]),
  ]);
  // Several plants add up, as their output does. Null without a profile —
  // no sensor, or none of its history readable.
  const pvReferenceW =
    profiles.length === 0 || profiles.every((p) => p.every((v) => v === 0))
      ? null
      : profiles.reduce((sum, p) => sum + referenceAt(p, now), 0);
  // This view is the plant's: what the producers' houses make, store, draw
  // and send out. Any member may map their grid import now, and a
  // neighbour's draw is no part of that balance — it would read as the
  // producer's house pulling from the grid while it exports.
  const plantSensors = sensors.filter((s) => s.feedIn);
  /**
   * Every reading of one kind, each turned the way its kind names: a sensor
   * flagged `inverted` counts the other way round (see party_sensors).
   * Empty when nobody maps the kind, or no sensor of it answered.
   */
  const readings = (kind: PartySensorKind): number[] =>
    plantSensors
      .filter((s) => s.kind === kind)
      .map((s) => {
        const value = states.get(s.entityId);
        return value == null ? null : s.inverted ? -value : value;
      })
      .filter((v): v is number => v != null);
  /** Power and energy add up across producers; null when there is nothing to add. */
  const total = (kind: PartySensorKind): number | null => {
    const values = readings(kind);
    return values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0);
  };
  /** A state of charge does not add up: several batteries show their average. */
  const average = (kind: PartySensorKind): number | null => {
    const values = readings(kind);
    return values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length;
  };

  // The card means "leaving the house", whichever way the sensor counts it.
  // One sensor, two figures: the grid meter reads one direction at a time,
  // so the sign says which and the other is zero.
  const gridOut = total("live_export_power");
  // The draw, from the import sensors. Each is floored on its own: a signed
  // one reads below zero while its house exports, and that is no draw — nor
  // something to take off another producer's.
  const drawn = readings("live_import_power");
  const importIn = drawn.length === 0 ? null : drawn.reduce((sum, v) => sum + Math.max(v, 0), 0);
  // Likewise for the battery: positive means charging once the sign is
  // normalised, and whichever way it is flowing, the other figure is zero.
  const charging = total("live_battery_power");

  // The curve closes on this instant's own reading, so the line reaches
  // "now" rather than stopping at the last finished 5-minute bucket.
  if (today && power.length > 0) {
    const drawNow = membersDraw(sensors, members, (s) => {
      const v = states.get(s.entityId);
      return v == null ? null : s.inverted ? -v : v;
    });
    today.power = [
      ...power,
      powerSample(at, total("live_pv_power"), gridOut, total("live_load_power"), drawNow, vzevExists),
    ];
  }

  return {
    today,
    tomorrow,
    at,
    sun,
    pvReferenceW,
    exportW: gridOut == null ? null : Math.max(gridOut, 0),
    // Its own sensor where a producer maps one; else the export sensor's
    // other sign, which is the same meter read the other way.
    importW: importIn ?? (gridOut == null ? null : Math.max(-gridOut, 0)),
    pvW: total("live_pv_power"),
    batteryChargeW: charging == null ? null : Math.max(charging, 0),
    batteryDischargeW: charging == null ? null : Math.max(-charging, 0),
    batterySocPct: average("live_battery_soc"),
    loadW: total("live_load_power"),
    forecastTodayKwh: total("forecast_today"),
    forecastRemainingKwh: total("forecast_remaining"),
    forecastTomorrowKwh: total("forecast_tomorrow"),
    configured: true,
  };
}
