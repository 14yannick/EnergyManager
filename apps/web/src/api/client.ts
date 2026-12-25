import type {
  AuthIdentity,
  CfAccessStatus,
  CfAccessSyncResult,
  CostItem,
  CostItemInput,
  CostItemsSummary,
  CumulativeSavingsPoint,
  DashboardPreferences,
  DashboardSettings,
  DailySavings,
  DynamicTariffRate,
  GridTariffPosition,
  GridTariffPositionInput,
  InvoiceRun,
  HaDynamicTariffCandidate,
  HaSensorCandidate,
  HaStatisticOption,
  HaSyncRequest,
  HaSyncResult,
  IntervalMetricKind,
  Invoice,
  InvoiceLock,
  InvoiceLocale,
  LiveEnergyView,
  Party,
  NeighbourSales,
  PartyConsumption,
  PartyInput,
  PartySensor,
  PartySensorInput,
  PriceFeed,
  PriceFeedInput,
  ReadingsImportResult,
  FeedInRatePoint,
  SavingsDayDetail,
  SavingsSummary,
  SavingsQuery,
  Site,
  SiteCreateInput,
  SiteUpdateInput,
  TariffKind,
  TariffPeriod,
  TariffPeriodInput,
  TariffSurcharge,
  TariffSurchargeInput,
  VzevLiveView,
} from "@energy-manager/shared";

/**
 * A failed request, with the status kept alongside the message.
 *
 * Most callers only ever show `.message`, so it stays an `Error` and reads
 * the same as before. The status is here for the few places that must tell
 * *why* a call failed — chiefly 401/403, which mean the session is the
 * problem rather than the data.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The caller's own address, when the API names it in a rejection. */
    readonly email: string | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * The session behind the request is gone.
 *
 * Cloudflare Access answers an unauthenticated call with a 302 to its login
 * page, never a 401. Left to follow it, `fetch` lands on a cross-origin page
 * with no CORS headers and rejects with a bare TypeError — the same error a
 * dead API produces, and one that read as "authentication is off" to the
 * session hook, which then drew an admin's menu over an empty app. Asking
 * for redirects to be left alone turns that 302 into a response of type
 * `opaqueredirect`, which nothing else on `/api` ever produces, so it can be
 * named for what it is.
 */
export class SessionExpiredError extends Error {
  constructor() {
    super("Your session has ended. Sign in again.");
    this.name = "SessionExpiredError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    redirect: "manual",
    headers: init?.body ? { "Content-Type": "application/json", ...init.headers } : init?.headers,
  });
  if (res.type === "opaqueredirect") throw new SessionExpiredError();
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(
      body.message ?? body.error ?? `Request failed: ${res.status}`,
      res.status,
      typeof body.email === "string" ? body.email : null,
    );
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export const api = {
  dashboard: {
    settings: (siteId: string) => request<DashboardSettings>(`/sites/${siteId}/dashboard-settings`),
    saveSettings: (siteId: string, input: DashboardSettings) =>
      request<DashboardSettings>(`/sites/${siteId}/dashboard-settings`, { method: "PUT", body: JSON.stringify(input) }),
    preferences: () => request<DashboardPreferences>("/me/preferences"),
    savePreferences: (input: DashboardPreferences) =>
      request<DashboardPreferences>("/me/preferences", { method: "PUT", body: JSON.stringify(input) }),
  },
  sites: {
    list: () => request<Site[]>("/sites"),
    create: (input: SiteCreateInput) => request<Site>("/sites", { method: "POST", body: JSON.stringify(input) }),
    update: (id: string, input: SiteUpdateInput) =>
      request<Site>(`/sites/${id}`, { method: "PATCH", body: JSON.stringify(input) }),
  },
  tariffPeriods: {
    list: (siteId: string) => request<TariffPeriod[]>(`/sites/${siteId}/tariff-periods`),
    create: (siteId: string, input: TariffPeriodInput) =>
      request<TariffPeriod>(`/sites/${siteId}/tariff-periods`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    update: (id: string, input: TariffPeriodInput) =>
      request<TariffPeriod>(`/tariff-periods/${id}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    remove: (id: string) => request<void>(`/tariff-periods/${id}`, { method: "DELETE" }),
  },
  tariffSurcharges: {
    list: (siteId: string) => request<TariffSurcharge[]>(`/sites/${siteId}/tariff-surcharges`),
    create: (siteId: string, input: TariffSurchargeInput) =>
      request<TariffSurcharge>(`/sites/${siteId}/tariff-surcharges`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    update: (id: string, input: TariffSurchargeInput) =>
      request<TariffSurcharge>(`/tariff-surcharges/${id}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    remove: (id: string) => request<void>(`/tariff-surcharges/${id}`, { method: "DELETE" }),
  },
  vzev: {
    /** A participant gets their own view whatever is asked; an admin or viewer names whose. */
    live: (siteId: string, partyId?: string) =>
      request<VzevLiveView>(`/sites/${siteId}/vzev/live${partyId ? `?partyId=${partyId}` : ""}`),
  },
  priceFeeds: {
    list: () => request<PriceFeed[]>("/price-feeds"),
    create: (input: PriceFeedInput) => request<PriceFeed>("/price-feeds", { method: "POST", body: JSON.stringify(input) }),
    update: (id: string, input: PriceFeedInput) =>
      request<PriceFeed>(`/price-feeds/${id}`, { method: "PATCH", body: JSON.stringify(input) }),
    remove: (id: string) => request<void>(`/price-feeds/${id}`, { method: "DELETE" }),
  },
  partySensors: {
    list: (siteId: string) => request<PartySensor[]>(`/sites/${siteId}/party-sensors`),
    set: (partyId: string, input: PartySensorInput) =>
      request<PartySensor>(`/parties/${partyId}/sensors`, { method: "PUT", body: JSON.stringify(input) }),
    remove: (id: string) => request<void>(`/party-sensors/${id}`, { method: "DELETE" }),
  },
  costItems: {
    list: (siteId: string) => request<CostItem[]>(`/sites/${siteId}/cost-items`),
    summary: (siteId: string) => request<CostItemsSummary>(`/sites/${siteId}/cost-items/summary`),
    create: (siteId: string, input: CostItemInput) =>
      request<CostItem>(`/sites/${siteId}/cost-items`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    update: (id: string, input: CostItemInput) =>
      request<CostItem>(`/cost-items/${id}`, { method: "PATCH", body: JSON.stringify(input) }),
    remove: (id: string) => request<void>(`/cost-items/${id}`, { method: "DELETE" }),
  },
  readings: {
    import: async (siteId: string, file: File, mode: "delta" | "cumulative") => {
      const form = new FormData();
      form.append("mode", mode);
      form.append("file", file);
      const res = await fetch(`/api/sites/${siteId}/readings/import`, {
        method: "POST",
        body: form,
        redirect: "manual",
      });
      if (res.type === "opaqueredirect") throw new SessionExpiredError();
      if (!res.ok) throw new Error(`Import failed: ${res.status}`);
      return res.json() as Promise<ReadingsImportResult>;
    },
    range: (siteId: string) =>
      request<{ from: string | null; to: string | null; firstProduction: string | null }>(
        `/sites/${siteId}/readings/range`,
      ),
    // A plain URL rather than a fetch: the browser's own download handling
    // gets the filename from Content-Disposition, with no blob juggling.
    exportUrl: (siteId: string, from: string, to: string, kinds: IntervalMetricKind[]) => {
      const params = new URLSearchParams({ from, to });
      if (kinds.length > 0) params.set("kinds", kinds.join(","));
      return `/api/sites/${siteId}/readings/export.xlsx?${params.toString()}`;
    },
  },
  savings: {
    daily: (siteId: string, from: string, to: string, granularity?: SavingsQuery["granularity"]) =>
      request<DailySavings[]>(
        `/sites/${siteId}/savings/daily?from=${from}&to=${to}${granularity ? `&granularity=${granularity}` : ""}`,
      ),
    summary: (siteId: string, from: string, to: string, granularity?: SavingsQuery["granularity"]) =>
      request<SavingsSummary>(
        `/sites/${siteId}/savings/summary?from=${from}&to=${to}${granularity ? `&granularity=${granularity}` : ""}`,
      ),
    day: (siteId: string, date: string) =>
      request<SavingsDayDetail>(`/sites/${siteId}/savings/day?date=${date}`),
    feedInRate: (siteId: string, date: string) =>
      request<FeedInRatePoint[]>(`/sites/${siteId}/savings/feed-in-rate?date=${date}`),
    /** Per participant: what selling to them earned, against exporting instead. */
    neighbours: (siteId: string, from: string, to: string) =>
      request<NeighbourSales>(`/sites/${siteId}/savings/neighbours?from=${from}&to=${to}`),
    cumulative: (siteId: string, from: string, to: string, granularity?: SavingsQuery["granularity"]) =>
      request<CumulativeSavingsPoint[]>(
        `/sites/${siteId}/savings/cumulative?from=${from}&to=${to}${granularity ? `&granularity=${granularity}` : ""}`,
      ),
  },
  dynamicTariffs: {
    list: (siteId: string, from: string, to: string, kind?: TariffKind) =>
      request<DynamicTariffRate[]>(
        `/sites/${siteId}/dynamic-tariffs?from=${from}&to=${to}${kind ? `&kind=${kind}` : ""}`,
      ),
  },
  homeAssistant: {
    status: () =>
      request<{
        configured: boolean;
        url: string | null;
        syncEnabled: boolean;
        syncIntervalMinutes: number;
      }>("/home-assistant/status"),
    statistics: () => request<HaStatisticOption[]>("/home-assistant/statistics"),
    dynamicTariffEntities: () =>
      request<HaDynamicTariffCandidate[]>("/home-assistant/dynamic-tariff-entities"),
    sensors: (deviceClass: "power" | "energy" | "battery") =>
      request<HaSensorCandidate[]>(`/home-assistant/sensors?deviceClass=${deviceClass}`),
    live: (siteId: string) => request<LiveEnergyView>(`/sites/${siteId}/home-assistant/live`),
    sync: (siteId: string, body: HaSyncRequest) =>
      request<HaSyncResult>(`/sites/${siteId}/home-assistant/sync`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
  },
  cloudflareAccess: {
    status: () => request<CfAccessStatus>("/cloudflare-access/status"),
    /** Manual retry for the sync every party save already triggers automatically. */
    sync: () => request<CfAccessSyncResult>("/cloudflare-access/sync", { method: "POST" }),
  },
  googleDrive: {
    status: (siteId: string) =>
      request<{
        configured: boolean;
        serviceAccountEmail: string | null;
        folderId: string | null;
        folderName: string | null;
      }>(`/sites/${siteId}/drive/status`),
    verifyFolder: (siteId: string, folderId: string) =>
      request<{ folderId: string; folderName: string }>(`/sites/${siteId}/drive/verify-folder`, {
        method: "POST",
        body: JSON.stringify({ folderId }),
      }),
    disconnectFolder: (siteId: string) =>
      request<void>(`/sites/${siteId}/drive/folder`, { method: "DELETE" }),
  },
  billing: {
    positions: (siteId: string) => request<GridTariffPosition[]>(`/sites/${siteId}/billing/positions`),
    createPosition: (siteId: string, input: GridTariffPositionInput) =>
      request<GridTariffPosition>(`/sites/${siteId}/billing/positions`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    updatePosition: (id: string, input: GridTariffPositionInput) =>
      request<GridTariffPosition>(`/billing/positions/${id}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    removePosition: (id: string) => request<void>(`/billing/positions/${id}`, { method: "DELETE" }),
    invoices: (siteId: string, from: string, to: string) =>
      request<InvoiceRun>(`/sites/${siteId}/billing/invoices?from=${from}&to=${to}`),
  },
  /** The Account tab's own, dated invoices — distinct from billing.invoices'
   * live, unstored computation above. */
  invoices: {
    list: (siteId: string) => request<Invoice[]>(`/sites/${siteId}/invoices`),
    /** One entry per party already locked for the period — empty when none are. */
    locks: (siteId: string, from: string, to: string) =>
      request<InvoiceLock[]>(`/sites/${siteId}/invoices/locks?from=${from}&to=${to}`),
    markPaid: (id: string, paidAt: string) =>
      request<Invoice>(`/invoices/${id}/paid`, { method: "PATCH", body: JSON.stringify({ paidAt }) }),
    /** Reverts a paid invoice back to issued — undoing a mistaken mark-paid. */
    markUnpaid: (id: string) => request<Invoice>(`/invoices/${id}/unpaid`, { method: "PATCH" }),
    cancelBatch: (batchId: string) =>
      request<{ cancelled: number }>(`/invoices/batches/${batchId}/cancel`, { method: "POST" }),
    /**
     * Not `request()`: this returns a zip file, not JSON, and the browser's
     * own download handling (an object URL clicked through a throwaway
     * anchor) is what actually saves it — the same reason `readings.import`
     * uses a raw `fetch` instead.
     */
    generate: async (
      siteId: string,
      from: string,
      to: string,
      locale: InvoiceLocale,
      partyIds: string[],
    ): Promise<void> => {
      const res = await fetch(`/api/sites/${siteId}/invoices/generate`, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from, to, locale, partyIds }),
      });
      if (res.type === "opaqueredirect") throw new SessionExpiredError();
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new ApiError(body.message ?? body.error ?? `Request failed: ${res.status}`, res.status);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `invoices_${from}_${to}.zip`;
      a.click();
      URL.revokeObjectURL(url);
    },
  },
  /** Who the server thinks we are. `email: null` means auth is switched off. */
  me: () => request<AuthIdentity>("/me"),

  parties: {
    list: (siteId: string) => request<Party[]>(`/sites/${siteId}/parties`),
    create: (siteId: string, input: PartyInput) =>
      request<Party>(`/sites/${siteId}/parties`, { method: "POST", body: JSON.stringify(input) }),
    update: (id: string, input: PartyInput) =>
      request<Party>(`/parties/${id}`, { method: "PATCH", body: JSON.stringify(input) }),
    remove: (id: string) => request<void>(`/parties/${id}`, { method: "DELETE" }),
    /** One party's consumption split by source, and what it cost. A participant may only ask for their own. */
    consumption: (
      siteId: string,
      partyId: string,
      from: string,
      to: string,
      granularity: SavingsQuery["granularity"],
    ) =>
      request<PartyConsumption>(
        `/sites/${siteId}/parties/${partyId}/consumption?from=${from}&to=${to}&granularity=${granularity}`,
      ),
  },
};
