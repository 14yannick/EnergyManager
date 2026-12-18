import { describe, expect, it } from "vitest";
import { splitBatteryCharge, splitInverterOutput } from "./split.js";

describe("splitInverterOutput", () => {
  it("attributes nothing to PV at night, however much AC the inverter put out", () => {
    // Real 23:00 interval: the inverter reported 0.41 kWh with the sun down.
    const r = splitInverterOutput({
      inverterAcKwh: 0.41,
      pvDcKwh: 0,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0.51,
    });
    expect(r.productionKwh).toBe(0);
    expect(r.batteryDischargeAcKwh).toBeCloseTo(0.41, 10);
  });

  it("attributes everything to PV when the battery is idle", () => {
    const r = splitInverterOutput({
      inverterAcKwh: 8.91,
      pvDcKwh: 10.73,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0,
    });
    expect(r.productionKwh).toBeCloseTo(8.91, 10);
    expect(r.batteryDischargeAcKwh).toBe(0);
  });

  it("splits proportionally when both supply at once", () => {
    // Both sources well clear of the discharge ceiling, so the proportion
    // stands as computed.
    const r = splitInverterOutput({
      inverterAcKwh: 1.0,
      pvDcKwh: 0.6,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0.6,
    });
    expect(r.productionKwh).toBeCloseTo(0.5, 10);
    expect(r.batteryDischargeAcKwh).toBeCloseTo(0.5, 10);
  });

  it("caps a dusk hour at the energy the battery actually discharged", () => {
    // Real 15:00 interval. Proportionally the battery would take 2.11 x 0.09/0.75
    // = 0.25 kWh of AC, from 0.09 kWh of DC. The ceiling gives the excess to PV.
    const r = splitInverterOutput({
      inverterAcKwh: 2.11,
      pvDcKwh: 0.66,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0.09,
    });
    expect(r.batteryDischargeAcKwh).toBeCloseTo(0.09, 10);
    expect(r.productionKwh).toBeCloseTo(2.02, 10);
  });

  it("always sums back to the measured AC output", () => {
    for (const c of [
      { inverterAcKwh: 0.41, pvDcKwh: 0, batteryChargeKwh: 0, batteryDischargeKwh: 0.51 },
      { inverterAcKwh: 4.27, pvDcKwh: 9.18, batteryChargeKwh: 5.76, batteryDischargeKwh: 0 },
      { inverterAcKwh: 2.11, pvDcKwh: 0.66, batteryChargeKwh: 0, batteryDischargeKwh: 0.09 },
      { inverterAcKwh: 0.24, pvDcKwh: 1.06, batteryChargeKwh: 0, batteryDischargeKwh: 0.33 },
    ]) {
      const r = splitInverterOutput(c);
      expect(r.productionKwh + r.batteryDischargeAcKwh).toBeCloseTo(c.inverterAcKwh, 10);
    }
  });

  it("excludes PV that went into the battery, so it is not counted twice", () => {
    // 11:00: panels made 9.18 but 5.76 of it went straight to storage.
    const r = splitInverterOutput({
      inverterAcKwh: 4.27,
      pvDcKwh: 9.18,
      batteryChargeKwh: 5.76,
      batteryDischargeKwh: 0,
    });
    // All AC output is still PV — the charged energy simply never reached the
    // inverter, rather than belonging to the battery.
    expect(r.productionKwh).toBeCloseTo(4.27, 10);
  });

  it("treats charging that exceeds production as no PV offered, not negative", () => {
    const r = splitInverterOutput({
      inverterAcKwh: 0.5,
      pvDcKwh: 1,
      batteryChargeKwh: 3,
      batteryDischargeKwh: 0.6,
    });
    expect(r.productionKwh).toBe(0);
    expect(r.batteryDischargeAcKwh).toBeCloseTo(0.5, 10);
  });

  it("attributes nothing when neither source supplied anything", () => {
    const r = splitInverterOutput({
      inverterAcKwh: 0.02,
      pvDcKwh: 0,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0,
    });
    expect(r.productionKwh).toBe(0);
    expect(r.batteryDischargeAcKwh).toBe(0);
  });
});

describe("splitInverterOutput — the battery cannot out-deliver what it discharged", () => {
  it("credits the excess to PV when the proportional share would breach the ceiling", () => {
    // A winter hour: the battery is charged from the grid, so `pvDc - charge`
    // is zero, yet the panels are still feeding the inverter within that hour.
    const r = splitInverterOutput({
      inverterAcKwh: 1.5,
      pvDcKwh: 0.4,
      batteryChargeKwh: 0.9,
      batteryDischargeKwh: 0.2,
    });
    expect(r.batteryDischargeAcKwh).toBeCloseTo(0.2, 10);
    expect(r.productionKwh).toBeCloseTo(1.3, 10);
    expect(r.productionKwh + r.batteryDischargeAcKwh).toBeCloseTo(1.5, 10);
  });

  it("leaves a normal split untouched", () => {
    const r = splitInverterOutput({
      inverterAcKwh: 0.41,
      pvDcKwh: 0,
      batteryChargeKwh: 0,
      batteryDischargeKwh: 0.51,
    });
    expect(r.batteryDischargeAcKwh).toBeCloseTo(0.41, 10);
    expect(r.productionKwh).toBe(0);
  });
});

describe("splitBatteryCharge", () => {
  it("puts a night trickle on the grid, not on the panels", () => {
    // 2026-12-18 01:00: no sun, 0.09 kWh into the battery, 2.42 kWh imported.
    const r = splitBatteryCharge({ batteryChargeKwh: 0.09, pvDcKwh: 0, importKwh: 2.42 });
    expect(r.solarKwh).toBe(0);
    expect(r.gridKwh).toBeCloseTo(0.09, 12);
  });

  it("leaves a sunny hour's charge with the panels", () => {
    const r = splitBatteryCharge({ batteryChargeKwh: 4.5, pvDcKwh: 8.9, importKwh: 0.4 });
    expect(r.solarKwh).toBe(4.5);
    expect(r.gridKwh).toBe(0);
  });

  it("never calls more grid charge than the meter imported", () => {
    // Counters ticking at different moments: charge a little above PV DC in
    // an hour that exported. Nothing was drawn, so nothing is grid.
    const exported = splitBatteryCharge({ batteryChargeKwh: 2.2, pvDcKwh: 2.0, importKwh: 0 });
    expect(exported).toEqual({ solarKwh: 2.2, gridKwh: 0 });
    const someImport = splitBatteryCharge({ batteryChargeKwh: 1.0, pvDcKwh: 0.2, importKwh: 0.3 });
    expect(someImport.gridKwh).toBeCloseTo(0.3, 12);
    expect(someImport.solarKwh).toBeCloseTo(0.7, 12);
  });

  it("cannot tell the sources apart without a PV figure", () => {
    expect(splitBatteryCharge({ batteryChargeKwh: 0.5, pvDcKwh: null, importKwh: 3 })).toEqual({ solarKwh: 0.5, gridKwh: 0 });
  });

  it.each([
    { batteryChargeKwh: 0.09, pvDcKwh: 0, importKwh: 2.42 },
    { batteryChargeKwh: 4.5, pvDcKwh: 8.9, importKwh: 0.4 },
    { batteryChargeKwh: 1.0, pvDcKwh: 0.2, importKwh: 0.3 },
    { batteryChargeKwh: 0, pvDcKwh: 0, importKwh: 1 },
  ])("splits the charge exactly, never negative (%o)", (input) => {
    const r = splitBatteryCharge(input);
    expect(r.solarKwh + r.gridKwh).toBeCloseTo(input.batteryChargeKwh, 12);
    expect(r.solarKwh).toBeGreaterThanOrEqual(0);
    expect(r.gridKwh).toBeGreaterThanOrEqual(0);
  });
});
