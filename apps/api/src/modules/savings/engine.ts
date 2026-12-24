import type { CostItemsSummary, CumulativeSavingsPoint, DailySavings, SavingsSummary } from "@energy-manager/shared";

/**
 * Pure calculation engine — no I/O, no DB access. Callers (routes/services)
 * are responsible for fetching interval readings, resolving the applicable
 * rate for each interval (dynamic-tariff lookup with flat-period fallback —
 * see `findRateForInstant` in @energy-manager/shared) and cost totals, and
 * converting Postgres numeric strings to JS numbers first.
 */

export interface DailyEnergyAggregate {
  date: string; // YYYY-MM-DD
  producedKwh: number;
  batteryChargeKwh: number;
  batteryDischargeKwh: number;
  exportedKwh: number;
  importedKwh: number;
}

/**
 * Energy-balance-correct direct-use formula, usable now that we store
 * `batteryChargeKwh` per interval: produced = directUse + batteryCharge + exported.
 *
 * Deliberately *not* clamped at zero. Production, charging and export come
 * from different meters, so energy produced near an interval boundary can be
 * exported in the neighbouring bucket — at sub-daily resolution that makes
 * individual intervals come out slightly negative. Clamping would discard
 * that negative noise while keeping the positive noise, biasing the total
 * upward: on real hourly data for one month it inflated direct use by 130 of
 * 311 kWh. The skew cancels once intervals are summed, so the caller's
 * aggregate is the meaningful figure and a single interval is not.
 */
/**
 * Export the panels cannot account for, so it came out of the battery.
 *
 * Net metering only reports total export, not its source, so a discharged
 * kWh can't be traced through the meter directly. Energy balance bounds it:
 * PV alone can never have exported more than it produced, so anything
 * exported beyond that had to come out of the battery — capped by the
 * discharge itself. Consumption takes priority (a self-consumption battery
 * discharges to cover load), so the battery is credited with export only for
 * that unexplained remainder.
 *
 * Deliberately *not* "export > 0 while discharging": that reads as a
 * discharge-to-grid signal only at interval resolution. Aggregated to a day,
 * a summer site exports at noon and discharges at night, so it would flag
 * every day and price the whole battery at the feed-in rate.
 *
 * Shared by the battery's revenue split and by direct use, so the two can
 * never disagree about where an exported kWh came from.
 */
export function dischargeExportedKwh(input: {
  producedKwh: number;
  exportedKwh: number;
  batteryDischargeKwh: number;
}): number {
  // `producedKwh` is already the panels' share of AC output, so energy that
  // went into the battery was excluded upstream by the split. Subtracting it
  // again here understated what PV could have exported.
  const pvAvailableToExportKwh = Math.max(input.producedKwh, 0);
  const unexplainedExportKwh = Math.max(input.exportedKwh - pvAvailableToExportKwh, 0);
  return Math.min(unexplainedExportKwh, Math.max(input.batteryDischargeKwh, 0));
}

/**
 * PV that the household used as it was produced: the panels' output less the
 * part of it that left the house.
 *
 * Only the *panels'* part. What left the house also carries whatever the
 * battery pushed out to the grid, and that was never PV reaching the load,
 * so it must not be taken off the panels' figure. Without the discharge term
 * a battery discharging to the grid at dawn read as negative direct use for
 * the hour — and, through `selfConsumptionValueChf`, as negative savings.
 * The battery's share is the same `dischargeExportedKwh` the revenue split
 * credits to it, so a kWh is either the panels' export or the battery's,
 * never both or neither.
 *
 * No charging term: `producedKwh` is the panels' share of inverter AC
 * output, and energy that went into the battery never reached the inverter, so
 * it was already excluded upstream (see homeAssistant/split.ts). Subtracting
 * charging here as well would remove it twice.
 *
 * It previously did subtract charging, because `producedKwh` then held raw
 * inverter AC yield — a figure that both included battery discharge and
 * excluded charging. That made direct use collapse to the discharge figure
 * overnight, reporting solar self-consumption at 3am.
 */
export function computeDirectUseKwh(
  day: Pick<DailyEnergyAggregate, "producedKwh" | "exportedKwh"> & Partial<Pick<DailyEnergyAggregate, "batteryDischargeKwh">>,
): number {
  const fromBattery = dischargeExportedKwh({
    producedKwh: day.producedKwh,
    exportedKwh: day.exportedKwh,
    batteryDischargeKwh: day.batteryDischargeKwh ?? 0,
  });
  return day.producedKwh - (day.exportedKwh - fromBattery);
}

export interface SavingsInputs {
  date: string;
  /** Fraction (0-1) of battery charge lost to conversion; site-level setting. */
  batteryConversionLoss?: number;
  producedKwh: number;
  directUseKwh: number;
  batteryChargeKwh: number;
  batteryDischargeKwh: number;
  exportedKwh: number;
  /**
   * Total energy leaving the household (the inverter's own export figure).
   * `exportedKwh` is what's left of it once neighbours take their share. It
   * is what direct use is measured against (see `energyLeftHouseKwh`), and is
   * never priced itself: its two parts are, as grid export and as neighbour
   * sales, and pricing the whole as well would count them twice.
   */
  exportLocalKwh: number;
  /** Energy consumed by neighbours (summed across parties) — this is what's sold at the neighbour rate. */
  neighborConsumptionKwh: number;
  /**
   * What the producers drew back from the vZEV's feed-in (see
   * DailySavings.ownVzevKwh). Neither export nor a sale. Optional: a caller
   * without a settlement has none.
   */
  ownVzevKwh?: number;
  /** What the battery drew from the grid this interval (see splitBatteryCharge). */
  batteryGridChargeKwh?: number;
  /**
   * Grid import. Optional because nothing priced depends on it: it rides
   * along unchanged (see `DailySavings.importedKwh`), and a caller with no
   * import reading is describing a house that drew nothing, not a gap.
   */
  importedKwh?: number;
  purchaseRateChfPerKwh: number | null;
  sellRateChfPerKwh: number | null;
  neighborSellRateChfPerKwh: number | null;
}

/** Fraction of battery charge lost to conversion when no site value is given. */
export const DEFAULT_BATTERY_CONVERSION_LOSS = 0.1;

/**
 * Charge measured DC, expressed as the AC export it displaced.
 *
 * Charging is metered on the DC side but everything priced is AC, so the
 * export forgone is the charge less what conversion would have taken anyway.
 * Exported because the day view shows this quantity next to the rate applied
 * to it, and recomputing it there would let the two drift apart.
 */
export function chargeAcEquivalentKwh(
  batteryChargeKwh: number,
  conversionLoss: number = DEFAULT_BATTERY_CONVERSION_LOSS,
): number {
  return batteryChargeKwh * (1 - conversionLoss);
}

export interface BatteryRevenueInputs {
  producedKwh: number;
  /** Fraction (0-1). Falls back to DEFAULT_BATTERY_CONVERSION_LOSS. */
  batteryConversionLoss?: number;
  batteryChargeKwh: number;
  /**
   * What the battery drew from the grid (see splitBatteryCharge) — bought at
   * the purchase rate, where `batteryChargeKwh` (the panels' part) only cost
   * the export it displaced. Optional: none is assumed without it.
   */
  batteryGridChargeKwh?: number;
  batteryDischargeKwh: number;
  exportedKwh: number;
  purchaseRateChfPerKwh: number | null;
  /** Feed-in rate — expected to already include any surcharges (see `makeRateResolver` in savings/service.ts). */
  sellRateChfPerKwh: number | null;
}

export interface BatteryRevenue {
  dischargeConsumedKwh: number;
  dischargeExportedKwh: number;
  chargingCostChf: number;
  /** What charging from the grid cost, at the purchase rate: money actually spent. */
  gridChargeCostChf: number;
  dischargeConsumedValueChf: number;
  dischargeExportedValueChf: number;
  batteryRevenueChf: number;
}

/**
 * The battery's own economics, priced from what actually happened rather
 * than a counterfactual: charging costs whatever that energy could have
 * earned as an export instead of being stored (priced at the feed-in rate);
 * discharging earns the purchase rate for the portion that covered load
 * (avoided import) or the feed-in rate for the portion pushed back out to
 * the grid (a deliberate discharge-to-grid / arbitrage interval). Which
 * portion is which is `dischargeExportedKwh`'s call.
 */
export function computeBatteryRevenue(inputs: BatteryRevenueInputs): BatteryRevenue {
  const { producedKwh, batteryChargeKwh, batteryDischargeKwh, exportedKwh, purchaseRateChfPerKwh, sellRateChfPerKwh } =
    inputs;
  const conversionLoss = inputs.batteryConversionLoss ?? DEFAULT_BATTERY_CONVERSION_LOSS;

  const exported = dischargeExportedKwh({ producedKwh, exportedKwh, batteryDischargeKwh });
  const dischargeConsumedKwh = batteryDischargeKwh - exported;

  const chargeAcKwh = chargeAcEquivalentKwh(batteryChargeKwh, conversionLoss);
  const chargingCostChf = sellRateChfPerKwh != null ? chargeAcKwh * sellRateChfPerKwh : 0;
  const dischargeConsumedValueChf =
    purchaseRateChfPerKwh != null ? dischargeConsumedKwh * purchaseRateChfPerKwh : 0;
  const dischargeExportedValueChf = sellRateChfPerKwh != null ? exported * sellRateChfPerKwh : 0;
  // Grid charge is bought, so it costs the purchase rate in full — metered on
  // the battery's DC side, which the meter's AC draw is a little above; the
  // difference is the conversion loss and is small.
  const gridChargeCostChf =
    purchaseRateChfPerKwh != null ? Math.max(inputs.batteryGridChargeKwh ?? 0, 0) * purchaseRateChfPerKwh : 0;

  return {
    dischargeConsumedKwh,
    dischargeExportedKwh: exported,
    chargingCostChf,
    gridChargeCostChf,
    dischargeConsumedValueChf,
    dischargeExportedValueChf,
    batteryRevenueChf: dischargeConsumedValueChf + dischargeExportedValueChf - chargingCostChf - gridChargeCostChf,
  };
}

/**
 * The actual savings formulas, factored out so tests can feed in a
 * `directUseKwh` computed either way (see the two functions above) without
 * duplicating this logic. Operates on one "unit of aggregation" worth of
 * kWh + already-resolved rates — a whole day under flat pricing, or a single
 * 15-minute interval under dynamic pricing; the arithmetic doesn't care which.
 */
export function computeSavingsFromInputs(inputs: SavingsInputs): DailySavings {
  const { purchaseRateChfPerKwh: purchaseRate, sellRateChfPerKwh: sellRate, neighborSellRateChfPerKwh: neighborSellRate } = inputs;
  const { directUseKwh, batteryChargeKwh, batteryDischargeKwh, exportedKwh, neighborConsumptionKwh } = inputs;

  const revenue = computeBatteryRevenue({
    producedKwh: inputs.producedKwh,
    batteryConversionLoss: inputs.batteryConversionLoss,
    batteryChargeKwh,
    batteryGridChargeKwh: inputs.batteryGridChargeKwh,
    batteryDischargeKwh,
    exportedKwh,
    purchaseRateChfPerKwh: purchaseRate,
    sellRateChfPerKwh: sellRate,
  });

  // Only the discharge that actually covered load is self-consumption. Pricing
  // the whole discharge at the purchase rate counted the slice that went to
  // the grid twice — once here, and again inside `exportRevenueChf`, which
  // prices the meter's total export. Harmless while the battery never
  // exported; wrong the moment it is discharged on purpose.
  const selfConsumptionValueChf =
    purchaseRate != null ? (revenue.dischargeConsumedKwh + directUseKwh) * purchaseRate : 0;
  const exportRevenueChf = sellRate != null ? exportedKwh * sellRate : 0;
  // Priced off what neighbours actually consumed, not off the export: the
  // latter is everything leaving the household, of which the grid share is
  // already priced as export revenue.
  const neighborSellRevenueChf = neighborSellRate != null ? neighborConsumptionKwh * neighborSellRate : 0;
  // The same shape as the battery's charging cost: energy that left the house
  // priced at what the grid would have paid for it. Selling locally is worth
  // the difference, not the whole sale.
  const neighborExportForgoneChf = sellRate != null ? neighborConsumptionKwh * sellRate : 0;
  // The producers' own vZEV consumption: their bill charges the vZEV rate for
  // it, so the plant earns what that spares against the purchase price. With
  // no vZEV rate the bill charges the purchase price itself, and nothing is
  // earned. Plant and bill together: the purchase price, as for direct use.
  const ownVzevKwh = inputs.ownVzevKwh ?? 0;
  const ownVzevRevenueChf =
    purchaseRate != null && neighborSellRate != null ? ownVzevKwh * (purchaseRate - neighborSellRate) : 0;
  // Every kWh the site produced ends up in exactly one of these: used at home
  // (directly or through the battery), sold to a participant, or exported.
  // Less what charging the battery from the grid cost: money actually spent,
  // and gone again from the counterfactual below, which has no battery to
  // charge — so the battery's net figure carries it, as it should.
  const savingsWithBatteryChf =
    selfConsumptionValueChf + exportRevenueChf + neighborSellRevenueChf + ownVzevRevenueChf - revenue.gridChargeCostChf;

  /*
   * Counterfactual: the same site without a battery.
   *
   * Direct consumption and participant sales are untouched by it, and the
   * export that production made on its own still happens. What changes is the
   * energy that went into the battery: with nowhere to store it, it would
   * have been inverted and exported, which is exactly the opportunity cost
   * `chargingCostChf` already prices (the DC charge less the conversion loss,
   * at the feed-in rate of the moment).
   *
   * Written as the with-battery figure less the battery's own net, which is
   * the same sum rearranged — and makes the identity explicit: the difference
   * between the two totals IS what the battery earned, so the dashboard's
   * "battery revenue" and this page's "battery only" can no longer disagree.
   *
   * The previous version assumed the *discharge* would have been exported.
   * That is the energy after round-trip losses, so it understated what the
   * grid would have paid; and it added that discharge to the meter's total
   * export, double-counting any discharge that had itself been exported.
   */
  const savingsWithoutBatteryChf = savingsWithBatteryChf - revenue.batteryRevenueChf;

  const batteryOnlySavingsChf = revenue.batteryRevenueChf;

  // Revenue breakdown for the "Umsatz" chart: exportRevenueChf already prices
  // *all* grid export (production- and battery-sourced combined) at the
  // feed-in rate, so the production-only slice is whatever's left once the
  // battery's share (already counted inside batteryRevenueChf) is removed —
  // dischargeExportedKwh <= exportedKwh always, so this can't go negative.
  const directExportRevenueChf = exportRevenueChf - revenue.dischargeExportedValueChf;
  // PV consumed the moment it was produced: worth the import it avoided.
  // Disjoint from batteryRevenueChf's consumed leg, which covers the kWh that
  // went through the battery first — together they make up
  // selfConsumptionValueChf, which keeps pricing both as one figure.
  const directConsumptionRevenueChf = purchaseRate != null ? directUseKwh * purchaseRate : 0;
  // Counterfactual export revenue if the battery weren't there at all. The PV
  // that went into it would have gone to the grid instead (+ charged), and the
  // export that actually came *out* of it never happens (- dischargeExported).
  // Direct consumption is untouched: PV used as it was produced never involved
  // the battery, so removing the battery doesn't change it.
  // The charge as AC, not as metered DC: what the grid would have been offered
  // is what the inverter could have delivered. Matches `chargingCostChf`, so
  // this and `savingsWithoutBatteryChf` describe one counterfactual, not two.
  const noBatteryExportedKwh = Math.max(
    exportedKwh -
      revenue.dischargeExportedKwh +
      chargeAcEquivalentKwh(batteryChargeKwh, inputs.batteryConversionLoss ?? DEFAULT_BATTERY_CONVERSION_LOSS),
    0,
  );
  const noBatteryDirectExportRevenueChf = sellRate != null ? noBatteryExportedKwh * sellRate : 0;

  return {
    ...inputs,
    importedKwh: inputs.importedKwh ?? 0,
    ownVzevKwh,
    ownVzevRevenueChf,
    selfConsumptionValueChf,
    exportRevenueChf,
    savingsWithBatteryChf,
    savingsWithoutBatteryChf,
    batteryOnlySavingsChf,
    batteryChargingCostChf: revenue.chargingCostChf,
    batteryGridChargeKwh: Math.max(inputs.batteryGridChargeKwh ?? 0, 0),
    batteryGridChargeCostChf: revenue.gridChargeCostChf,
    batteryDischargeConsumedKwh: revenue.dischargeConsumedKwh,
    batteryDischargeExportedKwh: revenue.dischargeExportedKwh,
    batteryDischargeConsumedValueChf: revenue.dischargeConsumedValueChf,
    batteryDischargeExportedValueChf: revenue.dischargeExportedValueChf,
    batteryRevenueChf: revenue.batteryRevenueChf,
    directExportRevenueChf,
    directConsumptionRevenueChf,
    neighborSellRevenueChf,
    neighborExportForgoneChf,
    neighborNetChf: neighborSellRevenueChf - neighborExportForgoneChf,
    exportedPricedKwh: sellRate != null ? exportedKwh : 0,
    neighborPricedKwh: neighborSellRate != null ? neighborConsumptionKwh : 0,
    // Per day, not per interval: filled in by addOwnerFixedAdvantage once the
    // intervals are rolled up.
    ownerFixedAloneChf: 0,
    ownerFixedRcpChf: 0,
    rcpFixedAdvantageChf: 0,
    noBatteryDirectExportRevenueChf,
  };
}

const SUMMABLE_FIELDS = [
  "producedKwh",
  "directUseKwh",
  "batteryChargeKwh",
  "batteryDischargeKwh",
  "exportedKwh",
  "exportLocalKwh",
  "neighborConsumptionKwh",
  "importedKwh",
  "selfConsumptionValueChf",
  "exportRevenueChf",
  "savingsWithBatteryChf",
  "savingsWithoutBatteryChf",
  "batteryOnlySavingsChf",
  "batteryChargingCostChf",
  "batteryDischargeConsumedKwh",
  "batteryDischargeExportedKwh",
  "batteryDischargeConsumedValueChf",
  "batteryDischargeExportedValueChf",
  "batteryRevenueChf",
  "directExportRevenueChf",
  "directConsumptionRevenueChf",
  "neighborSellRevenueChf",
  "neighborExportForgoneChf",
  "neighborNetChf",
  "exportedPricedKwh",
  "neighborPricedKwh",
  "ownerFixedAloneChf",
  "ownerFixedRcpChf",
  "rcpFixedAdvantageChf",
  "noBatteryDirectExportRevenueChf",
  "ownVzevKwh",
  "ownVzevRevenueChf",
  "batteryGridChargeKwh",
  "batteryGridChargeCostChf",
] as const satisfies readonly (keyof DailySavings)[];

/**
 * Groups rows sharing the same `periodKey(row.date)` and sums their summable
 * fields, replacing `date` with the period key. `purchaseRateChfPerKwh`/
 * `sellRateChfPerKwh`/`neighborSellRateChfPerKwh` are nulled once a period
 * mixes more than one row — there's no single rate that describes a period
 * built from several differently-priced rows.
 */
function aggregateByPeriod(rows: DailySavings[], periodKey: (date: string) => string): DailySavings[] {
  const byPeriod = new Map<string, DailySavings>();

  for (const row of rows) {
    const key = periodKey(row.date);
    const existing = byPeriod.get(key);
    if (!existing) {
      byPeriod.set(key, { ...row, date: key });
      continue;
    }
    for (const field of SUMMABLE_FIELDS) existing[field] += row[field];
    existing.purchaseRateChfPerKwh = null;
    existing.sellRateChfPerKwh = null;
    existing.neighborSellRateChfPerKwh = null;
  }

  return [...byPeriod.values()].map(clampDirectUse).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Direct use is the panels' output less the panels' share of what left the
 * house, which goes negative over a whole period only when the meters
 * disagree: more left than the panels and the battery together could have
 * supplied. The honest reading of that is "no PV reached the load directly",
 * not a negative quantity of energy — so the floor belongs here, on a summed
 * period, rather than on a single interval where it would instead be
 * discarding meter-timing noise (see `computeDirectUseKwh`).
 */
function clampDirectUse(row: DailySavings): DailySavings {
  if (row.directUseKwh >= 0) return row;
  return { ...row, directUseKwh: 0, directConsumptionRevenueChf: 0 };
}

/**
 * Rolls interval-level priced rows (already tagged with their Europe/Zurich
 * calendar `date`) up into the daily-shaped rows `summarizeSavings` and
 * `buildCumulativeSeries` expect, so those two need no changes at all.
 */
export function aggregateIntervalsToDaily(rows: DailySavings[]): DailySavings[] {
  // Interval rows carry "YYYY-MM-DDTHH" so they can also be rolled up hourly;
  // slicing to the date is what makes this a *daily* rollup. Rows that already
  // carry a plain date slice to themselves, so this is a no-op for them.
  return aggregateByPeriod(rows, (date) => date.slice(0, 10));
}

/** Same interval rows, grouped by their "YYYY-MM-DDTHH" hour instead. */
export function aggregateIntervalsToHourly(rows: DailySavings[]): DailySavings[] {
  return aggregateByPeriod(rows, (date) => date.slice(0, 13));
}

/**
 * Interval rows keyed by their quarter-hour ("YYYY-MM-DDTHH:MM", see
 * getDailySavings) summed per key: one row per quarter-hour, or per hour's
 * :00 where the readings came hourly.
 */
export function aggregateIntervalsToQuarterHourly(rows: DailySavings[]): DailySavings[] {
  return aggregateByPeriod(rows, (date) => date.slice(0, 16));
}

/**
 * Rolls already-daily rows up to monthly — for data that's only ever
 * available at monthly granularity (e.g. an inverter's monthly report),
 * where treating each day as its own "period" would badly distort
 * avg-per-period and payback math (see `summarizeMonthlySavings`).
 */
export function aggregateDailyToMonthly(dailyRows: DailySavings[]): DailySavings[] {
  return aggregateByPeriod(dailyRows, (date) => date.slice(0, 7)); // "YYYY-MM-DD" -> "YYYY-MM"
}

/**
 * Rolls daily rows up to calendar quarters, keyed "YYYY-Qn" — which also sorts
 * correctly as a string, both within a year and across one.
 */
export function aggregateDailyToQuarterly(dailyRows: DailySavings[]): DailySavings[] {
  return aggregateByPeriod(dailyRows, (date) => {
    const month = Number(date.slice(5, 7));
    return `${date.slice(0, 4)}-Q${Math.floor((month - 1) / 3) + 1}`;
  });
}

/**
 * Rolls daily rows up to calendar years. Works off daily rows rather than
 * monthly ones so a year is never a sum of sums — the direct-use floor is
 * applied per day (see `clampDirectUse`), and re-aggregating already-floored
 * monthly rows would give the same answer only by coincidence.
 */
export function aggregateDailyToYearly(dailyRows: DailySavings[]): DailySavings[] {
  return aggregateByPeriod(dailyRows, (date) => date.slice(0, 4)); // "YYYY-MM-DD" -> "YYYY"
}

/**
 * Collapses the whole range into a single row. The period key is a constant
 * rather than a date, since "overall" is one period however long the range is.
 */
export function aggregateDailyToOverall(dailyRows: DailySavings[]): DailySavings[] {
  return aggregateByPeriod(dailyRows, () => OVERALL_PERIOD_KEY);
}

export const OVERALL_PERIOD_KEY = "overall";

export function buildCumulativeSeries(dailyRows: DailySavings[]): CumulativeSavingsPoint[] {
  const sorted = [...dailyRows].sort((a, b) => a.date.localeCompare(b.date));
  let cumulativeWithBattery = 0;
  let cumulativeWithoutBattery = 0;
  let cumulativeBatteryOnly = 0;

  return sorted.map((row) => {
    cumulativeWithBattery += row.savingsWithBatteryChf;
    cumulativeWithoutBattery += row.savingsWithoutBatteryChf;
    cumulativeBatteryOnly += row.batteryOnlySavingsChf;
    return {
      date: row.date,
      cumulativeWithBatteryChf: cumulativeWithBattery,
      cumulativeWithoutBatteryChf: cumulativeWithoutBattery,
      cumulativeBatteryOnlyChf: cumulativeBatteryOnly,
    };
  });
}

function findBreakevenDate(
  series: CumulativeSavingsPoint[],
  key: "cumulativeWithBatteryChf" | "cumulativeWithoutBatteryChf" | "cumulativeBatteryOnlyChf",
  costChf: number,
): string | null {
  if (costChf <= 0) return null;
  const hit = series.find((p) => p[key] >= costChf);
  return hit ? hit.date : null;
}

/**
 * `periodsPerYear` is what turns "average per row" into an annualized
 * payback figure — 365 when each row is a day, 12 when each row is a month
 * (see `summarizeMonthlySavings`). Getting this wrong is exactly the bug a
 * monthly-aggregate import would otherwise cause: treating each of 11
 * monthly rows as if it were one day inflates "days with data" and
 * understates payback by roughly 30x.
 */
function summarizePeriodSavings(
  rows: DailySavings[],
  costs: CostItemsSummary,
  from: string,
  to: string,
  periodsPerYear: number,
): { summary: SavingsSummary; cumulative: CumulativeSavingsPoint[] } {
  const totals = rows.reduce(
    (acc, r) => {
      acc.withBatteryChf += r.savingsWithBatteryChf;
      acc.withoutBatteryChf += r.savingsWithoutBatteryChf;
      acc.batteryOnlyChf += r.batteryOnlySavingsChf;
      acc.batteryRevenueChf += r.batteryRevenueChf;
      return acc;
    },
    { withBatteryChf: 0, withoutBatteryChf: 0, batteryOnlyChf: 0, batteryRevenueChf: 0 },
  );

  // What the energy leaving the house fetched, per kWh. Under a dynamic
  // feed-in rate and a separate neighbour rate this swings a lot, and a
  // weighted average over what was actually sold is the honest summary of it.
  // Grid export excludes what neighbours took (`exportedKwh` is the remainder),
  // so the two parts never count the same kWh.
  const sold = rows.reduce(
    (acc, r) => {
      acc.gridKwh += r.exportedPricedKwh;
      acc.gridChf += r.exportRevenueChf;
      acc.neighbourKwh += r.neighborPricedKwh;
      acc.neighbourChf += r.neighborSellRevenueChf;
      acc.unpricedKwh += r.exportedKwh - r.exportedPricedKwh + (r.neighborConsumptionKwh - r.neighborPricedKwh);
      return acc;
    },
    { gridKwh: 0, gridChf: 0, neighbourKwh: 0, neighbourChf: 0, unpricedKwh: 0 },
  );
  const soldKwh = sold.gridKwh + sold.neighbourKwh;
  const soldPricePerKwhChf = soldKwh > 0 ? (sold.gridChf + sold.neighbourChf) / soldKwh : null;

  // The same range in energy. Production counts what charged the battery as
  // well: `producedKwh` on a row is the AC side alone, and the charge never
  // passed through it.
  const energy = rows.reduce(
    (acc, r) => {
      acc.producedKwh += r.producedKwh + r.batteryChargeKwh;
      acc.batteryChargeKwh += r.batteryChargeKwh;
      acc.exportedGridKwh += r.exportedKwh;
      acc.exportedNeighbourKwh += r.neighborConsumptionKwh;
      acc.usedKwh += r.directUseKwh + r.batteryDischargeConsumedKwh + r.ownVzevKwh;
      return acc;
    },
    { producedKwh: 0, batteryChargeKwh: 0, exportedGridKwh: 0, exportedNeighbourKwh: 0, usedKwh: 0 },
  );
  // Every kWh that earned the gain: sold, or used in place of a purchase.
  const earningKwh = energy.usedKwh + energy.exportedGridKwh + energy.exportedNeighbourKwh;
  const gainPerKwhChf = earningKwh > 0 ? totals.withBatteryChf / earningKwh : null;

  const daysWithData = rows.length; // "periods with data" — days or months, depending on periodsPerYear
  const avgDaily = {
    withBatteryChf: daysWithData > 0 ? totals.withBatteryChf / daysWithData : 0,
    withoutBatteryChf: daysWithData > 0 ? totals.withoutBatteryChf / daysWithData : 0,
    batteryOnlyChf: daysWithData > 0 ? totals.batteryOnlyChf / daysWithData : 0,
    batteryRevenueChf: daysWithData > 0 ? totals.batteryRevenueChf / daysWithData : 0,
  };

  // Mirrors the old Summary sheet: "with battery" payback uses total cost,
  // "no battery" uses the solar-only cost, "battery only" uses battery-only cost.
  const payback = {
    withBatteryYears:
      avgDaily.withBatteryChf > 0 ? costs.total / (avgDaily.withBatteryChf * periodsPerYear) : null,
    withoutBatteryYears:
      avgDaily.withoutBatteryChf > 0
        ? costs.solar / (avgDaily.withoutBatteryChf * periodsPerYear)
        : null,
    batteryOnlyYears:
      avgDaily.batteryOnlyChf > 0
        ? costs.battery / (avgDaily.batteryOnlyChf * periodsPerYear)
        : null,
  };

  const cumulative = buildCumulativeSeries(rows);
  const breakeven = {
    withBatteryDate: findBreakevenDate(cumulative, "cumulativeWithBatteryChf", costs.total),
    withoutBatteryDate: findBreakevenDate(cumulative, "cumulativeWithoutBatteryChf", costs.solar),
    batteryOnlyDate: findBreakevenDate(cumulative, "cumulativeBatteryOnlyChf", costs.battery),
  };

  return {
    summary: {
      from,
      to,
      totals,
      sold,
      soldPricePerKwhChf,
      energy,
      gainPerKwhChf,
      daysWithData,
      avgDaily,
      costs,
      payback,
      breakeven,
    },
    cumulative,
  };
}

export function summarizeSavings(
  dailyRows: DailySavings[],
  costs: CostItemsSummary,
  from: string,
  to: string,
): { summary: SavingsSummary; cumulative: CumulativeSavingsPoint[] } {
  return summarizePeriodSavings(dailyRows, costs, from, to, 365);
}

/** Same as `summarizeSavings`, but for `aggregateIntervalsToHourly` rows. */
/** Same again for quarter-hour rows: 96 periods a day, 35 040 a year. */
export function summarizeQuarterHourlySavings(
  rows: DailySavings[],
  costs: CostItemsSummary,
  from: string,
  to: string,
): { summary: SavingsSummary; cumulative: CumulativeSavingsPoint[] } {
  return summarizePeriodSavings(rows, costs, from, to, 35040);
}

export function summarizeHourlySavings(
  hourlyRows: DailySavings[],
  costs: CostItemsSummary,
  from: string,
  to: string,
): { summary: SavingsSummary; cumulative: CumulativeSavingsPoint[] } {
  return summarizePeriodSavings(hourlyRows, costs, from, to, 8760);
}

/** Same as `summarizeSavings`, but for rows produced by `aggregateDailyToMonthly`. */
export function summarizeMonthlySavings(
  monthlyRows: DailySavings[],
  costs: CostItemsSummary,
  from: string,
  to: string,
): { summary: SavingsSummary; cumulative: CumulativeSavingsPoint[] } {
  return summarizePeriodSavings(monthlyRows, costs, from, to, 12);
}

/**
 * Same again for `aggregateDailyToYearly` rows. One period per year, so the
 * average *is* the annual figure and payback is simply cost ÷ that.
 */
export function summarizeYearlySavings(
  yearlyRows: DailySavings[],
  costs: CostItemsSummary,
  from: string,
  to: string,
): { summary: SavingsSummary; cumulative: CumulativeSavingsPoint[] } {
  return summarizePeriodSavings(yearlyRows, costs, from, to, 1);
}

/** Same as `summarizeSavings`, for `aggregateDailyToQuarterly` rows. */
export function summarizeQuarterlySavings(
  quarterlyRows: DailySavings[],
  costs: CostItemsSummary,
  from: string,
  to: string,
): { summary: SavingsSummary; cumulative: CumulativeSavingsPoint[] } {
  return summarizePeriodSavings(quarterlyRows, costs, from, to, 4);
}

/** Inclusive day count between two YYYY-MM-DD dates. */
function inclusiveDays(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00Z`).getTime();
  const b = new Date(`${to}T00:00:00Z`).getTime();
  return Math.max(Math.round((b - a) / 86400000) + 1, 1);
}

/**
 * One period covering the whole range, annualised by how long that range
 * actually is. This is the most faithful payback of the four: the fixed 365
 * and 12 assume every period is complete, whereas here a range of 287 days is
 * scaled by 365/287 and a partial month or year can't quietly distort it.
 */
export function summarizeOverallSavings(
  overallRows: DailySavings[],
  costs: CostItemsSummary,
  from: string,
  to: string,
): { summary: SavingsSummary; cumulative: CumulativeSavingsPoint[] } {
  return summarizePeriodSavings(overallRows, costs, from, to, 365 / inclusiveDays(from, to));
}

/**
 * Adds the owner's gain from sharing the grid connection to daily or hourly
 * rows: standing charges alone, less the owner's part of them inside the RCP.
 *
 * It is a saving like any other the installation brings, so it joins both
 * totals; with and without battery alike, since the battery plays no part in
 * it, which leaves battery-only savings untouched. Applied before rows are
 * rolled up into months or quarters, so every coarser view sums it for free.
 */
export function addOwnerFixedAdvantage(
  rows: DailySavings[],
  costsFor: (day: string, days: number) => { aloneChf: number; rcpChf: number },
): DailySavings[] {
  return rows.map((row) => {
    // "YYYY-MM-DD" for a day, "YYYY-MM-DDTHH" for one of its hours,
    // "YYYY-MM-DDTHH:MM" for one of its quarter-hours.
    const share = row.date.length > 13 ? 1 / 96 : row.date.length > 10 ? 1 / 24 : 1;
    const { aloneChf, rcpChf } = costsFor(row.date.slice(0, 10), share);
    const advantage = aloneChf - rcpChf;
    return {
      ...row,
      ownerFixedAloneChf: aloneChf,
      ownerFixedRcpChf: rcpChf,
      rcpFixedAdvantageChf: advantage,
      savingsWithBatteryChf: row.savingsWithBatteryChf + advantage,
      savingsWithoutBatteryChf: row.savingsWithoutBatteryChf + advantage,
    };
  });
}
