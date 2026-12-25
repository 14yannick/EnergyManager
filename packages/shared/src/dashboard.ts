import { z } from "zod";
import { effectiveSensorProfile, isVzevMember, type PartySensorProfile } from "./partySensors.js";
import type { Role } from "./types.js";

/**
 * The dashboard as a list of tiles: which exist, which role may see which,
 * and how a person's own choices are laid over that. Pure, and shared, so
 * the settings page, the dashboard and the API all apply the same rules.
 */

/**
 * What a person is, for the dashboard. Not exclusive: whoever runs the app
 * usually lives in the vZEV too, and may have the plant, so a person holds a
 * set of these and sees every tile that any of them allows.
 */
export const DASHBOARD_ROLES = ["member", "producer", "admin", "viewer"] as const;
export type DashboardRole = (typeof DASHBOARD_ROLES)[number];

/**
 * The two halves of the dashboard: true right now, or over the selected
 * period. A tile belongs to one of them for good — the period selector moves
 * only the second. A person may lift any tile out of either into their
 * favourites, above both.
 */
export type TileZone = "now" | "period";

/** How much of the five-column row a tile takes on a wide screen. */
export type TileSize = "figure" | "narrow" | "wide" | "full";

interface TileSpec {
  zone: TileZone;
  size: TileSize;
  /**
   * The plant's own finances, or everybody's sales: never a plain member's.
   * Not a default that can be switched — the API refuses a participant the
   * data as well.
   */
  producerOnly?: true;
}

/** In the order a dashboard shows them until somebody arranges it differently. */
const TILES = {
  "live.power": { zone: "now", size: "figure" },
  "live.today": { zone: "now", size: "figure" },
  "live.consumption": { zone: "now", size: "figure" },
  "live.money": { zone: "now", size: "figure" },
  "live.flow": { zone: "now", size: "narrow" },
  "live.dayCurve": { zone: "now", size: "wide" },

  "plant.gain": { zone: "period", size: "figure", producerOnly: true },
  "plant.produced": { zone: "period", size: "figure", producerOnly: true },
  "plant.exported": { zone: "period", size: "figure", producerOnly: true },
  "plant.soldPrice": { zone: "period", size: "figure", producerOnly: true },
  "plant.gainPerKwh": { zone: "period", size: "figure", producerOnly: true },
  "plant.revenueChart": { zone: "period", size: "full", producerOnly: true },

  "consumption.saved": { zone: "period", size: "figure" },
  "consumption.total": { zone: "period", size: "figure" },
  "consumption.localShare": { zone: "period", size: "figure" },
  "consumption.exportShare": { zone: "period", size: "figure", producerOnly: true },
  "consumption.cost": { zone: "period", size: "figure" },
  "consumption.gridBalance": { zone: "period", size: "figure", producerOnly: true },
  "consumption.chart": { zone: "period", size: "full" },

  "sales.netEarning": { zone: "period", size: "figure", producerOnly: true },
  "sales.openInvoices": { zone: "period", size: "figure", producerOnly: true },
  "sales.chart": { zone: "period", size: "full", producerOnly: true },

  "plant.energyFlow": { zone: "period", size: "full", producerOnly: true },

  "payback.noBatteryGain": { zone: "period", size: "figure", producerOnly: true },
  "payback.batteryRevenue": { zone: "period", size: "figure", producerOnly: true },
  "payback.withBattery": { zone: "period", size: "figure", producerOnly: true },
  "payback.noBattery": { zone: "period", size: "figure", producerOnly: true },
  "payback.batteryOnly": { zone: "period", size: "figure", producerOnly: true },
} as const satisfies Record<string, TileSpec>;

export type TileId = keyof typeof TILES;
export const DASHBOARD_TILES: Readonly<Record<TileId, TileSpec>> = TILES;
export const TILE_IDS = Object.keys(TILES) as TileId[];

export const isTileId = (id: string): id is TileId => Object.hasOwn(TILES, id);

/** A tile a role can never be given, whatever the settings say. */
export function tileLocked(tile: TileId, role: DashboardRole): boolean {
  return role === "member" && DASHBOARD_TILES[tile].producerOnly === true;
}

/**
 * A site's own say over its dashboards. Only departures are kept: a role's
 * tile that was never touched follows the default, so a tile added to the
 * app later appears without anybody editing this.
 */
export interface DashboardSettings {
  /** Role, then tile: whether it is shown, where that differs from the default. */
  tiles: Partial<Record<DashboardRole, Partial<Record<TileId, boolean>>>>;
  /** The order dashboards start from; tiles missing from it follow the catalogue's. */
  order: TileId[];
}

export const DEFAULT_DASHBOARD_SETTINGS: DashboardSettings = { tiles: {}, order: [] };

/** Everything a role may have, it has — until an admin unticks it. */
export function roleHasTile(settings: DashboardSettings, role: DashboardRole, tile: TileId): boolean {
  if (tileLocked(tile, role)) return false;
  return settings.tiles[role]?.[tile] ?? true;
}

/** Every tile that any of the roles allows, in the site's order. */
export function tilesForRoles(settings: DashboardSettings, roles: readonly DashboardRole[]): TileId[] {
  return orderTiles(TILE_IDS, settings.order).filter((tile) => roles.some((role) => roleHasTile(settings, role, tile)));
}

/**
 * The roles behind a person: what they may do in the app, and what their own
 * household is to the vZEV. `party` is theirs, not whichever they look at.
 */
export function dashboardRolesOf(role: Role, party: PartySensorProfile | null | undefined): DashboardRole[] {
  const roles: DashboardRole[] = [];
  if (role === "participant" || (party && isVzevMember(party.role))) roles.push("member");
  if (party && effectiveSensorProfile(party).feedIn) roles.push("producer");
  if (role === "admin") roles.push("admin");
  if (role === "viewer") roles.push("viewer");
  return roles;
}

/** One person's own dashboard, laid over what their roles allow. */
export interface DashboardPreferences {
  /** Lifted to the top, in this order. */
  favourites: TileId[];
  hidden: TileId[];
  /** Their order; tiles missing from it follow the site's. */
  order: TileId[];
  /** The day chart's lines switched off in its legend; absent until they first touch it. */
  hiddenSeries?: string[];
}

export const DEFAULT_DASHBOARD_PREFERENCES: DashboardPreferences = { favourites: [], hidden: [], order: [] };

/**
 * `tiles` with the ones `order` names in that order, and every other left
 * where it was: right after the tile it followed. So a tile added to the app
 * lands beside its neighbours rather than at the end of a layout saved
 * before it existed.
 */
export function orderTiles(tiles: readonly TileId[], order: readonly TileId[]): TileId[] {
  const known = new Set(tiles);
  const out = [...new Set(order)].filter((id) => known.has(id));
  const placed = new Set(out);
  tiles.forEach((id, i) => {
    if (placed.has(id)) return;
    const before = i > 0 ? out.indexOf(tiles[i - 1]!) : -1;
    out.splice(before + 1, 0, id);
    placed.add(id);
  });
  return out;
}

/**
 * `order` with the tiles of `sequence` rearranged among the places they
 * already hold: moving a tile within one zone leaves every other zone, and
 * whatever is hidden, exactly where it was.
 */
export function reorderWithin(order: readonly TileId[], sequence: readonly TileId[]): TileId[] {
  const moving = new Set(sequence);
  const next = sequence.filter((id) => order.includes(id))[Symbol.iterator]();
  return order.map((id) => (moving.has(id) ? next.next().value! : id));
}

export interface DashboardLayout {
  favourites: TileId[];
  now: TileId[];
  period: TileId[];
  /** Allowed, but switched off by the person: what they can bring back. */
  hidden: TileId[];
}

/**
 * What one person's dashboard shows, and where. A favourite or a hidden tile
 * their roles no longer allow is simply not there; it is kept in what they
 * saved, and back in place if it is allowed again.
 */
export function layoutFor(
  settings: DashboardSettings,
  roles: readonly DashboardRole[],
  preferences: DashboardPreferences,
): DashboardLayout {
  const allowed = orderTiles(tilesForRoles(settings, roles), preferences.order);
  const hidden = new Set(preferences.hidden);
  const favourites = [...new Set(preferences.favourites)].filter((id) => allowed.includes(id) && !hidden.has(id));
  const rest = allowed.filter((id) => !hidden.has(id) && !favourites.includes(id));
  return {
    favourites,
    now: rest.filter((id) => DASHBOARD_TILES[id].zone === "now"),
    period: rest.filter((id) => DASHBOARD_TILES[id].zone === "period"),
    hidden: allowed.filter((id) => hidden.has(id)),
  };
}

const tileIdSchema = z.custom<TileId>((v) => typeof v === "string" && isTileId(v), "Unknown tile");
const tileListSchema = z.array(tileIdSchema).max(200);

/** Refuses to give a role a tile it can never have, rather than storing a tick that does nothing. */
export const dashboardSettingsSchema = z
  .object({
    // Partial: only the roles that depart from the defaults are sent.
    tiles: z.partialRecord(z.enum(DASHBOARD_ROLES), z.record(z.string(), z.boolean())),
    order: tileListSchema,
  })
  .superRefine((value, ctx) => {
    for (const [role, tiles] of Object.entries(value.tiles)) {
      for (const [tile, shown] of Object.entries(tiles ?? {})) {
        const path = ["tiles", role, tile];
        if (!isTileId(tile)) ctx.addIssue({ code: "custom", path, message: "Unknown tile" });
        else if (shown && tileLocked(tile, role as DashboardRole)) {
          ctx.addIssue({ code: "custom", path, message: "This tile is the producer's alone" });
        }
      }
    }
  })
  .transform((value) => value as DashboardSettings);

export const dashboardPreferencesSchema = z.object({
  favourites: tileListSchema,
  hidden: tileListSchema,
  order: tileListSchema,
  hiddenSeries: z.array(z.string().max(40)).max(40).optional(),
});
