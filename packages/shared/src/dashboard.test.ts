import { describe, expect, it } from "vitest";
import {
  DASHBOARD_ROLES,
  DASHBOARD_TILES,
  DEFAULT_DASHBOARD_PREFERENCES as NO_PREFS,
  DEFAULT_DASHBOARD_SETTINGS as DEFAULTS,
  TILE_IDS,
  dashboardRolesOf,
  dashboardSettingsSchema,
  layoutFor,
  orderTiles,
  reorderWithin,
  roleHasTile,
  tileLocked,
  tilesForRoles,
  type DashboardSettings,
} from "./dashboard.js";

const producerOnly = TILE_IDS.filter((id) => DASHBOARD_TILES[id].producerOnly);
const party = (role: "rcp_party" | "rcp_admin" | "rcp_admin_only" | "viewer", feedIn = false) => ({
  role, feedIn, detailedRevenue: false, detailedLiveView: false,
});

describe("who may see a tile", () => {
  it("never gives a plain member a producer's tile, even if the stored settings say so", () => {
    const forced: DashboardSettings = {
      tiles: { member: Object.fromEntries(producerOnly.map((id) => [id, true])) },
      order: [],
    };
    expect(producerOnly.length).toBeGreaterThan(0);
    for (const id of tilesForRoles(forced, ["member"])) expect(producerOnly).not.toContain(id);
  });

  it("refuses to save such a tick, and an unknown tile", () => {
    expect(dashboardSettingsSchema.safeParse({ tiles: { member: { "plant.gain": true } }, order: [] }).success).toBe(false);
    expect(dashboardSettingsSchema.safeParse({ tiles: { admin: { nope: true } }, order: [] }).success).toBe(false);
    expect(dashboardSettingsSchema.safeParse({ tiles: {}, order: ["nope"] }).success).toBe(false);
    expect(dashboardSettingsSchema.safeParse({ tiles: { member: { "live.flow": false }, producer: { "plant.gain": true } }, order: ["live.flow"] }).success).toBe(true);
  });

  it("combines roles: a tile is shown if any one of them allows it", () => {
    const s: DashboardSettings = { tiles: { admin: { "plant.gain": false }, producer: { "live.flow": false } }, order: [] };
    expect(tilesForRoles(s, ["admin"])).not.toContain("plant.gain");
    const both = tilesForRoles(s, ["producer", "admin"]);
    expect(both).toContain("plant.gain");
    expect(both).toContain("live.flow");
    for (const id of TILE_IDS) {
      expect(both.includes(id)).toBe(roleHasTile(s, "producer", id) || roleHasTile(s, "admin", id));
    }
  });

  it("starts with everything a role may have", () => {
    for (const role of DASHBOARD_ROLES) {
      expect(tilesForRoles(DEFAULTS, [role])).toEqual(TILE_IDS.filter((id) => !tileLocked(id, role)));
    }
  });
});

describe("dashboardRolesOf", () => {
  it("holds several at once", () => {
    expect(dashboardRolesOf("admin", party("rcp_admin", true))).toEqual(["member", "producer", "admin"]);
    expect(dashboardRolesOf("participant", party("rcp_party", true))).toEqual(["member", "producer"]);
    expect(dashboardRolesOf("participant", null)).toEqual(["member"]);
    expect(dashboardRolesOf("admin", party("rcp_admin_only"))).toEqual(["admin"]);
    expect(dashboardRolesOf("viewer", party("viewer"))).toEqual(["viewer"]);
  });
});

describe("layoutFor", () => {
  const all = ["member", "producer", "admin"] as const;

  it("puts every allowed tile in exactly one place", () => {
    const l = layoutFor(DEFAULTS, all, {
      favourites: ["plant.gain", "live.flow"], hidden: ["live.today", "sales.chart"], order: ["live.dayCurve", "live.power"],
    });
    const places = [...l.favourites, ...l.now, ...l.period, ...l.hidden];
    expect([...places].sort()).toEqual([...TILE_IDS].sort());
    expect(l.favourites).toEqual(["plant.gain", "live.flow"]);
    expect(l.now.slice(0, 2)).toEqual(["live.dayCurve", "live.power"]);
    expect(l.now.every((id) => DASHBOARD_TILES[id].zone === "now")).toBe(true);
    expect(l.period.every((id) => DASHBOARD_TILES[id].zone === "period")).toBe(true);
  });

  it("cannot be used to reach a tile the roles do not allow", () => {
    const l = layoutFor(DEFAULTS, ["member"], { favourites: ["plant.gain"], hidden: ["plant.produced"], order: ["plant.exported"] });
    for (const id of [...l.favourites, ...l.now, ...l.period, ...l.hidden]) expect(producerOnly).not.toContain(id);
  });

  it("follows the site's order until the person sets their own", () => {
    const s: DashboardSettings = { tiles: {}, order: ["live.money", "live.power"] };
    const { now } = layoutFor(s, all, NO_PREFS);
    expect(now[0]).toBe("live.money");
    expect(now.indexOf("live.money")).toBeLessThan(now.indexOf("live.power"));
    const own = layoutFor(s, all, { ...NO_PREFS, order: ["live.power", "live.money"] }).now;
    expect(own.indexOf("live.power")).toBeLessThan(own.indexOf("live.money"));
  });
});

describe("reorderWithin", () => {
  it("moves only the tiles it is given, among their own places", () => {
    const now = TILE_IDS.filter((id) => DASHBOARD_TILES[id].zone === "now");
    const out = reorderWithin(TILE_IDS, [...now].reverse());
    expect(out.filter((id) => now.includes(id))).toEqual([...now].reverse());
    TILE_IDS.forEach((id, i) => {
      if (!now.includes(id)) expect(out[i]).toBe(id);
    });
  });
});

describe("orderTiles", () => {
  it("keeps every tile once, and slots an unknown newcomer in after its neighbour", () => {
    // A layout saved before live.today existed, with the first two swapped.
    const saved = TILE_IDS.filter((id) => id !== "live.today").reverse();
    const out = orderTiles(TILE_IDS, saved);
    expect([...out].sort()).toEqual([...TILE_IDS].sort());
    expect(out[out.indexOf("live.power") + 1]).toBe("live.today");
    expect(out.filter((id) => id !== "live.today")).toEqual(saved);
  });

  it("changes nothing without a saved order", () => {
    expect(orderTiles(TILE_IDS, [])).toEqual(TILE_IDS);
  });
});
