import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  DASHBOARD_ROLES,
  DASHBOARD_TILES,
  DEFAULT_DASHBOARD_SETTINGS,
  TILE_IDS,
  orderTiles,
  reorderWithin,
  roleHasTile,
  tileLocked,
  type DashboardRole,
  type DashboardSettings,
  type TileId,
} from "@energy-manager/shared";
import { api } from "../api/client";
import { useI18n } from "../i18n/context";
import { dashboardSettingsKey, useDashboardSettings } from "../lib/useDashboard";
import { SortableTiles } from "./SortableTiles";
import { ROLE_NAME, TILE_NAME } from "./tileNames";

/**
 * Which role sees which dashboard tile on this site, and the order
 * dashboards start from. Saved as one, on purpose: it changes everybody's
 * page, so a slip of the mouse should not.
 */
export function DashboardTilesSection({ siteId, canEdit }: { siteId: string; canEdit: boolean }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const { settings: stored, ready, error } = useDashboardSettings(siteId);
  const [draft, setDraft] = useState<DashboardSettings | null>(null);
  const settings = draft ?? stored;
  const order = orderTiles(TILE_IDS, settings.order);

  const mutation = useMutation({
    mutationFn: (input: DashboardSettings) => api.dashboard.saveSettings(siteId, input),
    onSuccess: (saved) => {
      queryClient.setQueryData(dashboardSettingsKey(siteId), saved);
      setDraft(null);
    },
  });
  const change = (next: DashboardSettings) => {
    mutation.reset();
    setDraft(next);
  };

  const toggle = (role: DashboardRole, tile: TileId) =>
    change({
      ...settings,
      tiles: { ...settings.tiles, [role]: { ...settings.tiles[role], [tile]: !roleHasTile(settings, role, tile) } },
    });
  const arrange = (sequence: TileId[]) => change({ ...settings, order: reorderWithin(order, sequence) });

  // Four columns have to fit beside the names on a phone.
  const cell = "flex w-12 shrink-0 justify-center text-center sm:w-20";
  const zone = (title: string, name: "now" | "period") => (
    <div>
      <div className="flex items-end border-b border-slate-300 pb-1 text-[10px] font-medium text-slate-500 sm:text-xs">
        <span className="min-w-0 flex-1 text-sm text-slate-900">{title}</span>
        {DASHBOARD_ROLES.map((role) => (
          <span key={role} className={cell}>
            {t(ROLE_NAME[role])}
          </span>
        ))}
      </div>
      <SortableTiles ids={order.filter((id) => DASHBOARD_TILES[id].zone === name)} onChange={arrange} disabled={!canEdit}>
        {(id) => (
          <div className="flex min-w-0 flex-1 items-center">
            <span lang={locale} className="min-w-0 flex-1 hyphens-auto break-words py-1 text-sm text-slate-900">{t(TILE_NAME[id])}</span>
            {DASHBOARD_ROLES.map((role) => (
              <span key={role} className={cell}>
                {tileLocked(id, role) ? (
                  <span role="img" aria-label={t("tiles.locked")} title={t("tiles.locked")} className="text-slate-400">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <rect x="4" y="11" width="16" height="10" rx="2" />
                      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                    </svg>
                  </span>
                ) : (
                  <input
                    type="checkbox"
                    className="h-4 w-4"
                    aria-label={`${t(TILE_NAME[id])} — ${t(ROLE_NAME[role])}`}
                    checked={roleHasTile(settings, role, id)}
                    disabled={!canEdit}
                    onChange={() => toggle(role, id)}
                  />
                )}
              </span>
            ))}
          </div>
        )}
      </SortableTiles>
    </div>
  );

  return (
    <section className="space-y-4 rounded-lg border bg-white p-4">
      <div>
        <h2 className="text-sm font-medium text-slate-700">{t("tiles.settings")}</h2>
        <p className="max-w-3xl text-sm text-slate-500">{t("tiles.settingsIntro")}</p>
      </div>
      {error ? (
        // Editing over settings that could not be read would replace them.
        <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error.message}</p>
      ) : !ready ? (
        <p className="text-sm text-slate-500">{t("common.loading")}</p>
      ) : (
        <>
          <div className="grid gap-8 2xl:grid-cols-2">
            {zone(t("tiles.now"), "now")}
            {zone(t("tiles.period"), "period")}
          </div>
          {canEdit && (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <button
                type="button"
                disabled={!draft || mutation.isPending}
                onClick={() => draft && mutation.mutate(draft)}
                className="btn-primary px-3 py-1.5"
              >
                {t("common.save")}
              </button>
              {draft && (
                <button
                  type="button"
                  onClick={() => setDraft(null)}
                  className="rounded-md border border-slate-300 px-3 py-1.5 text-slate-700 hover:bg-slate-50"
                >
                  {t("common.cancel")}
                </button>
              )}
              <button
                type="button"
                onClick={() => change(DEFAULT_DASHBOARD_SETTINGS)}
                className="rounded-md px-3 py-1.5 text-slate-600 hover:bg-slate-100"
              >
                {t("tiles.reset")}
              </button>
              {mutation.isSuccess && !draft && <span className="text-slate-500">{t("tiles.saved")}</span>}
              {mutation.isError && (
                <span role="alert" className="text-red-700 dark:text-red-400">{(mutation.error as Error).message}</span>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
