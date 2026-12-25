import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DASHBOARD_TILES,
  DEFAULT_DASHBOARD_PREFERENCES,
  TILE_IDS,
  layoutFor,
  orderTiles,
  reorderWithin,
  type DashboardLayout,
  type DashboardPreferences,
  type DashboardRole,
  type TileId,
  type TileSize,
} from "@energy-manager/shared";
import { arrayMove } from "@dnd-kit/sortable";
import { useT } from "../i18n/context";
import { HeaderActions } from "../lib/headerActions";
import { useDashboardSettings, usePreferences } from "../lib/useDashboard";
import { InfoTip } from "./InfoTip";
import { SortableTiles } from "./SortableTiles";
import { TILE_NAME } from "./tileNames";

/**
 * How wide a tile starts, out of a row it then shares the rest of: people
 * move and hide tiles, and a row that kept fixed columns would keep a hole
 * where one had been. Up to five figures abreast, two on a phone, since four
 * in a column is a screen of scrolling; the picture of the instant beside
 * the day's curve. A lone figure grows only so far, or it reads as a banner.
 * Each basis gives up the gap, so that a full row's gaps fit in it.
 */
const WIDTH: Record<TileSize, string> = {
  figure: "basis-[calc(50%-0.75rem)] xl:basis-[calc(20%-0.75rem)] xl:max-w-[33%]",
  narrow: "basis-full xl:basis-[calc(40%-0.75rem)] xl:max-w-[50%]",
  wide: "basis-full xl:basis-[calc(60%-0.75rem)]",
  full: "basis-full",
};

const isFigure = (id: TileId) => DASHBOARD_TILES[id].size === "figure";

/**
 * A dashboard: the tiles the page can fill, cut down to what the person's
 * roles allow and laid out the way they like it — favourites, then what is
 * true right now, then the selected period under its own controls.
 */
export function TileBoard({
  siteId,
  roles,
  tiles,
  personal,
  periodHeader,
  periodNotes,
}: {
  siteId: string;
  roles: readonly DashboardRole[];
  /** Every tile this page has something for; one without is left out of the page, not dashed out. */
  tiles: Partial<Record<TileId, ReactNode>>;
  /** Whether this is the person's own dashboard, laid out by their preferences and theirs to change. */
  personal: boolean;
  periodHeader: ReactNode;
  periodNotes?: ReactNode;
}) {
  const t = useT();
  const { settings, ready: settingsReady } = useDashboardSettings(siteId);
  const mine = usePreferences();
  // While customising, the board below shows the draft, so every change is
  // seen where it lands before it is kept.
  const [draft, setDraft] = useState<DashboardPreferences | null>(null);
  const preferences = personal ? (draft ?? mine.preferences) : DEFAULT_DASHBOARD_PREFERENCES;
  const layout = useMemo(() => layoutFor(settings, roles, preferences), [settings, roles, preferences]);

  // Not before both are known: the default board first, then tiles hidden
  // long ago vanishing from it, is worse than a moment's wait.
  if (!settingsReady || (personal && !mine.ready)) return <p className="text-slate-500">{t("common.loading")}</p>;

  const grid = (ids: TileId[]) => {
    // Neighbouring figures share rows with one another and never with a
    // chart, whose height would stretch them into empty columns.
    const runs: TileId[][] = [];
    for (const id of ids) {
      if (!tiles[id]) continue;
      const run = runs[runs.length - 1];
      if (run && isFigure(run[0]!) === isFigure(id)) run.push(id);
      else runs.push([id]);
    }
    return runs.length === 0 ? null : (
      <div className="space-y-3">
        {runs.map((run) => (
          <div key={run[0]} className="flex flex-wrap gap-3">
            {run.map((id) => (
              // Stretched to its row's height, and free to shrink below what
              // it holds: a chart measures the room it is given.
              <div key={id} data-tile={id} className={`min-w-0 grow [&>*]:h-full ${WIDTH[DASHBOARD_TILES[id].size]}`}>
                {tiles[id]}
              </div>
            ))}
          </div>
        ))}
      </div>
    );
  };
  const favourites = grid(layout.favourites);
  const now = grid(layout.now);
  const period = grid(layout.period);
  const periodInFavourites = layout.favourites.some((id) => DASHBOARD_TILES[id].zone === "period" && tiles[id]);

  return (
    <div className="space-y-6">
      {personal && (
        <HeaderActions>
          {/* Its word only where the header has room for it: beside an
              admin's eight tabs there is none below the widest screens. */}
          <button
            type="button"
            disabled={!mine.loaded || draft != null}
            onClick={() => setDraft(mine.preferences)}
            aria-label={t("tiles.customise")}
            title={t("tiles.customise")}
            className="flex items-center gap-2 rounded-md border border-slate-300 bg-white p-2 text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50 sm:px-3 sm:py-1.5 xl:p-2 2xl:px-3 2xl:py-1.5"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
              strokeLinejoin="round" aria-hidden="true">
              <path d="M2 2h5v7H2zM9 2h5v4H9zM9 8h5v6H9zM2 11h5v3H2z" />
            </svg>
            <span className="hidden sm:inline xl:hidden 2xl:inline">{t("tiles.customise")}</span>
          </button>
        </HeaderActions>
      )}
      {personal && draft == null && mine.saveError && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-400">
          {t("tiles.saveFailed", { error: (mine.saveError as Error).message })}
        </p>
      )}
      {draft && (
        <Customise
          layout={layout}
          available={(id) => !!tiles[id]}
          draft={draft}
          siteOrder={orderTiles(TILE_IDS, settings.order)}
          onChange={setDraft}
          onCancel={() => setDraft(null)}
          onDone={() => {
            mine.save((current) => ({ ...draft, ...(current.hiddenSeries ? { hiddenSeries: current.hiddenSeries } : {}) }));
            setDraft(null);
          }}
        />
      )}

      {favourites && (
        <section className="space-y-3">
          <h2 className="text-sm font-medium text-slate-700">
            {t("tiles.favourites")}
            {periodInFavourites && <InfoTip text={t("tiles.favouritesNote")} />}
          </h2>
          {favourites}
        </section>
      )}

      {now && (
        <section className="space-y-3">
          <h2 className="text-sm font-medium text-slate-700">
            {t("party.live")}
            <InfoTip text={t("party.liveNote")} />
          </h2>
          {now}
        </section>
      )}

      {/* The controls stay while anything answers to them, favourites included. */}
      {(period || periodInFavourites) && (
        <>
          {periodHeader}
          {periodNotes}
          {period}
        </>
      )}

      {layout.favourites.length + layout.now.length + layout.period.length === 0 && (
        <p className="text-sm text-slate-500">{t("tiles.nothing")}</p>
      )}
    </div>
  );
}

function Customise({
  layout,
  available,
  draft,
  siteOrder,
  onChange,
  onCancel,
  onDone,
}: {
  layout: DashboardLayout;
  available: (id: TileId) => boolean;
  draft: DashboardPreferences;
  /** The order to go by until the person has their own. */
  siteOrder: TileId[];
  onChange: (next: DashboardPreferences) => void;
  onCancel: () => void;
  onDone: () => void;
}) {
  const t = useT();
  // Opened from the header, which is there however far down the page is
  // scrolled: the panel at its top has to be brought into view.
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    // Braces, not a bare arrow: newer browsers return a promise from this,
    // which React would take for the effect's clean-up.
    panel.current?.scrollIntoView({ block: "start" });
  }, []);
  const order = orderTiles(siteOrder, draft.order);
  /** Kept only while it differs, so an untouched order goes on following the site's. */
  const withOrder = (sequence: TileId[]) => {
    const next = reorderWithin(order, sequence);
    return { ...draft, order: next.every((id, i) => id === siteOrder[i]) ? [] : next };
  };
  const without = (list: TileId[], id: TileId) => list.filter((x) => x !== id);

  const list = (title: string, ids: TileId[], favourites: boolean) => {
    const move = (next: TileId[]) => onChange(favourites ? { ...draft, favourites: next } : withOrder(next));
    return (
      <div className="min-w-0">
        <h3 className="mb-1 text-sm font-medium text-slate-900">{title}</h3>
        {ids.length === 0 && favourites && <p className="py-2 text-sm text-slate-500">{t("tiles.noFavourites")}</p>}
        <SortableTiles ids={ids} onChange={move}>
          {(id, index) => {
            const name = t(TILE_NAME[id]);
            return (
              <>
                <TileName id={id} available={available(id)} />
                <IconButton
                  label={t(favourites ? "tiles.unstar" : "tiles.star", { name })}
                  onClick={() =>
                    onChange({
                      ...draft,
                      favourites: favourites ? without(draft.favourites, id) : [...without(draft.favourites, id), id],
                    })
                  }
                >
                  <path
                    d="M8 1.5l2 4.2 4.6.6-3.4 3.2.9 4.5L8 11.8 3.9 14l.9-4.5L1.4 6.3 6 5.7z"
                    fill={favourites ? "currentColor" : "none"}
                  />
                </IconButton>
                <IconButton
                  label={t("tiles.up", { name })}
                  disabled={index === 0}
                  onClick={() => move(arrayMove(ids, index, index - 1))}
                >
                  <path d="M4 10l4-4 4 4" />
                </IconButton>
                <IconButton
                  label={t("tiles.down", { name })}
                  disabled={index === ids.length - 1}
                  onClick={() => move(arrayMove(ids, index, index + 1))}
                >
                  <path d="M4 6l4 4 4-4" />
                </IconButton>
                <IconButton
                  label={t("tiles.hide", { name })}
                  onClick={() => onChange({ ...draft, hidden: [...without(draft.hidden, id), id] })}
                >
                  <path d="M4 4l8 8M12 4l-8 8" />
                </IconButton>
              </>
            );
          }}
        </SortableTiles>
      </div>
    );
  };

  return (
    <section
      ref={panel}
      className="scroll-mt-32 space-y-4 rounded-lg border border-slate-300 bg-white p-4 shadow-sm xl:scroll-mt-20"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">{t("tiles.title")}</h2>
          <p className="max-w-2xl text-sm text-slate-500">{t("tiles.intro")}</p>
        </div>
        <div className="flex flex-wrap gap-2 text-sm">
          <button
            type="button"
            onClick={() => onChange(DEFAULT_DASHBOARD_PREFERENCES)}
            className="rounded-md px-3 py-1.5 text-slate-600 hover:bg-slate-100"
          >
            {t("tiles.reset")}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md border border-slate-300 px-3 py-1.5 text-slate-700 hover:bg-slate-50"
          >
            {t("common.cancel")}
          </button>
          <button type="button" onClick={onDone} className="btn-primary px-3 py-1.5">
            {t("tiles.done")}
          </button>
        </div>
      </div>
      <div className="grid gap-x-8 gap-y-5 lg:grid-cols-3">
        {list(t("tiles.favourites"), layout.favourites, true)}
        {list(t("tiles.now"), layout.now, false)}
        {list(t("tiles.period"), layout.period, false)}
      </div>
      {layout.hidden.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-medium text-slate-900">{t("tiles.hidden")}</h3>
          <div className="flex flex-wrap gap-2">
            {layout.hidden.map((id) => (
              <button
                key={id}
                type="button"
                aria-label={t("tiles.show", { name: t(TILE_NAME[id]) })}
                onClick={() => onChange({ ...draft, hidden: without(draft.hidden, id) })}
                className="rounded-md border border-dashed border-slate-300 px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-50"
              >
                + {t(TILE_NAME[id])}
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function TileName({ id, available }: { id: TileId; available: boolean }) {
  const t = useT();
  return (
    <span className="min-w-0 flex-1 text-sm text-slate-900">
      {t(TILE_NAME[id])}
      {!available && <span className="block text-xs text-slate-500">{t("tiles.unavailable")}</span>}
    </span>
  );
}

function IconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="shrink-0 rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-25"
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {children}
      </svg>
    </button>
  );
}
