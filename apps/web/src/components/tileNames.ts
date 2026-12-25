import type { DashboardRole, TileId } from "@energy-manager/shared";
import type { MessageKey } from "../i18n/context";

/** What a tile is called where it is only listed: its own heading, unless that says too little out of context. */
export const TILE_NAME: Record<TileId, MessageKey> = {
  "live.power": "party.live.pv",
  "live.today": "party.live.madeToday",
  "live.consumption": "party.live.drawing",
  "live.money": "tiles.name.money",
  "live.flow": "flow.liveTitle",
  "live.dayCurve": "tiles.name.dayCurve",
  "plant.gain": "dash.withBatteryTotal",
  "plant.produced": "dash.produced",
  "plant.exported": "dash.exported",
  "plant.soldPrice": "dash.soldPrice",
  "plant.gainPerKwh": "dash.gainPerKwh",
  "plant.revenueChart": "dash.revenue",
  "consumption.saved": "party.kpi.saved",
  "consumption.total": "party.kpi.total",
  "consumption.localShare": "party.kpi.localShare",
  "consumption.exportShare": "party.kpi.exportShare",
  "consumption.cost": "party.kpi.cost",
  "consumption.gridBalance": "party.kpi.gridBalance",
  "consumption.chart": "party.chart.title",
  "sales.netEarning": "dash.netEarning",
  "sales.openInvoices": "dash.openInvoices",
  "sales.chart": "dash.neighbours",
  "plant.energyFlow": "dash.energyFlow",
  "payback.noBatteryGain": "dash.noBatteryTotal",
  "payback.batteryRevenue": "dash.batteryRevenue",
  "payback.withBattery": "dash.paybackWithBattery",
  "payback.noBattery": "dash.paybackNoBattery",
  "payback.batteryOnly": "dash.paybackBatteryOnly",
};

export const ROLE_NAME: Record<DashboardRole, MessageKey> = {
  member: "tiles.role.member",
  producer: "tiles.role.producer",
  admin: "tiles.role.admin",
  viewer: "tiles.role.viewer",
};
