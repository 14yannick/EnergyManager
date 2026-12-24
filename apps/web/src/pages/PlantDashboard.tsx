import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  ReferenceLine,
  Line,
  Legend,
  Rectangle,
  type RectangleProps,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { effectiveSensorProfile, type DailySavings, type Party, type Site } from "@energy-manager/shared";
import { api } from "../api/client";
import { formatChf, formatKwh, formatKwhAuto, formatNumber } from "../lib/format";
import { PALETTE, type Tone } from "../lib/palette";
import { useT, type Translate } from "../i18n/context";
import { useSelectedPeriod } from "../lib/usePeriod";
import { PeriodControls, useComparison } from "../components/PeriodControls";
import { rateAxisTicks } from "../lib/rateAxis";
import { PeriodHeader } from "../components/PeriodHeader";
import { InfoTip } from "../components/InfoTip";
import { StatCard } from "../components/StatCard";
import { LiveSection } from "../components/LiveSection";
import { NeighbourSalesChart } from "../components/NeighbourSalesChart";
import { EnergyFlowChart } from "../components/EnergyFlowChart";
import { ConsumptionDashboard } from "./ConsumptionDashboard";
import {
  MAX_HOURLY_DAYS,
  PERIODS_PER_YEAR,
  PERIOD_UNIT,
  PERIOD_UNITS,
  axisTick,
  clampRange,
  inclusiveDays,
  periodKeys,
  periodLabel,
  ticksThroughZero,
  latestDay,
  type DataRange,
  type Granularity,
} from "../lib/periods";

/** The revenue chart can be read as money or as the energy behind it. */
/**
 * What the revenue chart shows. "both" keeps the stacked bars in money and
 * adds total energy as a line on a second axis — stacking two different units
 * in one column would be meaningless, but overlaying them shows where price
 * and volume diverge, which is the whole point under a dynamic tariff.
 */
type RevenueUnit = "chf" | "both" | "kwh";
/** Which unit the stacked bars are drawn in. */
const barUnit = (u: RevenueUnit): "chf" | "kwh" => (u === "kwh" ? "kwh" : "chf");

const formatRevenue = (value: number, unit: RevenueUnit) =>
  barUnit(unit) === "chf" ? `${formatChf(value)} CHF` : `${formatKwh(value)} kWh`;

// Two of the four series are named for the money they earn, which reads wrong
// once the bars are energy: the same segment is a revenue in one unit and a
// flow of kWh in the other.
const seriesNames = (unit: RevenueUnit, t: Translate) => ({
  consumption: t("dash.flow.consumption"),
  direct: t("dash.flow.direct"),
  // Deliberately not "Battery revenue": this segment is the gross value of what
  // the battery delivered, while the KPI of that name is net of charging. Two
  // different numbers under one label was the confusion.
  battery: t("dash.flow.battery"),
  // What the battery sold to the grid, apart from what the house used: an
  // evening discharge at the peak price is a different decision from
  // running the house at night.
  batteryExport: t("dash.flow.batteryExport"),
  neighbor: barUnit(unit) === "chf" ? t("dash.flow.neighborSale") : t("dash.flow.neighborSupply"),
  rcp: t("dash.flow.rcpFixed"),
});

/**
 * The plant's dashboard: what the panels and the battery are doing now, what
 * the installation earned over a period, and how long it takes to pay back
 * its cost. Shown for a participant who feeds in (see DashboardPage, which
 * picks the view), with the site's figures: with one plant on the site they
 * are its figures, with several they are the plants' together.
 */
export function PlantDashboard({ site, party }: { site: Site; party: Party }) {
  const t = useT();
  const profile = effectiveSensorProfile(party);
  const { from, to, granularity, mode, set: setPeriod } = useSelectedPeriod();
  const unit = t(PERIOD_UNIT[granularity]);
  const avgSuffix =
    granularity === "overall"
      ? t("dash.overallAvg", { days: inclusiveDays(from, to) })
      : null;
  /** "1.23 CHF/day avg", or the overall view's "over N days". */
  /** CHF per kWh written in cents, as the provider's own bill does. */
  const ct = (chfPerKwh: number) => `${formatNumber(chfPerKwh * 100, 1)} ${t("billing.centsPerKwh")}`;
  const kwh = (value: number) => `${formatKwhAuto(value)} kWh`;
  const avgOf = (value: number | undefined) =>
    value == null ? undefined : (avgSuffix ?? t("dash.avgSuffix", { value: formatChf(value), unit }));

  const rangeQuery = useQuery({
    queryKey: ["readings-range", site.id],
    queryFn: () => api.readings.range(site.id),
  });
  const dataRange: DataRange = rangeQuery.data ?? { from: null, to: null, firstProduction: null };
  // Stated start date wins; otherwise the first day production was recorded.
  const productionStart = site.productionStartDate ?? dataRange.firstProduction ?? null;
  const bounds = { min: productionStart, max: latestDay(dataRange.to) };

  // The bounds arrive with the range query, after the initial default range is
  // already in state, so the first render can hold a range that starts before
  // production did. Pull it back once they are known; guarded on a real change
  // so this settles in one pass.
  useEffect(() => {
    // Not before the bounds are real. The range query has not answered on the
    // first render and `latestDay(null)` is today, so clamping then would drag
    // a shared range that legitimately runs into the future — the other page
    // may hold one — back to this morning, and nothing would restore it.
    if (!rangeQuery.data) return;
    const c = clampRange({ from, to }, bounds);
    if (c.from !== from || c.to !== to) setPeriod(c, granularity);
  }, [rangeQuery.data, bounds.min, bounds.max, from, to, granularity]);

  const summaryQuery = useQuery({
    queryKey: ["savings-summary", site.id, from, to, granularity],
    queryFn: () => api.savings.summary(site.id, from, to, granularity),
  });

  const summary = summaryQuery.data;

  // The same figures for the comparison period, when one is chosen.
  const comparison = useComparison();
  const compareQuery = useQuery({
    queryKey: ["savings-summary", site.id, comparison?.from, comparison?.to, granularity],
    queryFn: () => api.savings.summary(site.id, comparison!.from, comparison!.to, granularity),
    enabled: comparison != null,
  });
  /** A card's comparison line: its figure in the comparison period. */
  const vs = (pick: (s: NonNullable<typeof summary>) => number | null, points = false) =>
    comparison ? { label: comparison.label, value: compareQuery.data ? pick(compareQuery.data) : null, points } : null;

  // A profit-and-loss figure earns its colour: green while it is actually
  // positive, plain at zero or below. Tinting a zero would claim a gain the
  // number does not show.
  const gainTone = (chf: number | undefined): Tone | undefined => (chf != null && chf > 0 ? "local" : undefined);

  return (
    <div className="space-y-6">
      {/* The sun first: what the panels are doing this minute and how the
          day has run hour by hour, before any money — with the feed-in rate
          drawn in, since the owner is who it is paid to. The plant's own
          picture where its live sensors are mapped, with a switch to the
          vZEV's; otherwise the vZEV's alone, which any feed-in party has.
          Absent entirely, not dashed out, while nothing live is configured. */}
      <LiveSection
        siteId={site.id}
        owner
        flow={profile.detailedLiveView ? "plant" : "vzev"}
        partyId={party.id}
        switchable={profile.detailedLiveView}
        dayPartyId={party.id}
        earnings
      />

      {/* The period selector lives here rather than beside the page title:
          nothing above this line answers to it. */}
      <PeriodHeader title={t("dash.periodTitle")} intro={t("dash.periodIntro")}>
        <PeriodControls
          range={{ from, to }}
          granularity={granularity}
          mode={mode}
          onChange={setPeriod}
          dataRange={dataRange}
          bounds={bounds}
        />
      </PeriodHeader>

      {granularity === "hourly" && (
        <p className="text-xs text-slate-500">{t("dash.hourlyCap", { days: MAX_HOURLY_DAYS })}</p>
      )}

      <section className="space-y-3">
        <h2 className="text-sm font-medium text-slate-700">
          {t("dash.kpi")}
          {/* How the period divides the figures — worth knowing once, not
              re-reading on every visit, so it lives behind the ⓘ. */}
          {granularity !== "daily" && granularity !== "hourly" && (
            <InfoTip
              text={
                granularity === "overall"
                  ? t("dash.overallNote", { days: inclusiveDays(from, to) })
                  : t("dash.periodNote", { unit, periods: PERIODS_PER_YEAR[granularity] })
              }
            />
          )}
        </h2>
        {/* The plant's own figures only: what the system saved and the
            energy behind it — what the panels generated and what left the
            house — then the working figures. The saving and the production
            are the sun's doing and wear its colour, the export the grid's.
            What the vZEV earned sits with the sales to participants, the
            producer's own consumption with their consumption chart, and the
            saving without the battery and the battery's own revenue with
            the payback they drive — each beside the figures it is made of. */}
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-5">
          <StatCard
            tone="sun"
            label={t("dash.withBatteryTotal")}
            compare={vs((s) => s.totals.withBatteryChf)}
            value={summary?.totals.withBatteryChf}
            sub={avgOf(summary?.avgDaily.withBatteryChf)}
          />
          <StatCard
            tone="sun"
            label={t("dash.produced")}
            compare={vs((s) => s.energy.producedKwh)}
            hint={t("dash.producedHint")}
            value={summary?.energy.producedKwh}
            format={kwh}
            sub={
              summary && summary.energy.batteryChargeKwh >= 0.05
                ? t("dash.producedSub", { kwh: formatKwhAuto(summary.energy.batteryChargeKwh) })
                : undefined
            }
          />
          <StatCard
            tone="grid"
            label={t("dash.exported")}
            compare={vs((s) => s.energy.exportedGridKwh + s.energy.exportedNeighbourKwh)}
            hint={t("dash.exportedHint")}
            value={summary ? summary.energy.exportedGridKwh + summary.energy.exportedNeighbourKwh : undefined}
            format={kwh}
            sub={
              summary && summary.energy.exportedNeighbourKwh >= 0.05
                ? t("dash.exportedSub", {
                    grid: formatKwhAuto(summary.energy.exportedGridKwh),
                    local: formatKwhAuto(summary.energy.exportedNeighbourKwh),
                  })
                : undefined
            }
          />
          <StatCard
            label={t("dash.soldPrice")}
            compare={vs((s) => s.soldPricePerKwhChf)}
            value={summary?.soldPricePerKwhChf}
            format={(v) => ct(v)}
            sub={
              summary
                ? t("dash.soldPriceSub", {
                    kwh: formatKwh(summary.sold.gridKwh + summary.sold.neighbourKwh + summary.sold.unpricedKwh, 0),
                    grid: summary.sold.gridKwh > 0 ? ct(summary.sold.gridChf / summary.sold.gridKwh) : "—",
                    local:
                      summary.sold.neighbourKwh > 0 ? ct(summary.sold.neighbourChf / summary.sold.neighbourKwh) : "—",
                  }) +
                  (summary.sold.unpricedKwh >= 0.5
                    ? ` · ${t("dash.soldUnpriced", { kwh: formatKwh(summary.sold.unpricedKwh, 0) })}`
                    : "")
                : undefined
            }
          />
          {/* The whole gain over every kWh that earned it — sold, or used in
              place of a purchase: what a kWh of this plant was worth on
              average, beside what a kWh sold fetched. */}
          <StatCard
            tone="sun"
            label={t("dash.gainPerKwh")}
            compare={vs((s) => s.gainPerKwhChf)}
            hint={t("dash.gainPerKwhHint")}
            value={summary?.gainPerKwhChf}
            format={(v) => ct(v)}
            sub={
              summary
                ? t("dash.gainPerKwhSub", {
                    kwh: formatKwh(
                      summary.energy.usedKwh + summary.energy.exportedGridKwh + summary.energy.exportedNeighbourKwh,
                      0,
                    ),
                    sold: formatKwh(summary.energy.exportedGridKwh + summary.energy.exportedNeighbourKwh, 0),
                    used: formatKwh(summary.energy.usedKwh, 0),
                  })
                : undefined
            }
          />
        </div>
      </section>

      <RevenueBreakdownChart siteId={site.id} from={from} to={to} granularity={granularity} />

      {/* The producer as a consumer, right under what the plant earned: a
          producer draws too — at night, or from another plant — and is
          billed for it like anyone. Their consumer figures head the chart,
          and their own production joins it, so the whole of what the house
          used is in view. */}
      <ConsumptionDashboard siteId={site.id} partyId={party.id} partyName={party.name} ownerView embedded ownProduction />

      <NeighbourSalesChart siteId={site.id} from={from} to={to} />

      {/* Where the energy went needs the plant's own counters — production,
          battery, own load — which only the detailed revenue option maps. */}
      {profile.detailedRevenue && (
        <EnergyFlowChart siteId={site.id} from={from} to={to} granularity={granularity} />
      )}

      <section className="space-y-3">
        <h2 className="text-sm font-medium text-slate-700">
          {t("dash.payback")}
          <InfoTip
            text={t("dash.paybackNote", {
              unit,
              annualised:
                granularity === "overall"
                  ? t("dash.annualisedOverall", { days: inclusiveDays(from, to) })
                  : granularity === "yearly"
                    ? t("dash.annualisedYearly")
                    : t("dash.annualisedOther", {
                        periods: PERIODS_PER_YEAR[granularity],
                        units: t(PERIOD_UNITS[granularity]),
                      }),
            })}
          />
        </h2>
        {/* The two savings the categories below are projected from, beside
            the whole system's in the KPI block above: what the panels alone
            saved, and what the battery added on top. */}
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <StatCard
            label={t("dash.noBatteryTotal")}
            compare={vs((s) => s.totals.withoutBatteryChf)}
            value={summary?.totals.withoutBatteryChf}
            sub={avgOf(summary?.avgDaily.withoutBatteryChf)}
          />
          <StatCard
            tone={gainTone(summary?.totals.batteryRevenueChf)}
            label={t("dash.batteryRevenue")}
            compare={vs((s) => s.totals.batteryRevenueChf)}
            hint={t("dash.batteryRevenueHint")}
            value={summary?.totals.batteryRevenueChf}
            sub={avgOf(summary?.avgDaily.batteryRevenueChf)}
          />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <PaybackCard
            label={t("dash.withBattery")}
            years={summary?.payback.withBatteryYears}
            breakeven={summary?.breakeven.withBatteryDate}
          />
          <PaybackCard
            label={t("dash.noBattery")}
            years={summary?.payback.withoutBatteryYears}
            breakeven={summary?.breakeven.withoutBatteryDate}
          />
          <PaybackCard
            label={t("dash.batteryOnlyShort")}
            years={summary?.payback.batteryOnlyYears}
            breakeven={summary?.breakeven.batteryOnlyDate}
          />
        </div>
      </section>
    </div>
  );
}

// Categorical slots 7, 4, 1, 2, 3 — listed in the order the segments stack,
// which is what the adjacency checks apply to: slot 4 (yellow) never touches
// slot 2 (orange), the one pair that fails the colour-blindness floor.
// Validated with the palette checker in this order.
const REVENUE_COLORS = {
  // Slot 7 (violet) at the foot of the stack, under yellow — a pair it
  // clears comfortably.
  rcp: PALETTE.vzev,
  consumption: PALETTE.sun,
  direct: PALETTE.grid,
  battery: PALETTE.battery,
  batteryExport: PALETTE.batteryExport,
  neighbor: PALETTE.local,
};

/**
 * Charging in the battery's own colour: it is the same energy, going the
 * other way. The bar is hollow where the discharge bar is filled, and hangs
 * below the axis, which is what tells the two apart — in the chart and in
 * the legend, where the hollow swatch marks it.
 */
const BATTERY_CHARGING_COLOR = PALETTE.battery;

/**
 * Export forgone on participant sales — the same idea as charging cost, so it
 * is drawn the same way, hollow below zero, in a darker shade of the flow it
 * belongs to. It sits directly under the charging bar; this shade clears the
 * colour-blindness floor against the battery orange while staying far enough
 * from the neighbour green above the axis to read as a different series.
 */
const NEIGHBOR_FORGONE_COLOR = PALETTE.localForgone;

/**
 * A hollow bar whose border sits inside its slot.
 *
 * An SVG stroke straddles the edge it is painted on, so a 2px outline makes a
 * bar a pixel wider on each side than the solid ones beside it — visible as
 * soon as the two are stacked in the same column. Insetting the rectangle by
 * half the stroke keeps the whole border within the width every other bar
 * gets, and leaves a hairline between the two outlined bars instead of
 * merging their touching edges into one thick line.
 */
const OUTLINE_WIDTH = 2;

/** The two series drawn as an outline rather than a fill. */
const HOLLOW_SERIES = new Set(["batteryChargingChf", "neighborForgoneChf"]);

/**
 * One savings row's whole revenue, in money and in energy — the stack's
 * total, as the bars add it. What the comparison period is drawn as: one
 * outlined bar per period, its total, not a second stack.
 */
function flowTotals(row: DailySavings | undefined): { chf: number; kwh: number } {
  if (!row) return { chf: 0, kwh: 0 };
  return {
    chf:
      row.directConsumptionRevenueChf +
      row.ownVzevRevenueChf +
      row.directExportRevenueChf +
      row.batteryDischargeConsumedValueChf -
      row.batteryGridChargeCostChf +
      row.batteryDischargeExportedValueChf +
      row.neighborSellRevenueChf +
      row.rcpFixedAdvantageChf,
    kwh:
      row.directUseKwh +
      row.ownVzevKwh +
      row.exportedKwh +
      row.batteryDischargeConsumedKwh +
      row.neighborConsumptionKwh,
  };
}

/**
 * One savings row split into the stack's flows, in money and in energy —
 * the same split for a period and for its comparison, so the two stacks
 * can be read segment by segment.
 */
function revenueFlows(row: DailySavings | undefined): { chf: RevenueFlows; kwh: RevenueFlows } {
  const batteryExportedKwh = row?.batteryDischargeExportedKwh ?? 0;
  return {
    chf: {
      consumption: row?.directConsumptionRevenueChf ?? 0,
      // Gross discharge value, *not* `batteryRevenueChf`: that one already
      // nets off the charging opportunity cost, and the no-battery bar
      // re-adds that same charged energy as export. Keeping the segment
      // gross means the gap between the two bars is the battery's net
      // contribution exactly once — and equals the Battery revenue card.
      direct: row?.directExportRevenueChf ?? 0,
      // Split by where it went: the house, at the purchase price it
      // spared, and the grid, at the feed-in rate it fetched. Together
      // still the gross discharge value.
      // Less what charging it from the grid cost: that energy was bought, so
      // only the rest of its value is revenue — and the stack still sums to
      // the total with the battery.
      battery: (row?.batteryDischargeConsumedValueChf ?? 0) - (row?.batteryGridChargeCostChf ?? 0),
      batteryExport: row?.batteryDischargeExportedValueChf ?? 0,
      // Everything the vZEV took: the participants' purchases, and what the
      // producers drew back from their own feed-in — worth the purchase
      // price less the vZEV rate their bill charges for it, nothing while
      // there is no vZEV rate.
      neighbor: (row?.neighborSellRevenueChf ?? 0) + (row?.ownVzevRevenueChf ?? 0),
      rcp: row?.rcpFixedAdvantageChf ?? 0,
    },
    kwh: {
      consumption: row?.directUseKwh ?? 0,
      direct: (row?.exportedKwh ?? 0) - batteryExportedKwh,
      battery: row?.batteryDischargeConsumedKwh ?? 0,
      batteryExport: batteryExportedKwh,
      neighbor: (row?.neighborConsumptionKwh ?? 0) + (row?.ownVzevKwh ?? 0),
      rcp: 0,
    },
  };
}

/** The stack's flows bottom to top; the shared fixed costs are money only. */
const STACK_FLOWS = ["rcp", "consumption", "direct", "battery", "batteryExport", "neighbor"] as const;
const ENERGY_FLOWS = ["consumption", "direct", "battery", "batteryExport", "neighbor"] as const;
/**
 * The comparison stack: the same colours as the period's own, paler, and
 * outlined in the previous-period grey — so it reads as the reference it is
 * and can still be compared flow by flow.
 */
const PREV_FILL_OPACITY = 0.4;

interface LegendEntry {
  value?: string;
  color?: string;
  type?: string;
  dataKey?: string | number;
}

/**
 * The chart's own legend, so the hollow bars get a hollow swatch.
 *
 * Recharts paints its default icon with the series' `fill`, which is still a
 * solid colour on those two — they are outlined by their shape, not by their
 * fill. A legend showing them solid would say they are part of the stack when
 * the whole point of the outline is that they are not.
 *
 * The swatch stays an inline `<svg>` rather than a styled `<span>` so a fill
 * of `url(#kwhHatch-…)` still resolves against the chart's own defs — that is
 * how the kWh series keep their hatching here.
 */
function RevenueLegend({
  payload,
  comparisonLabel,
}: {
  payload?: readonly LegendEntry[];
  /** The comparison period's name, when one is shown: its stack has one entry, as a pale bar outlined in grey. */
  comparisonLabel?: string;
}) {
  return (
    <ul className="flex flex-wrap justify-center gap-x-4 gap-y-1 px-2 pt-3">
      {/* A custom legend is handed every series, those marked
          legendType="none" included: dropped here, as recharts' own does. */}
      {(payload ?? []).filter((entry) => entry.type !== "none").map((entry) => {
        const hollow = HOLLOW_SERIES.has(String(entry.dataKey));
        return (
          <li
            key={String(entry.dataKey ?? entry.value)}
            className="flex items-center gap-1.5 text-xs text-slate-600"
          >
            <svg width={12} height={12} aria-hidden="true" className="shrink-0">
              {entry.type === "line" ? (
                <line x1={0} y1={6} x2={12} y2={6} stroke={entry.color} strokeWidth={2} />
              ) : hollow ? (
                <rect x={1} y={1} width={10} height={10} rx={2} fill="none" stroke={entry.color} strokeWidth={2} />
              ) : (
                <rect width={12} height={12} rx={2} fill={entry.color} />
              )}
            </svg>
            {entry.value}
          </li>
        );
      })}
      {comparisonLabel && (
        <li key="previous" className="flex items-center gap-1.5 text-xs text-slate-600">
          <svg width={12} height={12} aria-hidden="true" className="shrink-0">
            <rect x={0.5} y={0.5} width={11} height={11} rx={2} fill={REVENUE_COLORS.direct} fillOpacity={PREV_FILL_OPACITY} stroke={PALETTE.previous} />
          </svg>
          {comparisonLabel}
        </li>
      )}
    </ul>
  );
}

function OutlinedBar(props: unknown) {
  const rect = props as RectangleProps;
  const inset = OUTLINE_WIDTH / 2;
  // A bar below the axis arrives with a negative height, which `Rectangle`
  // normalises itself. Insetting has to happen on the normalised box, or the
  // subtraction runs the wrong way and the bar collapses to nothing.
  const rawWidth = rect.width ?? 0;
  const rawHeight = rect.height ?? 0;
  const left = (rect.x ?? 0) + Math.min(rawWidth, 0);
  const top = (rect.y ?? 0) + Math.min(rawHeight, 0);
  // Normalising also rights the frame the corner radii are read in, so a
  // flipped bar needs them flipped back to keep the rounding on the same edge.
  const radius = Array.isArray(rect.radius) && rawHeight < 0
    ? [rect.radius[3] ?? 0, rect.radius[2] ?? 0, rect.radius[1] ?? 0, rect.radius[0] ?? 0]
    : rect.radius;

  return (
    <Rectangle
      {...rect}
      x={left + inset}
      y={top + inset}
      width={Math.max(Math.abs(rawWidth) - OUTLINE_WIDTH, 0)}
      height={Math.max(Math.abs(rawHeight) - OUTLINE_WIDTH, 0)}
      radius={radius as RectangleProps["radius"]}
      strokeWidth={OUTLINE_WIDTH}
      fillOpacity={0}
    />
  );
}


/** The flows, in whichever unit the field name says. */
interface RevenueFlows {
  consumption: number;
  direct: number;
  /** The battery's discharge the house used. */
  battery: number;
  /** The battery's discharge that went on to the grid. */
  batteryExport: number;
  neighbor: number;
  /**
   * The owner's saving on standing charges from sharing the connection. Money
   * only — no energy stands behind it — so it is zero in the kWh view.
   */
  rcp: number;
}

interface RevenuePeriod extends RevenueFlows {
  /** "YYYY-MM-DD", "YYYY-MM" or "YYYY" depending on granularity — matches the API's `date`. */
  key: string;
  label: string;
  // `consumption`/`direct`/`battery`/`neighbor` above are whatever the bars are
  // drawn in. These two sets are always populated in their own unit, so the
  // second stack and the tooltip never have to care which mode is active.
  consumptionChf: number;
  directChf: number;
  batteryChf: number;
  batteryExportChf: number;
  neighborChf: number;
  /**
   * The comparison period's total at the same position — its first period
   * beside this one's first, and so on — in the bars' unit, and in both
   * units for the tooltip. Null while comparison is off, or where the
   * comparison period is shorter.
   */
  compareTotal: number | null;
  compareChf: number | null;
  compareKwh: number | null;
  /**
   * The comparison period split the same ways as this one's stack — in the
   * bars' unit, and in kWh for the second column of the CHF + kWh view.
   * Null while comparison is off, or where the comparison period is shorter.
   */
  prev: RevenueFlows | null;
  prevKwh: RevenueFlows | null;
  /**
   * The feed-in price, in CHF/kWh: in the quarter-hour view the exact price
   * of that quarter, surcharges included; in any coarser view the price the
   * period's grid export actually realised — its revenue over its priced
   * kWh. Null where nothing was exported to price.
   */
  feedInRate: number | null;
  /** What the participants' share would have earned exported, and the sale net of it. */
  neighborExportForgoneChf: number;
  neighborNetChf: number;
  rcpChf: number;
  /**
   * Gross PV yield plus energy into the battery, as one line when enabled.
   *
   * Note these overlap: PV that charged the battery is counted in both terms,
   * so this is not a physical total of distinct energy. It is a combined
   * "produced and stored" figure.
   */
  producedKwh: number;
  consumptionKwh: number;
  directKwh: number;
  batteryKwh: number;
  batteryExportKwh: number;
  neighborKwh: number;
  /**
   * Charging priced as the export it displaced. Normally a cost, but it goes
   * negative when the feed-in rate does — charging then avoids paying to
   * export, so it becomes a gain.
   */
  batteryChargingCostChf: number;
  /**
   * Gross discharge value minus that cost: the Battery revenue KPI. The
   * `battery` bar segment stays gross so the stack still sums to total
   * savings, so the tooltip shows both and the bridge between them.
   */
  batteryNetChf: number;
  /**
   * Charging drawn as its own signed series: negative, because in that interval
   * the battery took energy that would otherwise have been exported. Positive
   * when the feed-in rate is negative, since charging then avoids paying to
   * export — no special case needed, the sign carries it.
   *
   * Stacked alongside the positive discharge value rather than subtracted from
   * it, so an hour that only charges shows a bar below the axis instead of
   * cancelling to nothing.
   */
  batteryChargingChf: number;
  neighborForgoneChf: number;
}

interface RevenueTooltipEntry {
  name: string;
  dataKey: string;
  value: number;
  color: string;
  payload: RevenuePeriod;
}

// Custom content: recharts' default tooltip sets each row's text in the
// series color, but a light hue (the neighbour-sale aqua) is illegible as
// text — identity should come from a swatch beside ink-colored text, not
// from coloring the text itself.
function RevenueTooltip({
  active,
  payload,
  granularity,
  unit,
  showProduction,
  showRate,
  comparisonLabel,
}: {
  active?: boolean;
  payload?: RevenueTooltipEntry[];
  granularity: Granularity;
  unit: RevenueUnit;
  showProduction?: boolean;
  /** Whether the feed-in price line is drawn, so its figure belongs here too. */
  showRate?: boolean;
  /** The comparison period's name, when one is chosen. */
  comparisonLabel?: string;
}) {
  const t = useT();
  if (!active || !payload || payload.length === 0) return null;
  const row = payload[0]!.payload;
  const [y, m, d] = row.key.split("-");
  const heading =
    granularity === "overall"
      ? t("dash.wholePeriod")
      : granularity === "quarterly"
        ? `${row.key.slice(5)} ${row.key.slice(0, 4)}`
        : granularity === "yearly"
        ? y!
        : granularity === "monthly"
          ? `${m}.${y}`
          : granularity === "hourly"
            ? `${row.key.slice(8, 10)}.${m}.${y} ${row.key.slice(11, 13)}h`
            : granularity === "quarter_hourly"
              ? `${row.key.slice(8, 10)}.${m}.${y} ${row.key.slice(11, 16)}`
              : `${d}.${m}.${y}`;

  // Built from the row rather than the chart's payload entries: the payload
  // holds whichever bars happen to be rendered, which changes with the mode
  // while the row always carries both units.
  // The very same labels the legend uses. They were written out twice, and
  // drifted: the legend said "Neighbour sale" where this said "Neighbour".
  const names = seriesNames(unit, t);
  const flows = [
    { key: "rcp", name: names.rcp, chf: row.rcpChf, kwh: null },
    { key: "consumption", name: names.consumption, chf: row.consumptionChf, kwh: row.consumptionKwh },
    { key: "direct", name: names.direct, chf: row.directChf, kwh: row.directKwh },
    { key: "battery", name: names.battery, chf: row.batteryChf, kwh: row.batteryKwh },
    { key: "batteryExport", name: names.batteryExport, chf: row.batteryExportChf, kwh: row.batteryExportKwh },
    { key: "neighbor", name: names.neighbor, chf: row.neighborChf, kwh: row.neighborKwh },
  ] as const;
  const totalChf = flows.reduce((sum, f) => sum + f.chf, 0);
  const totalKwh = flows.reduce((sum, f) => sum + (f.kwh ?? 0), 0);
  // A period with no energy at all would otherwise divide by zero.
  const share = (part: number, whole: number) => (whole === 0 ? null : (part / whole) * 100);

  // Capped to the screen: with five flows the labels outgrew a phone and
  // pushed the page sideways, so on small screens they wrap instead.
  return (
    <div className="max-w-[16rem] rounded-md border border-slate-200 bg-white px-3 py-2 text-xs shadow-md sm:max-w-none sm:text-sm">
      <p className="mb-1.5 font-medium text-slate-900">{heading}</p>
      <table className="w-full border-separate border-spacing-x-3 border-spacing-y-0.5">
        <thead>
          <tr className="text-xs text-slate-400">
            <th className="text-left font-normal" />
            <th className="text-right font-normal">kWh</th>
            <th className="text-right font-normal">CHF</th>
          </tr>
        </thead>
        <tbody>
          {flows.map((f) => {
            const sc = share(f.chf, totalChf);
            const sk = f.kwh == null ? null : share(f.kwh, totalKwh);
            return (
              <tr key={f.key}>
                <td className="text-slate-600 sm:whitespace-nowrap">
                  <span className="mr-1.5 inline-block h-0.5 w-3 rounded-full align-middle"
                    style={{ backgroundColor: REVENUE_COLORS[f.key] }} />
                  {f.name}
                </td>
                <td className="whitespace-nowrap text-right tabular-nums text-slate-900">
                  {f.kwh == null ? (
                    <span className="text-slate-400">—</span>
                  ) : (
                    formatKwh(f.kwh)
                  )}
                  {/* A fixed-width box, not just a margin: a share that reads
                      "8%" is narrower than one reading "100%", and without a
                      constant-width box for it the amount before it would
                      end at a different distance from the cell's right edge
                      on every row — which is what broke decimal alignment. */}
                  <span className="ml-1 inline-block w-7 text-right text-xs text-slate-400">
                    {sk == null ? "—" : `${sk.toFixed(0)}%`}
                  </span>
                </td>
                <td className="whitespace-nowrap text-right tabular-nums text-slate-900">
                  {formatChf(f.chf)}
                  <span className="ml-1 inline-block w-7 text-right text-xs text-slate-400">
                    {sc == null ? "—" : `${sc.toFixed(0)}%`}
                  </span>
                </td>
              </tr>
            );
          })}
          <tr className="font-semibold">
            <td className="border-t pt-1 text-slate-600">{t("common.total")}</td>
            <td className="border-t pt-1 text-right tabular-nums text-slate-900">
              {formatKwh(totalKwh)}
              <span className="ml-1 inline-block w-7" />
            </td>
            <td className="border-t pt-1 text-right tabular-nums text-slate-900">
              {formatChf(totalChf)}
              <span className="ml-1 inline-block w-7" />
            </td>
          </tr>
        </tbody>
      </table>
      <div className="mt-1.5 space-y-1">
        {(row.batteryChargingCostChf !== 0 || row.batteryNetChf !== 0) && (
          <>
            <div className="flex items-center justify-between gap-6">
              <span className="text-slate-600">{t("dash.chargingCostSeries")}</span>
              <span className="font-semibold tabular-nums text-slate-900">
                {row.batteryChargingCostChf > 0 ? "−" : row.batteryChargingCostChf < 0 ? "+" : ""}
                {formatRevenue(Math.abs(row.batteryChargingCostChf), "chf")}
              </span>
            </div>
            <div className="flex items-center justify-between gap-6">
              <span className="text-slate-600">{t("dash.batteryNet")}</span>
              <span className="font-semibold tabular-nums text-slate-900">
                {formatRevenue(row.batteryNetChf, "chf")}
              </span>
            </div>
          </>
        )}
        {/* The same reading for the RCP. Its gross is both of the things
            belonging to it — the sales to participants and the fixed charges
            shared with them — so its net has to carry the fixed charges too;
            only the sales gave up an export. */}
        {(row.neighborExportForgoneChf !== 0 || row.neighborChf !== 0 || row.rcpChf !== 0) && (
          <>
            <div className="flex items-center justify-between gap-6">
              <span className="text-slate-600">{t("dash.rcpGross")}</span>
              <span className="font-semibold tabular-nums text-slate-900">
                {formatRevenue(row.rcpChf + row.neighborChf, "chf")}
              </span>
            </div>
            <div className="flex items-center justify-between gap-6">
              <span className="text-slate-600">{t("dash.neighborForgone")}</span>
              <span className="font-semibold tabular-nums text-slate-900">
                {row.neighborExportForgoneChf > 0 ? "−" : row.neighborExportForgoneChf < 0 ? "+" : ""}
                {formatRevenue(Math.abs(row.neighborExportForgoneChf), "chf")}
              </span>
            </div>
            <div className="flex items-center justify-between gap-6">
              <span className="text-slate-600">{t("dash.rcpNet")}</span>
              <span className="font-semibold tabular-nums text-slate-900">
                {formatRevenue(row.rcpChf + row.neighborNetChf, "chf")}
              </span>
            </div>
          </>
        )}
        {/* The comparison period's total at this position, in both units. */}
        {comparisonLabel && row.compareChf != null && (
          <div className="flex items-center justify-between gap-6 border-t pt-1">
            <span className="text-slate-600">{comparisonLabel}</span>
            <span className="font-semibold tabular-nums text-slate-900">
              {formatKwh(row.compareKwh ?? 0)} kWh · {formatRevenue(row.compareChf, "chf")}
            </span>
          </div>
        )}
        {showRate && row.feedInRate != null && (
          <div className="flex items-center justify-between gap-6">
            <span className="text-slate-600">
              {granularity === "quarter_hourly" ? t("dash.feedInPrice") : t("dash.feedInPriceRealised")}
            </span>
            <span className="font-semibold tabular-nums text-slate-900">{formatNumber(row.feedInRate, 3)} CHF/kWh</span>
          </div>
        )}
        {showProduction && (
          <div className="flex items-center justify-between gap-6">
            <span className="text-slate-600">{t("dash.productionPlusCharging")}</span>
            <span className="font-semibold tabular-nums text-slate-900">
              {formatKwh(row.producedKwh)} kWh
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

function RevenueBreakdownChart({
  siteId,
  from,
  to,
  granularity,
}: {
  siteId: string;
  from: string;
  to: string;
  granularity: Granularity;
}) {
  const t = useT();
  const [showProduction, setShowProduction] = useState(false);
  // On by default: under a dynamic tariff the price is half of the story
  // the bars tell.
  const [showRate, setShowRate] = useState(true);
  // Off by default: these two are annotations on the revenue, not part of it,
  // and a chart that opens with bars hanging below the axis invites reading
  // the total as net of them.
  const [showForgone, setShowForgone] = useState(false);
  const [unit, setUnit] = useState<RevenueUnit>("chf");

  const query = useQuery({
    queryKey: ["savings-revenue", siteId, from, to, granularity],
    queryFn: () => api.savings.daily(siteId, from, to, granularity),
  });
  // The comparison period, grouped the same way, so its periods line up with
  // these one for one.
  const comparison = useComparison();
  const compareQuery = useQuery({
    queryKey: ["savings-revenue", siteId, comparison?.from, comparison?.to, granularity],
    queryFn: () => api.savings.daily(siteId, comparison!.from, comparison!.to, granularity),
    enabled: comparison != null,
  });
  // The comparison's rows at each position, and their totals.
  const compareRows = useMemo(() => {
    if (!comparison) return null;
    const byKey = new Map((compareQuery.data ?? []).map((r) => [r.date, r]));
    return periodKeys(comparison.from, comparison.to, granularity).map((key) => byKey.get(key));
  }, [comparison?.from, comparison?.to, compareQuery.data, granularity]);
  const compareTotals = useMemo(() => compareRows?.map(flowTotals) ?? null, [compareRows]);

  const chartData: RevenuePeriod[] = useMemo(() => {
    const byKey = new Map((query.data ?? []).map((r) => [r.date, r]));
    return periodKeys(from, to, granularity).map((key, index) => {
      const row = byKey.get(key);
      const before = compareTotals?.[index];
      const prevRow = compareRows?.[index];
      const prevFlows = compareRows && index < compareRows.length ? revenueFlows(prevRow) : null;

      // Both units are always computed, segment for segment, so the kWh view is
      // the energy behind each money figure rather than a different breakdown.
      const { chf, kwh } = revenueFlows(row);
      const batteryExportedKwh = kwh.batteryExport;
      const bars = barUnit(unit) === "chf" ? chf : kwh;

      return {
        key,
        label: periodLabel(
          key,
          granularity,
          t("common.total"),
          (granularity === "hourly" || granularity === "quarter_hourly") && from === to,
        ),
        ...bars,
        compareTotal: before ? (barUnit(unit) === "chf" ? before.chf : before.kwh) : null,
        feedInRate:
          granularity === "quarter_hourly"
            ? (row?.sellRateChfPerKwh ?? null)
            : row && row.exportedPricedKwh >= 0.01
              ? row.exportRevenueChf / row.exportedPricedKwh
              : null,
        compareChf: before?.chf ?? null,
        compareKwh: before?.kwh ?? null,
        prev: prevFlows ? (barUnit(unit) === "chf" ? prevFlows.chf : prevFlows.kwh) : null,
        prevKwh: prevFlows ? prevFlows.kwh : null,
        consumptionChf: chf.consumption,
        directChf: chf.direct,
        batteryChf: chf.battery,
        batteryExportChf: chf.batteryExport,
        neighborChf: chf.neighbor,
        neighborExportForgoneChf: row?.neighborExportForgoneChf ?? 0,
        neighborNetChf: row?.neighborNetChf ?? 0,
        rcpChf: chf.rcp,
        batteryChargingCostChf: row?.batteryChargingCostChf ?? 0,
        batteryNetChf: row?.batteryRevenueChf ?? 0,
        producedKwh: (row?.producedKwh ?? 0) + (row?.batteryChargeKwh ?? 0),
        consumptionKwh: kwh.consumption,
        directKwh: kwh.direct,
        batteryKwh: kwh.battery,
        batteryExportKwh: kwh.batteryExport,
        neighborKwh: kwh.neighbor,
        // Direct consumption and neighbour sales don't involve the battery, so
        // they carry over into the counterfactual unchanged.
        batteryChargingChf: -(row?.batteryChargingCostChf ?? 0),
        // Negative for the same reason: it is value given up, drawn below the
        // axis rather than subtracted silently from the stack above it.
        neighborForgoneChf: -(row?.neighborExportForgoneChf ?? 0),
      };
    });
  }, [query.data, from, to, granularity, unit, compareTotals, compareRows]);

  const total = chartData.reduce(
    (sum, d) => sum + d.consumption + d.direct + d.battery + d.batteryExport + d.neighbor + d.rcp,
    0,
  );
  // The price line, where there is a price to draw.
  const hasRate = showRate && chartData.some((d) => d.feedInRate != null);
  // The comparison period's whole total, all of it — not only the part with
  // a counterpart here, when the two differ in length.
  const compareTotal = compareTotals
    ? compareTotals.reduce((sum, c) => sum + (barUnit(unit) === "chf" ? c.chf : c.kwh), 0)
    : null;

  // A series with nothing in it over the range stays out of the legend: no
  // battery export on a day the battery only ran the house, no sales before
  // the first participant joined. Read in both units, so switching between
  // them never makes an entry come and go.
  const seen = (pick: (d: RevenuePeriod) => number) => chartData.some((d) => Math.abs(pick(d)) >= 0.005);
  const inLegend = (has: boolean) => (has ? undefined : ("none" as const));
  const legendFor = {
    rcp: inLegend(seen((d) => d.rcpChf)),
    consumption: inLegend(seen((d) => d.consumptionChf) || seen((d) => d.consumptionKwh)),
    direct: inLegend(seen((d) => d.directChf) || seen((d) => d.directKwh)),
    battery: inLegend(seen((d) => d.batteryChf) || seen((d) => d.batteryKwh)),
    batteryExport: inLegend(seen((d) => d.batteryExportChf) || seen((d) => d.batteryExportKwh)),
    neighbor: inLegend(seen((d) => d.neighborChf) || seen((d) => d.neighborKwh)),
    batteryCharging: inLegend(seen((d) => d.batteryChargingChf)),
    neighborForgone: inLegend(seen((d) => d.neighborForgoneChf)),
  };

  // A year of daily bars is ~365 labels in the width of a dozen: thin them to
  // roughly a dozen ticks so they stay readable, and label every month.
  const names = seriesNames(unit, t);
  // One bar across a whole chart looks like a rendering fault; give the
  // overall view a wider but still bounded bar.
  // Scale with how many periods share the width: a fixed 20px left three
  // monthly bars stranded in a 1500px chart, while 168 hourly bars need to be
  // thin. Clamped so a single period doesn't become a slab.
  const barSize =
    granularity === "overall"
      ? 90
      : Math.max(10, Math.min(72, Math.round(880 / Math.max(chartData.length, 1))));

  /**
   * Domains that put zero at the same height on both axes.
   *
   * Left the two to scale independently and the gridlines disagree: the bars'
   * zero sits above the kWh axis's zero, so a charging bar hanging below the
   * axis appears to cross a kWh line that means nothing to it. Nothing else
   * lines up either — a horizontal gridline reads as two different values
   * depending on which axis you follow.
   *
   * Fixed by giving both the same fraction of their range below zero: take
   * whichever needs the most, then extend the other down to match.
   */
  const axisDomains = useMemo(() => {
    const posOf = (d: RevenuePeriod) =>
      Math.max(d.consumption, 0) + Math.max(d.direct, 0) + Math.max(d.battery, 0) + Math.max(d.batteryExport, 0) +
      Math.max(d.neighbor, 0) +
      Math.max(d.rcp, 0);
    const maxLeft = Math.max(0, ...chartData.map(posOf), ...chartData.map((d) => d.compareTotal ?? 0));
    // Both below-zero bars stack downward, so the axis has to clear their sum —
    // and reclaim that space when they are switched off.
    const minLeft = Math.min(
      0,
      ...chartData.map((d) =>
        barUnit(unit) === "chf" && showForgone
          ? d.batteryChargingChf + d.neighborForgoneChf
          : 0,
      ),
    );
    const maxRight = Math.max(
      0,
      ...chartData.map((d) =>
        Math.max(
          unit === "both" ? d.consumptionKwh + d.directKwh + d.batteryKwh + d.batteryExportKwh + d.neighborKwh : 0,
          unit === "both" && d.prevKwh ? ENERGY_FLOWS.reduce((sum, f) => sum + Math.max(d.prevKwh![f], 0), 0) : 0,
          showProduction ? d.producedKwh : 0,
        ),
      ),
    );

    // Fraction of each axis that must sit below zero.
    const share = (min: number, max: number) => (max - min === 0 ? 0 : -min / (max - min));
    const want = Math.max(share(minLeft, maxLeft), 0);
    // Nothing below zero: hand both axes back to recharts, but anchored. Left
    // to "auto" at both ends, an axis carrying only the production line picks
    // a window around the data — 1200 to 2400 kWh — and a curve that merely
    // slopes reads as one that plunges. Revenue and energy both start at
    // nothing, so their axes do too.
    if (want <= 0) return { left: undefined, right: undefined, below: 0 };

    // min such that -min/(max-min) === want  =>  min = -want*max/(1-want)
    const extend = (max: number) => (want >= 1 ? -max : -(want * max) / (1 - want));
    return {
      left: [Math.min(minLeft, extend(maxLeft)), maxLeft] as [number, number],
      right: [extend(maxRight), maxRight] as [number, number],
      // The share of the height below zero, for the rate axis to match.
      below: want,
    };
  }, [chartData, unit, showProduction, showForgone]);

  /**
   * The feed-in rate's axis: the fixed window every rate chart shares (see
   * lib/rateAxis.ts) — 0 to 25 ct. in 5-ct. steps, stretched only as far as
   * the rates reach — so a rate reads at the same height here as on the
   * day's own chart. When the bars hang below zero, the window reaches below
   * zero by the same share, so the two zero lines stay one.
   */
  const rateAxis = useMemo(() => {
    const ticks = rateAxisTicks(chartData.map((d) => d.feedInRate).filter((r): r is number => r != null));
    const low = ticks[0]!;
    const high = ticks[ticks.length - 1]!;
    const below = axisDomains.below ?? 0;
    const aligned = below > 0 && below < 1 && low >= 0 ? -(below * high) / (1 - below) : low;
    return { domain: [Math.min(low, aligned), high] as [number, number], ticks };
  }, [chartData, axisDomains.below]);

  /**
   * Hatched means energy, solid means money — in every mode, not just when the
   * two appear side by side. Keeps the reading consistent when switching.
   */
  const flowFill = (flow: keyof typeof REVENUE_COLORS) =>
    barUnit(unit) === "kwh" ? `url(#kwhHatch-${flow})` : REVENUE_COLORS[flow];
  const flowStroke = (flow: keyof typeof REVENUE_COLORS) =>
    barUnit(unit) === "kwh" ? REVENUE_COLORS[flow] : undefined;

  const tickInterval =
    granularity === "quarter_hourly"
      ? 7 // every 2 hours — 96 bars, a label on each eighth
      : granularity === "hourly"
      ? 2 // every 3rd hour — 168 bars is far too many to label individually
      : granularity === "daily"
        ? Math.max(Math.ceil(chartData.length / 12) - 1, 0)
        : 0;

  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium text-slate-700">
        {t("dash.revenue")}
        <InfoTip
          text={
            t("dash.revenueNote", { unit: t(PERIOD_UNIT[granularity]) }) +
            (unit === "kwh" ? t("dash.revenueKwh") : unit === "both" ? t("dash.revenueBoth") : "") +
            "." +
            (barUnit(unit) === "chf" && showForgone ? t("dash.revenueCharging") : "")
          }
        />
      </h2>

      <div className="rounded-lg border bg-white p-4">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex max-w-full overflow-x-auto rounded-md border border-slate-300 text-sm">
            {(
              [
                ["chf", "CHF"],
                ["both", "CHF + kWh"],
                ["kwh", "kWh"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                onClick={() => setUnit(value)}
                className={`shrink-0 whitespace-nowrap px-3 py-1 ${
                  unit === value ? "bg-slate-900 text-white" : "bg-white text-slate-600 hover:bg-slate-50"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={showProduction}
              onChange={(e) => setShowProduction(e.target.checked)}
            />
            {t("dash.production")}
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={showRate} onChange={(e) => setShowRate(e.target.checked)} />
            {t("dash.feedInPrice")}
          </label>
          {barUnit(unit) === "chf" && (
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={showForgone}
                onChange={(e) => setShowForgone(e.target.checked)}
              />
              {t("dash.showForgone")}
            </label>
          )}
          <span className="ml-auto text-sm text-slate-600">
            {barUnit(unit) === "chf" ? t("dash.totalRevenue") : t("dash.totalEnergy")}{" "}
            <span className="font-semibold text-slate-900">{formatRevenue(total, unit)}</span>
            {comparison && compareTotal != null && (
              <span className="text-slate-500">
                {" · "}
                {comparison.label} {formatRevenue(compareTotal, unit)}
              </span>
            )}
          </span>
        </div>

        <div className="mt-3 h-72 xl:h-[26rem]">
        <ResponsiveContainer width="100%" height="100%">
          {/* stackOffset="sign" is what puts a negative series below the axis
              in the *same* column. The default runs a plain sum, so charging
              was drawn hanging off the top of the positive stack instead. */}
          <ComposedChart data={chartData} barCategoryGap="20%" stackOffset="sign">
            <defs>
              {/* The kWh stack sits beside the CHF one in identical colours,
                  which made the pair unreadable. Hatching it keeps the colour
                  meaning while separating money from energy at a glance. */}
              {(Object.keys(REVENUE_COLORS) as Array<keyof typeof REVENUE_COLORS>).map((flow) => (
                <pattern
                  key={flow}
                  id={`kwhHatch-${flow}`}
                  patternUnits="userSpaceOnUse"
                  width={5}
                  height={5}
                  patternTransform="rotate(45)"
                >
                  <rect width={5} height={5} fill={PALETTE.surface} />
                  <line x1={0} y1={0} x2={0} y2={5} stroke={REVENUE_COLORS[flow]} strokeWidth={3} />
                </pattern>
              ))}
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke={PALETTE.gridline} vertical={false} />
            {/* The line the bars are measured from. Dashed and pale so it
                marks the baseline without competing with the bars. */}
            <ReferenceLine
              yAxisId="bars"
              y={0}
              stroke={PALETTE.baseline}
              strokeWidth={1}
              strokeDasharray="4 3"
            />
            <XAxis dataKey="label" tick={{ fontSize: 11 }} interval={tickInterval} />
            <YAxis
              yAxisId="bars"
              tick={{ fontSize: 11 }}
              tickFormatter={axisTick}
              domain={axisDomains.left ?? [0, "auto"]}
              ticks={ticksThroughZero(axisDomains.left)}
              width={barUnit(unit) === "kwh" ? 56 : 52}
            />
            {(unit === "both" || (showProduction && barUnit(unit) === "chf")) && (
              <YAxis
                yAxisId="kwh"
                orientation="right"
                tick={{ fontSize: 11, fill: PALETTE.axis }}
                tickFormatter={axisTick}
                domain={axisDomains.right ?? [0, "auto"]}
                ticks={ticksThroughZero(axisDomains.right)}
                width={56}
              />
            )}
            {/* The feed-in price on an axis of its own, beside the kWh one when
                both are shown: a price and an energy share no scale. */}
            {hasRate && (
              <YAxis
                yAxisId="rate"
                orientation="right"
                tick={{ fontSize: 11, fill: PALETTE.axis }}
                tickFormatter={(v: number) => formatNumber(v, 2)}
                domain={rateAxis.domain}
                ticks={rateAxis.ticks}
                allowDataOverflow
                width={44}
              />
            )}
            <Tooltip
              content={
                <RevenueTooltip
                  granularity={granularity}
                  unit={unit}
                  showProduction={showProduction}
                  showRate={hasRate}
                  comparisonLabel={comparison?.label}
                />
              }
            />
            <Legend content={<RevenueLegend comparisonLabel={comparison?.label} />} />
            {barUnit(unit) === "chf" && (
              // The foot of the money stack: what the household keeps before
              // any kWh moves at all. No energy behind it, so it is absent
              // from the kWh view entirely.
              <Bar
                yAxisId="bars"
                dataKey="rcp"
                legendType={legendFor.rcp}
                name={names.rcp}
                stackId="revenue"
                fill={REVENUE_COLORS.rcp}
                maxBarSize={barSize}
              />
            )}
            <Bar
              yAxisId="bars"
              dataKey="consumption"
              legendType={legendFor.consumption}
              name={names.consumption}
              stackId="revenue"
              fill={flowFill("consumption")}
              stroke={flowStroke("consumption")}
              strokeWidth={1}
              maxBarSize={barSize}
            />
            <Bar
              yAxisId="bars"
              dataKey="direct"
              legendType={legendFor.direct}
              name={names.direct}
              stackId="revenue"
              fill={flowFill("direct")}
              stroke={flowStroke("direct")}
              strokeWidth={1}
              maxBarSize={barSize}
            />
            {/* The battery's gross contribution, drawn in two parts: what it
                kept, and the slice charging cost takes back. Together they equal
                the gross value, so the stack still sums to total savings — the
                hatching just shows how much of it is not really yours. */}
            <Bar
              yAxisId="bars"
              dataKey="battery"
              legendType={legendFor.battery}
              name={names.battery}
              stackId="revenue"
              fill={flowFill("battery")}
              stroke={flowStroke("battery")}
              strokeWidth={1}
              maxBarSize={barSize}
            />
            {/* The battery's discharge that went on to the grid, above what
                the house used of it: the evening sale at the peak price,
                apart from running the house at night. */}
            <Bar
              yAxisId="bars"
              dataKey="batteryExport"
              legendType={legendFor.batteryExport}
              name={names.batteryExport}
              stackId="revenue"
              fill={flowFill("batteryExport")}
              stroke={flowStroke("batteryExport")}
              strokeWidth={1}
              maxBarSize={barSize}
            />
            <Bar
              yAxisId="bars"
              dataKey="neighbor"
              legendType={legendFor.neighbor}
              name={names.neighbor}
              stackId="revenue"
              fill={flowFill("neighbor")}
              stroke={flowStroke("neighbor")}
              strokeWidth={1}
              maxBarSize={barSize}
              radius={[4, 4, 0, 0]}
            />
            {/* The comparison period beside each period's stack, split the same
                ways: the flows' own colours, paler, outlined in the grey IBCS
                gives a previous period — a reference that can still be read
                flow by flow. Kept out of the legend but for one entry. */}
            {comparison &&
              (barUnit(unit) === "chf" ? STACK_FLOWS : ENERGY_FLOWS).map((flow, i, all) => (
                <Bar
                  key={`prev-${flow}`}
                  yAxisId="bars"
                  dataKey={`prev.${flow}`}
                  name={`${comparison.label} · ${names[flow]}`}
                  stackId="previous"
                  fill={flowFill(flow)}
                  fillOpacity={PREV_FILL_OPACITY}
                  stroke={PALETTE.previous}
                  strokeWidth={1}
                  maxBarSize={barSize}
                  legendType="none"
                  radius={i === all.length - 1 ? [4, 4, 0, 0] : undefined}
                />
              ))}
            {barUnit(unit) === "chf" && showForgone && (
              <Bar
                yAxisId="bars"
                shape={OutlinedBar}
                dataKey="batteryChargingChf"
                legendType={legendFor.batteryCharging}
                name={t("dash.chargingCostSeries")}
                stackId="revenue"
                // Outlined, not filled. These two are not revenue given up out
                // of the total above — the total does not subtract them — they
                // are what the same energy would have earned taking the other
                // route, shown so the battery's and the participants' real
                // gain can be read off the chart. A hollow bar says "memo"
                // where a solid one would say "deduction".
                fill={BATTERY_CHARGING_COLOR}
                fillOpacity={0}
                stroke={BATTERY_CHARGING_COLOR}
                strokeWidth={2}
                maxBarSize={barSize}
              />
            )}
            {barUnit(unit) === "chf" && showForgone && (
              <Bar
                yAxisId="bars"
                shape={OutlinedBar}
                dataKey="neighborForgoneChf"
                legendType={legendFor.neighborForgone}
                name={t("dash.neighborForgone")}
                stackId="revenue"
                // Hollow for the same reason as the charging bar above.
                fill={NEIGHBOR_FORGONE_COLOR}
                fillOpacity={0}
                stroke={NEIGHBOR_FORGONE_COLOR}
                strokeWidth={2}
                maxBarSize={barSize}
                // The foot of the below-zero stack, so this is where the
                // rounded data-end belongs. Recharts applies the radius in the
                // bar's own frame, which a negative value flips, so the array
                // is upside down relative to what lands on screen.
                radius={[4, 4, 0, 0]}
              />
            )}
            {unit === "both" &&
              // Its own column on its own axis, split the same four ways as the
              // money bar. Same colours on purpose, so a segment can be read
              // across from one bar to the other; they are kept out of the
              // legend because the money bar already names them.
              (["consumption", "direct", "battery", "batteryExport", "neighbor"] as const).map((flow, i, all) => (
                <Bar
                  key={flow}
                  yAxisId="kwh"
                  dataKey={`${flow}Kwh`}
                  name={`${names[flow]} (kWh)`}
                  stackId="energy"
                  fill={`url(#kwhHatch-${flow})`}
                  stroke={REVENUE_COLORS[flow]}
                  strokeWidth={1}
                  maxBarSize={barSize}
                  legendType="none"
                  radius={i === all.length - 1 ? [4, 4, 0, 0] : undefined}
                />
              ))}
            {unit === "both" &&
              comparison &&
              // The comparison's energy beside this period's, as its money
              // stands beside the money bar.
              ENERGY_FLOWS.map((flow, i, all) => (
                <Bar
                  key={`prevKwh-${flow}`}
                  yAxisId="kwh"
                  dataKey={`prevKwh.${flow}`}
                  name={`${comparison.label} · ${names[flow]} (kWh)`}
                  stackId="previousEnergy"
                  fill={`url(#kwhHatch-${flow})`}
                  fillOpacity={PREV_FILL_OPACITY}
                  stroke={PALETTE.previous}
                  strokeWidth={1}
                  maxBarSize={barSize}
                  legendType="none"
                  radius={i === all.length - 1 ? [4, 4, 0, 0] : undefined}
                />
              ))}
            {hasRate && (
              <Line
                yAxisId="rate"
                type={granularity === "quarter_hourly" ? "stepAfter" : "monotone"}
                dataKey="feedInRate"
                name={granularity === "quarter_hourly" ? t("dash.feedInPrice") : t("dash.feedInPriceRealised")}
                stroke={PALETTE.ink}
                strokeWidth={1.5}
                strokeDasharray="5 3"
                dot={false}
                connectNulls={false}
                isAnimationActive={false}
              />
            )}
            {showProduction && (
              // Gross PV yield. When the bars are already kWh it shares their
              // axis — same unit, so a second scale would be misleading.
              <Line
                yAxisId={barUnit(unit) === "kwh" ? "bars" : "kwh"}
                type="monotone"
                dataKey="producedKwh"
                name={t("dash.productionSeries")}
                stroke={PALETTE.ink}
                strokeWidth={2}
                dot={false}
              />
            )}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </div>
    </section>
  );
}

function PaybackCard({
  label,
  years,
  breakeven,
}: {
  label: string;
  years?: number | null;
  breakeven?: string | null;
}) {
  const t = useT();
  return (
    <div className="rounded-lg border bg-white p-4">
      <p className="text-xs font-medium text-slate-500">{label}</p>
      <p className="mt-1 text-lg font-semibold text-slate-900">
        {years != null ? t("dash.years", { value: formatNumber(years, 1) }) : "—"}
      </p>
      <p className="mt-1 text-xs text-slate-500">
        {t("dash.breakeven", { date: breakeven ?? t("dash.notReached") })}
      </p>
    </div>
  );
}
