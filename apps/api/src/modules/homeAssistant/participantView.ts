import type { LiveEnergyView } from "@energy-manager/shared";

/**
 * The live view as a participant may have it.
 *
 * What the plants make and send out is the vZEV's business; how the
 * producer's household runs is not: what their house consumes, now and
 * through the day, what it draws from the grid, and what their battery does.
 * The web app leaves those out of a participant's page, but a figure that
 * reaches their browser is theirs to read, so it is taken out here.
 *
 * The battery's charge stays in the day's production, where it belongs — the
 * panels made it — without being told apart from the rest.
 */
export function forParticipant(view: LiveEnergyView): LiveEnergyView {
  const today = view.today;
  const charge = new Map((today?.batteryCharge ?? []).map((h) => [h.hour, h.kwh]));
  return {
    ...view,
    importW: null,
    loadW: null,
    batteryChargeW: null,
    batteryDischargeW: null,
    batterySocPct: null,
    today: today && {
      ...today,
      actual: today.actual.map((h) => ({ hour: h.hour, kwh: Number((h.kwh + (charge.get(h.hour) ?? 0)).toFixed(3)) })),
      batteryCharge: [],
      power: today.power.map((s) => ({ ...s, loadW: null })),
    },
  };
}
