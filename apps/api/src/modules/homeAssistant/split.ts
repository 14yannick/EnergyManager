/**
 * Separating PV from battery discharge in the inverter's AC output.
 *
 * The inverter reports a single AC yield figure covering both sources: energy
 * from the panels and energy coming back out of the battery. Attributing all
 * of it to "production" makes the app report solar generation at midnight, and
 * then counts the same kWh twice — once as direct use, once as the battery.
 *
 * The battery's own counters are DC and can't simply be subtracted from an AC
 * figure. Worse, the conversion is strongly load-dependent: measured over 262
 * true night hours on this system only 74.6% of discharged DC reached the AC
 * bus, because the inverter's own standby draw dominates at 0.2-0.5 kW, while
 * at midday it is nearer 95%. No single efficiency constant works.
 *
 * So instead of converting anything, split the *measured* AC total in
 * proportion to the DC each source supplied. Losses and self-consumption are
 * already excluded, because they never reached the AC bus. The DC values are
 * used only as a ratio, so their unit cancels. Both sources feed the same
 * inverter at the same load point in a given interval, so they convert alike —
 * which is what makes the proportion the right shape.
 *
 * Verified against the household meter for 2026-09-13: reconstructing
 * consumption from the split gives 9.56 kWh against a metered 9.55, with every
 * night hour attributing exactly 0.00 to PV.
 */
export interface SplitInput {
  /** Inverter AC output for the interval — the quantity actually being split. */
  inverterAcKwh: number;
  /** Raw DC yield of the panels. */
  pvDcKwh: number;
  /** DC into the battery. Subtracted from PV: it never reached the inverter. */
  batteryChargeKwh: number;
  /** DC out of the battery. */
  batteryDischargeKwh: number;
}

export interface SplitResult {
  /** PV's share of the AC output. Zero whenever the panels supplied nothing. */
  productionKwh: number;
  /** The battery's share. Together these sum to `inverterAcKwh` exactly. */
  batteryDischargeAcKwh: number;
}

export function splitInverterOutput(input: SplitInput): SplitResult {
  const { inverterAcKwh, pvDcKwh, batteryChargeKwh, batteryDischargeKwh } = input;

  // What each source actually offered the inverter. PV that went into the
  // battery is excluded here and returns later as discharge, so no kWh is
  // counted on both sides.
  const pvShare = Math.max(pvDcKwh - batteryChargeKwh, 0);
  const batteryShare = Math.max(batteryDischargeKwh, 0);
  const total = pvShare + batteryShare;

  // Nothing was supplied, so nothing can be attributed. This is the honest
  // answer for an interval with no sun and no discharge; any AC output in it
  // is measurement noise rather than energy from a known source.
  if (total <= 0) return { productionKwh: 0, batteryDischargeAcKwh: 0 };

  let productionKwh = (inverterAcKwh * pvShare) / total;

  // Physical ceiling: the battery cannot deliver more AC than the DC it gave
  // up, since conversion only loses energy. Without it, winter hours breach
  // the bound: whenever charge exceeds PV DC within an hour, `pvDc - charge`
  // clamps to zero while the panels are still feeding the inverter, and the
  // whole hour's output is credited to the battery. Over February 2026 that
  // attributed 185 kWh across 167 hours to a battery that had discharged less
  // than that — an impossible 105% conversion. Anything above the ceiling can
  // only have come from the panels.
  //
  // An earlier version of this note blamed grid charging for those hours.
  // The import meter says otherwise: over Feb–Sep 2026 the battery took at
  // most 0.3 kWh from the grid at night, and the hours where charge exceeds
  // PV DC coincide with the meter importing 2.6 kWh in total — a third of
  // them while *exporting*. What breaches the bound is the PV and battery
  // counters ticking at different moments inside the hour, not energy from
  // the grid. The clamp is right either way; the diagnosis was not.
  const batteryCeiling = batteryShare;
  if (inverterAcKwh - productionKwh > batteryCeiling) {
    productionKwh = inverterAcKwh - batteryCeiling;
  }

  // Derived by subtraction rather than its own ratio, so the two always sum to
  // the measured total regardless of floating-point rounding.
  return { productionKwh, batteryDischargeAcKwh: inverterAcKwh - productionKwh };
}

/**
 * Where the battery's charge came from in one hour: the panels, or the grid.
 *
 * On this hybrid system the panels charge the battery on the DC side, so that
 * charge never appears as AC production — "what the plant made" is therefore
 * production plus battery charge. That only holds for charge the panels
 * supplied. In winter the battery also takes a trickle from the grid at night
 * (0.48 kWh on 2026-12-18, with the sun down) to keep itself at its floor, and
 * counting that as made shows solar production at midnight.
 *
 * The grid can only have supplied charge the panels could not: whatever
 * exceeds the hour's PV DC. And only as much as the producer's meter actually
 * imported that hour — which is what keeps the counters' ticking at different
 * moments inside a sunny hour (see splitInverterOutput) from being mistaken
 * for grid charge: in an hour that exported, nothing was drawn to charge with.
 * Hourly, because `pv_dc` only exists hourly. Without a PV figure for the hour
 * nothing can be told apart, and the charge stays the panels', as before.
 */
export interface ChargeSourceInput {
  /** DC into the battery over the hour. */
  batteryChargeKwh: number;
  /** The panels' DC yield over the hour; null when Home Assistant has none. */
  pvDcKwh: number | null;
  /** What the producer's meter drew from the grid over the hour. */
  importKwh: number;
}

export interface ChargeSourceResult {
  /** Charge the panels supplied — the part that belongs to what the plant made. */
  solarKwh: number;
  /** Charge drawn from the grid. Together they sum to the charge. */
  gridKwh: number;
}

export function splitBatteryCharge(input: ChargeSourceInput): ChargeSourceResult {
  const charge = Math.max(input.batteryChargeKwh, 0);
  if (input.pvDcKwh == null) return { solarKwh: charge, gridKwh: 0 };
  const beyondPv = Math.max(charge - Math.max(input.pvDcKwh, 0), 0);
  const gridKwh = Math.min(beyondPv, Math.max(input.importKwh, 0));
  return { solarKwh: charge - gridKwh, gridKwh };
}
