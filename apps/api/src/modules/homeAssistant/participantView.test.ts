import { describe, expect, it } from "vitest";
import type { LiveEnergyView } from "@energy-manager/shared";
import { forParticipant } from "./participantView.js";

const view: LiveEnergyView = {
  today: {
    day: "2026-12-24",
    currentHour: 12,
    actual: [{ hour: 10, kwh: 2 }, { hour: 11, kwh: 3 }],
    forecast: [{ hour: 12, kwh: 1 }],
    batteryCharge: [{ hour: 10, kwh: 0.5 }, { hour: 11, kwh: 0 }],
    exportedLocal: [{ hour: 10, kwh: 1 }, { hour: 11, kwh: 2 }],
    power: [{ ts: "2026-12-24T09:00:00Z", pvW: 2000, exportW: 900, loadW: 1100, vzevDrawW: 300 }],
  },
  tomorrow: null,
  at: "2026-12-24T11:00:00Z",
  exportW: 900,
  importW: 12,
  pvW: 2000,
  batteryChargeW: 400,
  batteryDischargeW: 0,
  batterySocPct: 55,
  loadW: 1100,
  sun: null,
  pvReferenceW: 5000,
  forecastTodayKwh: 9,
  forecastRemainingKwh: 1,
  forecastTomorrowKwh: 8,
  configured: true,
};

describe("forParticipant", () => {
  const seen = forParticipant(view);

  it("takes out how the producer's household runs", () => {
    expect(seen).toMatchObject({
      importW: null, loadW: null, batteryChargeW: null, batteryDischargeW: null, batterySocPct: null,
    });
    expect(seen.today!.power.every((s) => s.loadW === null)).toBe(true);
    expect(seen.today!.batteryCharge).toEqual([]);
  });

  it("keeps what the plants make and send out, the battery's charge still counted as made", () => {
    expect(seen).toMatchObject({ pvW: 2000, exportW: 900, forecastTodayKwh: 9 });
    expect(seen.today!.actual).toEqual([{ hour: 10, kwh: 2.5 }, { hour: 11, kwh: 3 }]);
    expect(seen.today!.exportedLocal).toEqual(view.today!.exportedLocal);
    expect(seen.today!.power[0]).toMatchObject({ pvW: 2000, exportW: 900, vzevDrawW: 300 });
  });

  it("leaves the view it was given alone", () => {
    expect(view.today!.power[0]!.loadW).toBe(1100);
  });
});
