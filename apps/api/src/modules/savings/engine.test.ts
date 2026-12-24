import { describe, expect, it } from "vitest";
import type { DailySavings } from "@energy-manager/shared";
import {
  aggregateDailyToMonthly,
  aggregateDailyToOverall,
  aggregateDailyToQuarterly,
  aggregateDailyToYearly,
  aggregateIntervalsToDaily,
  buildCumulativeSeries,
  chargeAcEquivalentKwh,
  computeBatteryRevenue,
  computeDirectUseKwh,
  dischargeExportedKwh,
  addOwnerFixedAdvantage,
  computeSavingsFromInputs,
  summarizeMonthlySavings,
  summarizeOverallSavings,
  summarizeQuarterlySavings,
  summarizeSavings,
  summarizeYearlySavings,
} from "./engine.js";

/**
 * Synthetic scenarios, chosen for round arithmetic rather than realism.
 *
 * These replace a fixture cached from the original planning spreadsheet. That
 * fixture pinned the engine to totals copied out of a workbook, which meant the
 * tests could only ever say "the numbers still match the numbers" — and it put
 * real household production and revenue figures in the repo. The tests below
 * assert the engine's *relationships* instead: the identities between the two
 * counterfactuals, what a null rate contributes, how the battery's value
 * reduces to a rate spread, and that accumulation is order-independent. Those
 * hold for any inputs, so they catch a broken formula without anyone's data.
 */
interface Scenario {
  date: string;
  producedKwh: number;
  /**
   * What went in, metered DC. The counterfactual is built on this — without a
   * battery this energy would have been inverted and exported — so a scenario
   * that discharges without charging would have the battery inventing energy.
   * Each one charges more than it gives back, as a real round trip does.
   */
  batteryChargeKwh: number;
  batteryDischargeKwh: number;
  exportedKwh: number;
  purchaseRateChfPerKwh: number;
  sellRateChfPerKwh: number;
}

const scenarios: Scenario[] = [
  { date: "2024-01-31", producedKwh: 100, batteryChargeKwh: 25, batteryDischargeKwh: 20, exportedKwh: 30, purchaseRateChfPerKwh: 0.3, sellRateChfPerKwh: 0.1 },
  { date: "2024-02-29", producedKwh: 200, batteryChargeKwh: 60, batteryDischargeKwh: 50, exportedKwh: 80, purchaseRateChfPerKwh: 0.25, sellRateChfPerKwh: 0.08 },
  { date: "2024-03-31", producedKwh: 400, batteryChargeKwh: 70, batteryDischargeKwh: 60, exportedKwh: 250, purchaseRateChfPerKwh: 0.28, sellRateChfPerKwh: 0.12 },
];

/** The charge as AC — what the grid would have been offered instead. */
const chargeAc = (s: Scenario) => chargeAcEquivalentKwh(s.batteryChargeKwh);

/**
 * Prices one scenario through the engine the way the discharge-based model
 * did, so the legacy direct-use figure is the one under test.
 */
function priceScenario(s: Scenario): DailySavings {
  return computeSavingsFromInputs({
    date: s.date,
    producedKwh: s.producedKwh,
    directUseKwh: computeDirectUseKwh(s),
    batteryChargeKwh: s.batteryChargeKwh,
    batteryDischargeKwh: s.batteryDischargeKwh,
    exportedKwh: s.exportedKwh,
    exportLocalKwh: 0,
    neighborConsumptionKwh: 0,
    purchaseRateChfPerKwh: s.purchaseRateChfPerKwh,
    sellRateChfPerKwh: s.sellRateChfPerKwh,
    neighborSellRateChfPerKwh: null,
  });
}

describe("computeDirectUseKwh", () => {
  it("is PV output that did not leave for the grid", () => {
    // No charging term: production is already the panels' share of AC output,
    // so energy sent to the battery never entered this figure.
    expect(computeDirectUseKwh({ producedKwh: 100, exportedKwh: 30 })).toBe(70);
  });

  it("goes negative when more left the house than the panels made", () => {
    // Meter timing: the energy was produced in one interval and exported in
    // the next. The floor belongs on the summed period (see clampDirectUse),
    // not here, so interval-level noise can still cancel out.
    expect(computeDirectUseKwh({ producedKwh: 1, exportedKwh: 3 })).toBe(-2);
  });

  it("does not charge the battery's export to the panels", () => {
    // A dawn hour as the Huawei site had it on 2026-10-01: the panels made
    // 0.15 kWh, the battery pushed 2.73 kWh out, the meter exported 2.62.
    // Without the discharge term this read as -2.47 kWh of direct use — and
    // negative savings for the hour. The panels' own export is what they
    // made, so nothing of theirs was used at home.
    expect(computeDirectUseKwh({ producedKwh: 0.15, exportedKwh: 2.62, batteryDischargeKwh: 2.73 })).toBeCloseTo(0, 10);
    // And an ordinary hour is untouched by a battery that only covered load.
    expect(computeDirectUseKwh({ producedKwh: 100, exportedKwh: 30, batteryDischargeKwh: 20 })).toBe(70);
  });

  it("agrees with the revenue split about whose export it was", () => {
    const s = { producedKwh: 2, exportedKwh: 5, batteryDischargeKwh: 4 };
    const fromBattery = dischargeExportedKwh(s);
    expect(fromBattery).toBe(3);
    expect(computeDirectUseKwh(s) + (s.exportedKwh - fromBattery)).toBeCloseTo(s.producedKwh, 10);
    // Capped by the discharge: a meter that exported more than both could
    // supply leaves the remainder as (negative) direct use, not as battery.
    expect(dischargeExportedKwh({ producedKwh: 2, exportedKwh: 9, batteryDischargeKwh: 4 })).toBe(4);
  });
});

describe("a battery discharging to the grid", () => {
  const dawnHour = () =>
    computeSavingsFromInputs({
      date: "2026-10-01T07",
      producedKwh: 0.15,
      directUseKwh: computeDirectUseKwh({ producedKwh: 0.15, exportedKwh: 2.62, batteryDischargeKwh: 2.73 }),
      batteryChargeKwh: 0,
      batteryDischargeKwh: 2.73,
      exportedKwh: 2.62,
      exportLocalKwh: 2.62,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: 0.248,
      sellRateChfPerKwh: 0.24,
      neighborSellRateChfPerKwh: null,
    });

  it("earns, rather than costing, the hour", () => {
    const row = dawnHour();
    expect(row.directUseKwh).toBeCloseTo(0, 10);
    expect(row.batteryDischargeExportedKwh).toBeCloseTo(2.47, 10);
    // The 0.26 kWh that covered load, at the purchase rate; nothing negative.
    expect(row.selfConsumptionValueChf).toBeCloseTo(0.26 * 0.248, 10);
    expect(row.savingsWithoutBatteryChf).toBeGreaterThanOrEqual(0);
    expect(row.savingsWithBatteryChf).toBeGreaterThan(row.savingsWithoutBatteryChf);
  });
});

describe("computeSavingsFromInputs", () => {
  it("prices self-consumption at the purchase rate and grid export at the sell rate", () => {
    const row = priceScenario(scenarios[0]!);

    // direct use 70 (100 produced - 30 exported) + discharge 20, both
    // displacing imports at 0.30
    expect(row.selfConsumptionValueChf).toBeCloseTo(27, 10);
    // 30 kWh exported at 0.10
    expect(row.exportRevenueChf).toBeCloseTo(3, 10);
    expect(row.savingsWithBatteryChf).toBeCloseTo(30, 10);
  });

  it.each(scenarios)(
    "$date: with-battery savings are self-consumption plus export revenue",
    (s) => {
      const row = priceScenario(s);
      expect(row.savingsWithBatteryChf).toBeCloseTo(
        row.selfConsumptionValueChf + row.exportRevenueChf,
        10,
      );
    },
  );

  it.each(scenarios)(
    "$date: the no-battery counterfactual exports the charge instead of storing it",
    (s) => {
      const row = priceScenario(s);
      const directUseKwh = computeDirectUseKwh(s);

      // Without a battery, what went in would have been inverted and sold, and
      // what came back out never happens. Direct use is untouched: PV consumed
      // as produced never involved the battery.
      expect(row.savingsWithoutBatteryChf).toBeCloseTo(
        directUseKwh * s.purchaseRateChfPerKwh +
          (s.exportedKwh - row.batteryDischargeExportedKwh + chargeAc(s)) * s.sellRateChfPerKwh,
        10,
      );
    },
  );

  it.each(scenarios)("$date: battery-only savings are what the battery earned", (s) => {
    const row = priceScenario(s);

    // The gap between the two counterfactuals is the battery and nothing else,
    // so it must equal the battery's own net — one figure, not two that drift.
    expect(row.batteryOnlySavingsChf).toBeCloseTo(row.batteryRevenueChf, 10);
    expect(row.batteryOnlySavingsChf).toBeCloseTo(
      row.savingsWithBatteryChf - row.savingsWithoutBatteryChf,
      10,
    );
    // What it kept, less what storing it gave up.
    expect(row.batteryOnlySavingsChf).toBeCloseTo(
      row.batteryDischargeConsumedKwh * s.purchaseRateChfPerKwh +
        row.batteryDischargeExportedKwh * s.sellRateChfPerKwh -
        chargeAc(s) * s.sellRateChfPerKwh,
      10,
    );
  });

  it("loses exactly the round trip when buying and selling cost the same", () => {
    const s = { ...scenarios[0]!, purchaseRateChfPerKwh: 0.2, sellRateChfPerKwh: 0.2 };
    const row = priceScenario(s);

    // With no spread to arbitrage, storing can only cost: what comes back out
    // is less than what went in, and both sides are worth the same per kWh.
    expect(row.batteryOnlySavingsChf).toBeCloseTo(
      (s.batteryDischargeKwh - chargeAc(s)) * 0.2,
      10,
    );
    expect(row.batteryOnlySavingsChf).toBeLessThan(0);
  });

  it("treats an unknown rate as zero contribution rather than throwing", () => {
    const row = computeSavingsFromInputs({
      date: "2024-01-31",
      producedKwh: 100,
      directUseKwh: 50,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 20,
      exportedKwh: 30,
      exportLocalKwh: 0,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: null,
      sellRateChfPerKwh: null,
      neighborSellRateChfPerKwh: null,
    });

    expect(row.selfConsumptionValueChf).toBe(0);
    expect(row.exportRevenueChf).toBe(0);
    expect(row.savingsWithBatteryChf).toBe(0);
  });
});

describe("summarizeSavings", () => {
  const rows = scenarios.map(priceScenario);
  const costs = { battery: 4000, solar: 12000, total: 16000 };
  const range = { from: "2024-01-01", to: "2024-03-31" };

  it("totals each series across the rows and counts one period per row", () => {
    const { summary } = summarizeSavings(rows, costs, range.from, range.to);

    const total = (key: "savingsWithBatteryChf" | "savingsWithoutBatteryChf" | "batteryOnlySavingsChf") =>
      rows.reduce((acc, r) => acc + r[key], 0);

    expect(summary.totals.withBatteryChf).toBeCloseTo(total("savingsWithBatteryChf"), 10);
    expect(summary.totals.withoutBatteryChf).toBeCloseTo(total("savingsWithoutBatteryChf"), 10);
    expect(summary.totals.batteryOnlyChf).toBeCloseTo(total("batteryOnlySavingsChf"), 10);
    expect(summary.daysWithData).toBe(rows.length);
  });

  it("averages by dividing each total by the number of periods with data", () => {
    const { summary } = summarizeSavings(rows, costs, range.from, range.to);

    expect(summary.avgDaily.withBatteryChf).toBeCloseTo(
      summary.totals.withBatteryChf / summary.daysWithData,
      10,
    );
    expect(summary.avgDaily.batteryOnlyChf).toBeCloseTo(
      summary.totals.batteryOnlyChf / summary.daysWithData,
      10,
    );
  });

  it("returns a payback that earns the cost back over its own duration", () => {
    const { summary } = summarizeSavings(rows, costs, range.from, range.to);

    // The round trip is the real property: annual savings x payback years
    // must come back to the cost, at 365 daily periods a year.
    const annualSavings = summary.avgDaily.withBatteryChf * 365;
    expect(summary.payback.withBatteryYears! * annualSavings).toBeCloseTo(costs.total, 6);
  });

  it("scales payback linearly with cost, holding savings fixed", () => {
    const cheap = summarizeSavings(rows, { battery: 0, solar: 0, total: 8000 }, range.from, range.to);
    const dear = summarizeSavings(rows, { battery: 0, solar: 0, total: 16000 }, range.from, range.to);

    expect(dear.summary.payback.withBatteryYears!).toBeCloseTo(
      cheap.summary.payback.withBatteryYears! * 2,
      10,
    );
  });
});

describe("buildCumulativeSeries", () => {
  const rows = scenarios.map(priceScenario);

  it("accumulates in chronological order regardless of input order", () => {
    const forward = buildCumulativeSeries(rows);
    const reversed = buildCumulativeSeries([...rows].reverse());

    expect(forward).toEqual(reversed);
  });

  it("ends at the sum of every row", () => {
    const series = buildCumulativeSeries(rows);
    const last = series[series.length - 1]!;

    expect(last.cumulativeWithBatteryChf).toBeCloseTo(
      rows.reduce((acc, r) => acc + r.savingsWithBatteryChf, 0),
      10,
    );
    expect(last.cumulativeBatteryOnlyChf).toBeCloseTo(
      rows.reduce((acc, r) => acc + r.batteryOnlySavingsChf, 0),
      10,
    );
  });

  it("never decreases while every row's savings are positive", () => {
    const series = buildCumulativeSeries(rows);
    for (let i = 1; i < series.length; i++) {
      expect(series[i]!.cumulativeWithBatteryChf).toBeGreaterThanOrEqual(
        series[i - 1]!.cumulativeWithBatteryChf,
      );
    }
  });
});

describe("summarizeSavings breakeven", () => {
  const rows = scenarios.map(priceScenario);

  it("returns null when cumulative savings never reach the cost threshold", () => {
    const { summary } = summarizeSavings(
      rows,
      { battery: 5_000, solar: 12_000, total: 17_000 },
      "2024-01-01",
      "2024-03-31",
    );

    expect(summary.breakeven.withBatteryDate).toBeNull();
    expect(summary.breakeven.withoutBatteryDate).toBeNull();
    expect(summary.breakeven.batteryOnlyDate).toBeNull();
    // Still far off, but a finite estimate rather than a missing one.
    expect(summary.payback.withBatteryYears).toBeGreaterThan(0);
  });

  it("reports the first date on which cumulative savings cross the cost", () => {
    // Cumulative with-battery savings run 24.00, 60.40, 132.40 — a cost of 50
    // is first covered by the second row, not the first or the last.
    const { summary } = summarizeSavings(
      rows,
      { battery: 0, solar: 0, total: 50 },
      "2024-01-01",
      "2024-03-31",
    );

    expect(summary.breakeven.withBatteryDate).toBe("2024-02-29");
  });

  it("never breaks even on a cost of zero, which would otherwise be trivially met", () => {
    const { summary } = summarizeSavings(
      rows,
      { battery: 0, solar: 0, total: 0 },
      "2024-01-01",
      "2024-03-31",
    );

    expect(summary.breakeven.withBatteryDate).toBeNull();
  });
});

describe("computeBatteryRevenue", () => {
  it("treats discharge as fully consumed when the site isn't net-exporting", () => {
    const result = computeBatteryRevenue({
      producedKwh: 0,
      batteryChargeKwh: 2.2,
      batteryDischargeKwh: 2,
      exportedKwh: 0,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
    });
    expect(result.dischargeConsumedKwh).toBeCloseTo(2, 6);
    expect(result.dischargeExportedKwh).toBe(0);
    // 2.2 kWh DC charged, 10% lost converting -> 1.98 kWh of export forgone
    expect(result.chargingCostChf).toBeCloseTo(2.2 * 0.9 * 0.09, 6);
    expect(result.dischargeConsumedValueChf).toBeCloseTo(2 * 0.28, 6);
    expect(result.dischargeExportedValueChf).toBe(0);
    expect(result.batteryRevenueChf).toBeCloseTo(2 * 0.28 - 2.2 * 0.9 * 0.09, 6);
  });

  it("keeps discharge as consumed while production alone explains the export", () => {
    // A summer day rolled up: 60 kWh of PV reached the AC bus and 45 was
    // exported, so PV alone explains all of it and the night-time discharge
    // covered load. Pricing it at feed-in here is the daily-aggregate trap.
    const result = computeBatteryRevenue({
      producedKwh: 60,
      batteryChargeKwh: 5,
      batteryDischargeKwh: 5,
      exportedKwh: 45,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
    });
    expect(result.dischargeExportedKwh).toBe(0);
    expect(result.dischargeConsumedKwh).toBeCloseTo(5, 6);
    expect(result.batteryRevenueChf).toBeCloseTo(5 * 0.28 - 5 * 0.9 * 0.09, 6);
  });

  it("credits the battery with export that production cannot account for", () => {
    // Nothing produced, nothing charged, yet 5 kWh was exported while the
    // battery discharged 5 — a deliberate discharge-to-grid.
    const result = computeBatteryRevenue({
      producedKwh: 0,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 5,
      exportedKwh: 5,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
    });
    expect(result.dischargeExportedKwh).toBeCloseTo(5, 6);
    expect(result.dischargeConsumedKwh).toBe(0);
    expect(result.dischargeExportedValueChf).toBeCloseTo(5 * 0.09, 6);
    expect(result.dischargeConsumedValueChf).toBe(0);
  });

  it("splits a discharge when production explains only part of the export", () => {
    // 6 kWh of PV reached the AC bus but 8 was exported, so 2 of the 3 kWh
    // discharged went to the grid and the remaining 1 covered load.
    const result = computeBatteryRevenue({
      producedKwh: 6,
      batteryChargeKwh: 4,
      batteryDischargeKwh: 3,
      exportedKwh: 8,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
    });
    expect(result.dischargeExportedKwh).toBeCloseTo(2, 6);
    expect(result.dischargeConsumedKwh).toBeCloseTo(1, 6);
    expect(result.batteryRevenueChf).toBeCloseTo(1 * 0.28 + 2 * 0.09 - 4 * 0.9 * 0.09, 6);
  });

  it("treats a missing rate as zero contribution, not a thrown error", () => {
    const result = computeBatteryRevenue({
      producedKwh: 0,
      batteryChargeKwh: 3,
      batteryDischargeKwh: 3,
      exportedKwh: 0,
      purchaseRateChfPerKwh: null,
      sellRateChfPerKwh: 0.1,
    });
    expect(result.dischargeConsumedValueChf).toBe(0);
    // 3 kWh DC charged, 10% conversion loss -> 2.7 kWh of export forgone
    expect(result.chargingCostChf).toBeCloseTo(0.27, 6);
    expect(result.batteryRevenueChf).toBeCloseTo(-0.27, 6);
  });
});

describe("computeSavingsFromInputs — revenue breakdown", () => {
  it("splits export revenue between production-sourced (direct) and battery-sourced, and prices neighbour sales separately", () => {
    // 4 kWh of PV reached the AC bus but 5 was exported, so 1 kWh of the
    // discharge is credited to the battery and the remaining 4 kWh of export
    // revenue is production-sourced.
    const result = computeSavingsFromInputs({
      date: "2026-06-01",
      producedKwh: 4,
      directUseKwh: 3,
      batteryChargeKwh: 6,
      batteryDischargeKwh: 2,
      exportedKwh: 5,
      exportLocalKwh: 9, // 5 to the grid + 4 taken by neighbours
      neighborConsumptionKwh: 4,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: 0.14,
    });

    expect(result.directExportRevenueChf).toBeCloseTo(4 * 0.09, 6);
    expect(result.batteryDischargeExportedValueChf).toBeCloseTo(1 * 0.09, 6);
    expect(result.directExportRevenueChf + result.batteryDischargeExportedValueChf).toBeCloseTo(
      result.exportRevenueChf,
      6,
    );
    expect(result.neighborSellRevenueChf).toBeCloseTo(4 * 0.14, 6);
  });

  it("prices direct consumption at the purchase rate, disjoint from the battery's consumed leg", () => {
    const result = computeSavingsFromInputs({
      date: "2026-06-01",
      producedKwh: 10,
      directUseKwh: 4,
      batteryChargeKwh: 2,
      batteryDischargeKwh: 3,
      exportedKwh: 4,
      exportLocalKwh: 4,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: null,
    });

    expect(result.directConsumptionRevenueChf).toBeCloseTo(4 * 0.28, 6);
    // The two consumed legs together are exactly the Excel-protected figure.
    expect(result.directConsumptionRevenueChf + result.batteryDischargeConsumedValueChf).toBeCloseTo(
      result.selfConsumptionValueChf,
      6,
    );
  });

  it("prices neighbour sales off neighbour consumption, never off the export", () => {
    // The export is everything leaving the household — its grid share is
    // already priced as export revenue, so pricing it again at the neighbour
    // rate would double-count. With no neighbour consumption there is no
    // neighbour revenue, however much left the household.
    const result = computeSavingsFromInputs({
      date: "2026-06-01",
      producedKwh: 10,
      directUseKwh: 2,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0,
      exportedKwh: 8,
      exportLocalKwh: 8,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: 0.14,
    });
    expect(result.neighborSellRevenueChf).toBe(0);
    expect(result.directExportRevenueChf).toBeCloseTo(8 * 0.09, 6);
  });

  it("treats a missing neighbour rate as zero revenue, not a thrown error", () => {
    const result = computeSavingsFromInputs({
      date: "2026-06-01",
      producedKwh: 1,
      directUseKwh: 1,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0,
      exportedKwh: 0,
      exportLocalKwh: 2,
      neighborConsumptionKwh: 2,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: null,
    });
    expect(result.neighborSellRevenueChf).toBe(0);
  });
});

describe("aggregateIntervalsToDaily", () => {
  function interval(date: string, overrides: Partial<Parameters<typeof computeSavingsFromInputs>[0]> = {}) {
    return computeSavingsFromInputs({
      date,
      producedKwh: 1,
      directUseKwh: 0.5,
      batteryChargeKwh: 0.2,
      batteryDischargeKwh: 0.1,
      exportedKwh: 0.3,
      exportLocalKwh: 0,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: null,
      ...overrides,
    });
  }

  it("sums kWh and CHF fields across intervals on the same day", () => {
    const rows: DailySavings[] = [interval("2026-06-01"), interval("2026-06-01"), interval("2026-06-02")];
    const daily = aggregateIntervalsToDaily(rows);

    expect(daily).toHaveLength(2);
    const day1 = daily.find((d) => d.date === "2026-06-01")!;
    expect(day1.producedKwh).toBeCloseTo(2, 6);
    expect(day1.exportedKwh).toBeCloseTo(0.6, 6);
    expect(day1.savingsWithBatteryChf).toBeCloseTo(2 * interval("2026-06-01").savingsWithBatteryChf, 6);
  });

  it("carries grid import through unpriced, absent by default, summed like any energy", () => {
    // Import is what the house bought, not anything the panels did, so an
    // interval with 5 kWh of it must price exactly like one with none.
    const withImport = interval("2026-06-01", { importedKwh: 5 });
    const { importedKwh: _a, ...pricedWith } = withImport;
    const { importedKwh: _b, ...pricedWithout } = interval("2026-06-01");
    expect(pricedWith).toEqual(pricedWithout);
    expect(interval("2026-06-01").importedKwh).toBe(0);

    const [day] = aggregateIntervalsToDaily([withImport, interval("2026-06-01", { importedKwh: 2.5 })]);
    expect(day!.importedKwh).toBeCloseTo(7.5, 6);
  });

  it("nulls the per-day rate once a day mixes more than one interval's rate", () => {
    const rows = [
      interval("2026-06-01", { sellRateChfPerKwh: 0.09 }),
      interval("2026-06-01", { sellRateChfPerKwh: 0.15 }),
    ];
    const [day] = aggregateIntervalsToDaily(rows);
    expect(day!.sellRateChfPerKwh).toBeNull();
    expect(day!.purchaseRateChfPerKwh).toBeNull();
  });

  it("keeps a single interval's rate when a day has only one", () => {
    const [day] = aggregateIntervalsToDaily([interval("2026-06-01")]);
    expect(day!.sellRateChfPerKwh).toBe(0.09);
  });

  it("returns days sorted chronologically regardless of input order", () => {
    const rows = [interval("2026-06-03"), interval("2026-06-01"), interval("2026-06-02")];
    const daily = aggregateIntervalsToDaily(rows);
    expect(daily.map((d) => d.date)).toEqual(["2026-06-01", "2026-06-02", "2026-06-03"]);
  });
});

describe("aggregateDailyToMonthly", () => {
  function day(date: string, overrides: Partial<Parameters<typeof computeSavingsFromInputs>[0]> = {}) {
    return computeSavingsFromInputs({
      date,
      producedKwh: 10,
      directUseKwh: 5,
      batteryChargeKwh: 2,
      batteryDischargeKwh: 1,
      exportedKwh: 3,
      exportLocalKwh: 0,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: null,
      ...overrides,
    });
  }

  it("sums same-month days into a single YYYY-MM row", () => {
    const rows = [day("2026-06-01"), day("2026-06-15"), day("2026-07-01")];
    const monthly = aggregateDailyToMonthly(rows);

    expect(monthly).toHaveLength(2);
    const june = monthly.find((m) => m.date === "2026-06")!;
    expect(june.producedKwh).toBeCloseTo(20, 6);
    expect(june.savingsWithBatteryChf).toBeCloseTo(2 * day("2026-06-01").savingsWithBatteryChf, 6);
  });

  it("nulls the rate once a month mixes more than one day's rate, keeps it for a single day", () => {
    const rows = [day("2026-06-01", { sellRateChfPerKwh: 0.09 }), day("2026-06-15", { sellRateChfPerKwh: 0.15 })];
    const [june] = aggregateDailyToMonthly(rows);
    expect(june!.sellRateChfPerKwh).toBeNull();

    const [july] = aggregateDailyToMonthly([day("2026-07-01")]);
    expect(july!.sellRateChfPerKwh).toBe(0.09);
  });
});

describe("summarizeMonthlySavings", () => {
  it("annualizes payback using 12 periods/year instead of 365, unlike summarizeSavings", () => {
    // One "period" worth CHF 100 with-battery savings, cost CHF 1200.
    const row = computeSavingsFromInputs({
      date: "2026-06",
      producedKwh: 1000,
      directUseKwh: 357.14,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0,
      exportedKwh: 0,
      exportLocalKwh: 0,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: null,
    });
    // Force a clean CHF 100 with-battery savings figure for a legible assertion.
    const scaled = { ...row, savingsWithBatteryChf: 100 };
    const costs = { battery: 0, solar: 1200, total: 1200 };

    const daily = summarizeSavings([scaled], costs, "2026-06", "2026-06");
    const monthly = summarizeMonthlySavings([scaled], costs, "2026-06", "2026-06");

    // Same single row treated as "1 day" vs "1 month": monthly payback should
    // be ~30x longer than treating it as a single day (365/12 ≈ 30.4).
    expect(daily.summary.payback.withBatteryYears).toBeCloseTo(1200 / (100 * 365), 6);
    expect(monthly.summary.payback.withBatteryYears).toBeCloseTo(1200 / (100 * 12), 6);
    expect(monthly.summary.payback.withBatteryYears! / daily.summary.payback.withBatteryYears!).toBeCloseTo(
      365 / 12,
      1,
    );
  });
});

describe("computeDirectUseKwh interval bias", () => {
  it("sums to the true total across intervals instead of keeping only positive noise", () => {
    // Meter timing skew: the same energy is produced in one interval and
    // exported in the next, so interval 2 comes out negative. Clamping each
    // interval at zero would report 6 kWh of direct use where there was 1.
    const intervals = [
      { producedKwh: 10, batteryChargeKwh: 0, exportedKwh: 4 },
      { producedKwh: 0, batteryChargeKwh: 0, exportedKwh: 5 },
    ];
    const summed = intervals.reduce((total, i) => total + computeDirectUseKwh(i), 0);
    const clamped = intervals.reduce((total, i) => total + Math.max(computeDirectUseKwh(i), 0), 0);

    expect(summed).toBeCloseTo(1, 6);
    expect(clamped).toBeCloseTo(6, 6);
  });
});

describe("aggregateIntervalsToDaily direct-use floor", () => {
  function interval(overrides: Partial<Parameters<typeof computeSavingsFromInputs>[0]>) {
    return computeSavingsFromInputs({
      date: "2026-06-01",
      producedKwh: 0,
      directUseKwh: 0,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0,
      exportedKwh: 0,
      exportLocalKwh: 0,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: null,
      ...overrides,
    });
  }

  it("floors a grid-charged day at zero rather than reporting negative direct use", () => {
    // More went into the battery than the panels produced, so it was topped up
    // from the grid and no PV reached the load directly.
    const [day] = aggregateIntervalsToDaily([
      interval({ producedKwh: 14, batteryChargeKwh: 15, exportedKwh: 4, directUseKwh: -5 }),
    ]);
    expect(day!.directUseKwh).toBe(0);
    expect(day!.directConsumptionRevenueChf).toBe(0);
  });

  it("still lets interval noise cancel within the period before the floor applies", () => {
    // One interval is negative from meter skew but the day is positive, so the
    // floor must not touch it — otherwise the bias returns.
    const [day] = aggregateIntervalsToDaily([
      interval({ producedKwh: 10, exportedKwh: 4, directUseKwh: 6 }),
      interval({ producedKwh: 0, exportedKwh: 5, directUseKwh: -5 }),
    ]);
    expect(day!.directUseKwh).toBeCloseTo(1, 6);
    expect(day!.directConsumptionRevenueChf).toBeCloseTo(1 * 0.28, 6);
  });
});

describe("aggregateDailyToYearly / summarizeYearlySavings", () => {
  function day(date: string) {
    return computeSavingsFromInputs({
      date,
      producedKwh: 10,
      directUseKwh: 5,
      batteryChargeKwh: 2,
      batteryDischargeKwh: 1,
      exportedKwh: 3,
      exportLocalKwh: 0,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: null,
    });
  }

  it("groups days into calendar years", () => {
    const yearly = aggregateDailyToYearly([day("2025-12-31"), day("2026-01-01"), day("2026-07-04")]);
    expect(yearly.map((r) => r.date)).toEqual(["2025", "2026"]);
    expect(yearly[1]!.producedKwh).toBeCloseTo(20, 6);
  });

  it("annualises payback over one period a year, so payback is cost divided by the annual figure", () => {
    const row = { ...day("2026-01-01"), savingsWithBatteryChf: 500 };
    const costs = { battery: 0, solar: 2000, total: 2000 };

    const yearly = summarizeYearlySavings([row], costs, "2026-01-01", "2026-12-31");
    const monthly = summarizeMonthlySavings([row], costs, "2026-01-01", "2026-12-31");

    expect(yearly.summary.payback.withBatteryYears).toBeCloseTo(2000 / 500, 6);
    // The same single row read as one month implies a 12x larger annual rate.
    expect(monthly.summary.payback.withBatteryYears).toBeCloseTo(2000 / (500 * 12), 6);
  });
});

describe("no-battery counterfactual revenue", () => {
  const base = {
    date: "2026-06-01",
    producedKwh: 100,
    directUseKwh: 20,
    batteryChargeKwh: 10,
    batteryDischargeKwh: 9,
    exportedKwh: 70,
    exportLocalKwh: 0,
    neighborConsumptionKwh: 0,
    purchaseRateChfPerKwh: 0.28,
    sellRateChfPerKwh: 0.09,
    neighborSellRateChfPerKwh: null,
  };

  it("moves the charged energy into export and drops what came back out of the battery", () => {
    const r = computeSavingsFromInputs(base);
    // Production alone could export 100-10=90 > 70, so none of the discharge is
    // credited to export; the counterfactual is simply export + charge.
    expect(r.batteryDischargeExportedKwh).toBe(0);
    // The charge counts as AC, not as metered DC: 10 kWh stored is 9 kWh the
    // inverter could have offered the grid.
    expect(r.noBatteryDirectExportRevenueChf).toBeCloseTo((70 + 10 * 0.9) * 0.09, 6);
  });

  it("removes battery-sourced export from the counterfactual", () => {
    // Nothing produced, so all 5 exported kWh came out of the battery: without
    // one, neither the export nor the charge exists.
    const r = computeSavingsFromInputs({
      ...base,
      producedKwh: 0,
      directUseKwh: 0,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 5,
      exportedKwh: 5,
    });
    expect(r.batteryDischargeExportedKwh).toBeCloseTo(5, 6);
    expect(r.noBatteryDirectExportRevenueChf).toBe(0);
  });

  it("leaves direct consumption untouched — it never involved the battery", () => {
    const r = computeSavingsFromInputs(base);
    expect(r.directConsumptionRevenueChf).toBeCloseTo(20 * 0.28, 6);
  });
});

describe("aggregateDailyToOverall / summarizeOverallSavings", () => {
  function day(date: string) {
    return computeSavingsFromInputs({
      date,
      producedKwh: 10,
      directUseKwh: 5,
      batteryChargeKwh: 2,
      batteryDischargeKwh: 1,
      exportedKwh: 3,
      exportLocalKwh: 0,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: null,
    });
  }

  it("collapses every row into a single period", () => {
    const rows = aggregateDailyToOverall([day("2025-12-31"), day("2026-01-01"), day("2026-07-04")]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.producedKwh).toBeCloseTo(30, 6);
  });

  it("annualises by the true length of the range, not an assumed whole period", () => {
    const row = { ...day("2026-01-01"), savingsWithBatteryChf: 500 };
    const costs = { battery: 0, solar: 2000, total: 2000 };

    // Half a year of data implies twice the annual rate.
    const half = summarizeOverallSavings([row], costs, "2026-01-01", "2026-07-01");
    const days = 182;
    expect(half.summary.payback.withBatteryYears).toBeCloseTo(2000 / (500 * (365 / days)), 4);

    // A full year lands on the same answer as the yearly view.
    const full = summarizeOverallSavings([row], costs, "2026-01-01", "2026-12-31");
    expect(full.summary.payback.withBatteryYears).toBeCloseTo(2000 / 500, 2);
  });
});

describe("aggregateDailyToQuarterly / summarizeQuarterlySavings", () => {
  function day(date: string) {
    return computeSavingsFromInputs({
      date,
      producedKwh: 10,
      directUseKwh: 5,
      batteryChargeKwh: 2,
      batteryDischargeKwh: 1,
      exportedKwh: 3,
      exportLocalKwh: 0,
      neighborConsumptionKwh: 0,
      purchaseRateChfPerKwh: 0.28,
      sellRateChfPerKwh: 0.09,
      neighborSellRateChfPerKwh: null,
    });
  }

  it("groups days into calendar quarters and keeps them in order across years", () => {
    const rows = aggregateDailyToQuarterly([
      day("2026-08-04"), // Q3
      day("2025-12-31"), // Q4 of the previous year
      day("2026-01-01"), // Q1
      day("2026-03-31"), // Q1
    ]);
    expect(rows.map((r) => r.date)).toEqual(["2025-Q4", "2026-Q1", "2026-Q3"]);
    expect(rows[1]!.producedKwh).toBeCloseTo(20, 6); // the two Q1 days
  });

  it("annualises payback over four periods a year", () => {
    const row = { ...day("2026-01-01"), savingsWithBatteryChf: 500 };
    const costs = { battery: 0, solar: 2000, total: 2000 };
    const quarterly = summarizeQuarterlySavings([row], costs, "2026-01-01", "2026-03-31");
    expect(quarterly.summary.payback.withBatteryYears).toBeCloseTo(2000 / (500 * 4), 6);
  });
});

describe("computeBatteryRevenue — conversion loss on charging", () => {
  const base = {
    producedKwh: 50,
    batteryChargeKwh: 10,
    batteryDischargeKwh: 8,
    exportedKwh: 40,
    purchaseRateChfPerKwh: 0.248,
    sellRateChfPerKwh: 0.103,
  };

  it("charges only the AC-equivalent of what went into the battery", () => {
    // 10 kWh DC in, 10% lost converting, so 9 kWh of export was actually forgone.
    const r = computeBatteryRevenue({ ...base, batteryConversionLoss: 0.1 });
    expect(r.chargingCostChf).toBeCloseTo(9 * 0.103, 10);
  });

  it("defaults to 10% when the site states nothing", () => {
    expect(computeBatteryRevenue(base).chargingCostChf).toBeCloseTo(9 * 0.103, 10);
  });

  it("a bigger stated loss lowers the opportunity cost and raises revenue", () => {
    const low = computeBatteryRevenue({ ...base, batteryConversionLoss: 0.05 });
    const high = computeBatteryRevenue({ ...base, batteryConversionLoss: 0.2 });
    expect(high.chargingCostChf).toBeLessThan(low.chargingCostChf);
    expect(high.batteryRevenueChf).toBeGreaterThan(low.batteryRevenueChf);
  });

  it("exposes the exact quantity the cost was priced on", () => {
    // The day view prints this kWh beside a rate and a total, and expands it
    // into the intervals behind it. kWh x rate has to equal CHF exactly, or
    // an expanded list would not add up to the line above it.
    for (const loss of [0, 0.05, 0.1, 0.2]) {
      const r = computeBatteryRevenue({ ...base, batteryConversionLoss: loss });
      const acKwh = chargeAcEquivalentKwh(base.batteryChargeKwh, loss);
      expect(acKwh * base.sellRateChfPerKwh).toBeCloseTo(r.chargingCostChf, 12);
    }
  });

  it("zero loss is the old behaviour — the full DC charge is priced", () => {
    const r = computeBatteryRevenue({ ...base, batteryConversionLoss: 0 });
    expect(r.chargingCostChf).toBeCloseTo(10 * 0.103, 10);
  });

  it("does not subtract charging from production when finding exportable PV", () => {
    // production is already the PV share of AC output, so all of it could have
    // been exported; export beyond it must have come from the battery.
    const r = computeBatteryRevenue({ ...base, exportedKwh: 53 });
    expect(r.dischargeExportedKwh).toBeCloseTo(3, 10);
  });
});

describe("price per kWh sold", () => {
  const costs = { battery: 4000, solar: 12000, total: 16000 };
  // One interval selling to the grid and to participants, at round rates.
  const sale = (gridKwh: number, feedIn: number | null, localKwh: number, neighbourRate: number | null) =>
    computeSavingsFromInputs({
      date: "2026-06-01",
      producedKwh: gridKwh + localKwh + 5,
      directUseKwh: 5,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0,
      exportedKwh: gridKwh,
      exportLocalKwh: gridKwh + localKwh,
      neighborConsumptionKwh: localKwh,
      purchaseRateChfPerKwh: 0.3,
      sellRateChfPerKwh: feedIn,
      neighborSellRateChfPerKwh: neighbourRate,
    });
  const summarize = (rows: DailySavings[]) => summarizeSavings(rows, costs, "2026-06-01", "2026-06-30").summary;

  it("is the revenue of grid export and neighbour sales over the kWh they were paid for", () => {
    const s = summarize([sale(30, 0.08, 10, 0.2), sale(20, 0.02, 5, 0.2)]);
    expect(s.sold).toEqual({
      gridKwh: 50,
      gridChf: expect.closeTo(30 * 0.08 + 20 * 0.02, 10),
      neighbourKwh: 15,
      neighbourChf: expect.closeTo(15 * 0.2, 10),
      unpricedKwh: 0,
    });
    expect(s.soldPricePerKwhChf).toBeCloseTo((30 * 0.08 + 20 * 0.02 + 15 * 0.2) / 65, 10);
  });

  it("lies between the grid price and the neighbour price it averages", () => {
    const s = summarize([sale(30, 0.06, 10, 0.2)]);
    expect(s.soldPricePerKwhChf!).toBeGreaterThan(0.06);
    expect(s.soldPricePerKwhChf!).toBeLessThan(0.2);
  });

  it("does not let energy sold with no rate read as sold for free", () => {
    const priced = sale(30, 0.08, 10, 0.2);
    const alone = summarize([priced]).soldPricePerKwhChf;
    // The same sales again, in intervals nobody had set a rate for.
    const withGap = summarize([priced, sale(30, null, 10, null)]);
    expect(withGap.soldPricePerKwhChf).toBeCloseTo(alone!, 10);
    // Left out of the price, but still accounted for.
    expect(withGap.sold.unpricedKwh).toBeCloseTo(40, 10);
    expect(summarize([sale(30, null, 10, null)]).soldPricePerKwhChf).toBeNull();
  });

  it("takes a negative feed-in price as the loss it was", () => {
    const s = summarize([sale(10, -0.05, 0, null)]);
    expect(s.soldPricePerKwhChf).toBeCloseTo(-0.05, 10);
  });
});

describe("the range in energy", () => {
  const costs = { battery: 4000, solar: 12000, total: 16000 };
  const row = (o: { charge: number; gridKwh: number; localKwh: number; feedIn: number | null }) =>
    computeSavingsFromInputs({
      date: "2026-06-01",
      producedKwh: o.gridKwh + o.localKwh + 5,
      directUseKwh: 5,
      batteryChargeKwh: o.charge,
      batteryDischargeKwh: 0,
      exportedKwh: o.gridKwh,
      exportLocalKwh: o.gridKwh + o.localKwh,
      neighborConsumptionKwh: o.localKwh,
      purchaseRateChfPerKwh: 0.3,
      sellRateChfPerKwh: o.feedIn,
      neighborSellRateChfPerKwh: o.feedIn == null ? null : 0.2,
    });
  const summarize = (rows: DailySavings[]) => summarizeSavings(rows, costs, "2026-06-01", "2026-06-30").summary;

  it("counts what charged the battery as produced", () => {
    const rows = [row({ charge: 4, gridKwh: 30, localKwh: 10, feedIn: 0.08 }), row({ charge: 0, gridKwh: 20, localKwh: 0, feedIn: 0.08 })];
    const { energy } = summarize(rows);
    const ac = rows.reduce((sum, r) => sum + r.producedKwh, 0);
    expect(energy.batteryChargeKwh).toBeCloseTo(4, 10);
    expect(energy.producedKwh - energy.batteryChargeKwh).toBeCloseTo(ac, 10);
  });

  it("exports every kWh the price figures account for, priced or not", () => {
    const s = summarize([row({ charge: 0, gridKwh: 30, localKwh: 10, feedIn: 0.08 }), row({ charge: 2, gridKwh: 20, localKwh: 5, feedIn: null })]);
    expect(s.energy.exportedGridKwh + s.energy.exportedNeighbourKwh).toBeCloseTo(
      s.sold.gridKwh + s.sold.neighbourKwh + s.sold.unpricedKwh,
      10,
    );
    expect(s.energy.exportedNeighbourKwh).toBeCloseTo(15, 10);
  });
});

describe("energy sold to participants is counted once", () => {
  // One interval as the service builds it: direct use measured against
  // everything that left the house, of which participants took a share.
  const interval = (gridKwh: number, participantsKwh: number) => {
    const producedKwh = 100;
    const leftHouse = gridKwh + participantsKwh;
    return computeSavingsFromInputs({
      date: "2027-02-01",
      producedKwh,
      directUseKwh: computeDirectUseKwh({ producedKwh, exportedKwh: leftHouse }),
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0,
      exportedKwh: gridKwh,
      exportLocalKwh: leftHouse,
      neighborConsumptionKwh: participantsKwh,
      purchaseRateChfPerKwh: 0.25,
      sellRateChfPerKwh: 0.08,
      neighborSellRateChfPerKwh: 0.14,
    });
  };

  it("splits production into used at home, sold to participants and exported — each kWh once", () => {
    const row = interval(25, 15);
    expect(row.directUseKwh + row.neighborConsumptionKwh + row.exportedKwh).toBeCloseTo(row.producedKwh, 10);
    expect(row.savingsWithBatteryChf).toBeCloseTo(60 * 0.25 + 25 * 0.08 + 15 * 0.14, 10);
  });

  it("values a kWh moved from the grid to a participant at the difference of those two prices only", () => {
    // The same energy left the house either way; only its buyer changed.
    const delta = interval(24, 16).savingsWithBatteryChf - interval(25, 15).savingsWithBatteryChf;
    expect(delta).toBeCloseTo(0.14 - 0.08, 10);
  });

  it("leaves battery-only savings untouched: participants' sales are in both scenarios", () => {
    const row = interval(25, 15);
    expect(row.savingsWithBatteryChf - row.savingsWithoutBatteryChf).toBeCloseTo(row.batteryOnlySavingsChf, 10);
    expect(row.batteryOnlySavingsChf).toBeCloseTo(interval(40, 0).batteryOnlySavingsChf, 10);
  });
});

describe("the owner's gain from sharing the connection", () => {
  const rows = scenarios.map(priceScenario);
  const costs = { battery: 4000, solar: 12000, total: 16000 };
  const perDay = () => ({ aloneChf: 0.5, rcpChf: 0.2 });

  it("joins both savings totals, leaving battery-only savings untouched", () => {
    const withOwner = addOwnerFixedAdvantage(rows, perDay);
    withOwner.forEach((r, i) => {
      expect(r.rcpFixedAdvantageChf).toBeCloseTo(0.3, 10);
      expect(r.savingsWithBatteryChf).toBeCloseTo(rows[i]!.savingsWithBatteryChf + 0.3, 10);
      expect(r.savingsWithoutBatteryChf).toBeCloseTo(rows[i]!.savingsWithoutBatteryChf + 0.3, 10);
      expect(r.batteryOnlySavingsChf).toBe(rows[i]!.batteryOnlySavingsChf);
    });
    const before = summarizeSavings(rows, costs, "2024-01-01", "2024-03-31").summary;
    const after = summarizeSavings(withOwner, costs, "2024-01-01", "2024-03-31").summary;
    expect(after.totals.withBatteryChf - before.totals.withBatteryChf).toBeCloseTo(0.3 * rows.length, 10);
    expect(after.totals.batteryOnlyChf).toBeCloseTo(before.totals.batteryOnlyChf, 10);
  });

  it("gives an hour a twenty-fourth of its day, and a month the sum of its days", () => {
    const hour = { ...rows[0]!, date: "2024-01-31T13" };
    const days: number[] = [];
    addOwnerFixedAdvantage([hour], (_day, d) => (days.push(d), perDay()));
    expect(days).toEqual([1 / 24]);
    const daily = addOwnerFixedAdvantage(rows, perDay);
    expect(aggregateDailyToOverall(daily)[0]!.rcpFixedAdvantageChf).toBeCloseTo(0.3 * rows.length, 10);
  });
});

describe("what selling to participants gave up", () => {
  const sold = (localKwh: number, feedIn: number | null, neighbourRate: number | null) =>
    computeSavingsFromInputs({
      date: "2027-02-01",
      producedKwh: 100,
      directUseKwh: 40,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0,
      exportedKwh: 60 - localKwh,
      exportLocalKwh: 60,
      neighborConsumptionKwh: localKwh,
      purchaseRateChfPerKwh: 0.25,
      sellRateChfPerKwh: feedIn,
      neighborSellRateChfPerKwh: neighbourRate,
    });

  it("prices the forgone export at the same feed-in rate the grid would have paid", () => {
    const row = sold(15, 0.08, 0.14);
    expect(row.neighborExportForgoneChf).toBeCloseTo(15 * 0.08, 10);
    expect(row.neighborNetChf).toBeCloseTo(15 * 0.14 - 15 * 0.08, 10);
  });

  it("nets out the same way the battery's charging cost does", () => {
    const row = sold(15, 0.08, 0.14);
    expect(row.neighborNetChf).toBeCloseTo(row.neighborSellRevenueChf - row.neighborExportForgoneChf, 10);
  });

  it("leaves the savings totals alone — it is context, not a charge", () => {
    const withRate = sold(15, 0.08, 0.14);
    // Same sale, but nothing to compare it against.
    const withoutRate = sold(15, null, 0.14);
    expect(withRate.savingsWithBatteryChf - withoutRate.savingsWithBatteryChf).toBeCloseTo(
      // Only the grid-export leg differs; the neighbour sale is priced the same in both.
      (60 - 15) * 0.08,
      10,
    );
    expect(withoutRate.neighborExportForgoneChf).toBe(0);
    expect(withoutRate.neighborNetChf).toBeCloseTo(withoutRate.neighborSellRevenueChf, 10);
  });

  it("turns a negative feed-in price into a gain on top of the sale", () => {
    const row = sold(15, -0.05, 0.14);
    expect(row.neighborExportForgoneChf).toBeCloseTo(-0.75, 10);
    expect(row.neighborNetChf).toBeGreaterThan(row.neighborSellRevenueChf);
  });
});

describe("own vZEV consumption", () => {
  const base = {
    date: "2027-03-01",
    producedKwh: 10,
    directUseKwh: 4,
    batteryChargeKwh: 0,
    batteryDischargeKwh: 0,
    exportedKwh: 5,
    exportLocalKwh: 6,
    neighborConsumptionKwh: 0,
    ownVzevKwh: 1,
    purchaseRateChfPerKwh: 0.25,
    sellRateChfPerKwh: 0.06,
  };

  it("earns the plant the purchase price less the vZEV rate the bill charges", () => {
    const r = computeSavingsFromInputs({ ...base, neighborSellRateChfPerKwh: 0.14 });
    expect(r.ownVzevRevenueChf).toBeCloseTo(0.11, 12);
    // Plant and bill together come to the purchase price, as for direct use.
    expect(r.ownVzevRevenueChf + 1 * 0.14).toBeCloseTo(0.25, 12);
    expect(r.savingsWithBatteryChf).toBeCloseTo(4 * 0.25 + 5 * 0.06 + 0.11, 12);
  });

  it("earns nothing while there is no vZEV rate: the bill charges the purchase price", () => {
    const r = computeSavingsFromInputs({ ...base, neighborSellRateChfPerKwh: null });
    expect(r.ownVzevRevenueChf).toBe(0);
    expect(r.ownVzevKwh).toBe(1);
    expect(r.savingsWithBatteryChf).toBeCloseTo(4 * 0.25 + 5 * 0.06, 12);
  });

  it("is neither a sale nor export", () => {
    const r = computeSavingsFromInputs({ ...base, neighborSellRateChfPerKwh: 0.14 });
    expect(r.neighborSellRevenueChf).toBe(0);
    expect(r.exportRevenueChf).toBeCloseTo(5 * 0.06, 12);
  });
});

describe("battery charge from the grid", () => {
  const base = {
    date: "2026-12-18",
    producedKwh: 0,
    directUseKwh: 0,
    batteryChargeKwh: 0,
    batteryDischargeKwh: 0,
    exportedKwh: 0,
    exportLocalKwh: 0,
    neighborConsumptionKwh: 0,
    purchaseRateChfPerKwh: 0.248,
    sellRateChfPerKwh: 0.06,
    neighborSellRateChfPerKwh: null,
  };

  it("costs the purchase rate, off the battery's net and the total with the battery", () => {
    const r = computeSavingsFromInputs({ ...base, batteryGridChargeKwh: 0.48 });
    expect(r.batteryGridChargeCostChf).toBeCloseTo(0.48 * 0.248, 12);
    expect(r.batteryRevenueChf).toBeCloseTo(-0.48 * 0.248, 12);
    expect(r.savingsWithBatteryChf).toBeCloseTo(-0.48 * 0.248, 12);
    // No battery, no grid charge: the counterfactual does not carry it.
    expect(r.savingsWithoutBatteryChf).toBeCloseTo(0, 12);
  });

  it("is not an export forgone: the feed-in opportunity cost only covers solar charge", () => {
    const r = computeSavingsFromInputs({ ...base, batteryGridChargeKwh: 0.48 });
    expect(r.batteryChargingCostChf).toBe(0);
    expect(r.noBatteryDirectExportRevenueChf).toBe(0);
  });

  it("changes nothing when there is none", () => {
    const without = computeSavingsFromInputs(base);
    const zero = computeSavingsFromInputs({ ...base, batteryGridChargeKwh: 0 });
    expect(zero).toEqual(without);
  });
});

describe("gain per kWh sold or used", () => {
  const costs = { battery: 4000, solar: 12000, total: 16000 };
  const day = (over: Partial<Parameters<typeof computeSavingsFromInputs>[0]> = {}) =>
    computeSavingsFromInputs({
      date: "2026-06-01",
      producedKwh: 45,
      directUseKwh: 5,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0,
      exportedKwh: 30,
      exportLocalKwh: 40,
      neighborConsumptionKwh: 10,
      purchaseRateChfPerKwh: 0.3,
      sellRateChfPerKwh: 0.08,
      neighborSellRateChfPerKwh: 0.2,
      ...over,
    });
  const summarize = (rows: DailySavings[]) => summarizeSavings(rows, costs, "2026-06-01", "2026-06-30").summary;

  it("is the total gain over every kWh sold or used in place of a purchase", () => {
    const s = summarize([day()]);
    // 5 kWh used (×0.30) + 30 to the grid (×0.08) + 10 to participants (×0.20), over 45 kWh.
    expect(s.energy.usedKwh).toBe(5);
    expect(s.gainPerKwhChf).toBeCloseTo((5 * 0.3 + 30 * 0.08 + 10 * 0.2) / 45, 10);
    expect(s.gainPerKwhChf).toBeCloseTo(s.totals.withBatteryChf / 45, 10);
  });

  it("counts what the battery gave the house and the producer's own vZEV draw as used", () => {
    const s = summarize([day({ batteryDischargeKwh: 4, ownVzevKwh: 1 })]);
    expect(s.energy.usedKwh).toBeCloseTo(5 + 4 + 1, 10);
  });

  it("is null when nothing was sold or used", () => {
    const s = summarize([day({ producedKwh: 0, directUseKwh: 0, exportedKwh: 0, exportLocalKwh: 0, neighborConsumptionKwh: 0 })]);
    expect(s.gainPerKwhChf).toBeNull();
  });
});
