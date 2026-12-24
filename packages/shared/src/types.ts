import type { PartySensorKind } from "./partySensors.js";

export interface Site {
  id: string;
  name: string;
  /**
   * What the site is called outside the app, and the name of the Drive
   * folder its invoices are filed under. Carries the site's name for now.
   */
  externalUuid: string;
  /** The scheduled Home Assistant pull leaves this site alone. */
  syncPaused: boolean;
  timezone: string;
  /**
   * When the site started producing: the earliest date stated by one of its
   * producers. "YYYY-MM-DD", or null when none states one. Read-only here —
   * the date is a plant's, entered on the participant it belongs to (see
   * Party.productionStartDate), and this is what the site-wide views use.
   */
  productionStartDate: string | null;
  /**
   * Fraction (0-1) of battery charge lost to conversion, as the site-wide
   * savings apply it: the producers' own figures averaged, 0.1 where none
   * states one. Read-only, like the start date (see Party.batteryConversionLoss).
   */
  batteryConversionLoss: number;
  /**
   * The price feed that prices this site's feed-in — one of the
   * installation's (see PriceFeed), chosen by its key. Null means this
   * site syncs no dynamic rates at all.
   */
  priceFeedId: string | null;
  /** The Drive folder generated invoice PDFs archive to. Null means none. */
  driveFolderId: string | null;
  /** The folder's own name as of when it was connected — cosmetic only. */
  driveFolderName: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CostCategory = "battery" | "solar";

/**
 * "purchase" = grid import rate, "feed_in" = grid export rate, "neighbor_sell"
 * = rate for energy sold directly to neighbours (VZEV-adjacent). Kept as a
 * data value rather than separate hardcoded columns so new kinds don't need
 * a schema change.
 */
export type TariffKind = "purchase" | "feed_in" | "neighbor_sell";

/**
 * How a period is priced. "flat" uses the period's own rate; "dynamic" prices
 * from the day-ahead feed, treating the period's rate (if any) as a fallback
 * for intervals the feed never delivered.
 */
export type TariffPricingMode = "flat" | "dynamic";

export interface TariffPeriod {
  id: string;
  siteId: string;
  kind: TariffKind;
  startTs: string; // ISO datetime, half-open [startTs, endTs)
  endTs: string;
  pricingMode: TariffPricingMode;
  /** Always set for a flat period; optional fallback on a dynamic one. */
  rateChfPerKwh: number | null;
  label: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Quarter-hour rates ingested from an external dynamic-pricing feed (e.g.
 * BKW's dyntariffs API). Separate from `TariffPeriod`: this table is bulk
 * upserted by an automated poller, `tariff_periods` is small and hand-entered.
 * When both exist for a given instant, dynamic rates take precedence (see
 * `findRateForInstant` and the savings service).
 */
export interface DynamicTariffRate {
  id: string;
  siteId: string;
  kind: TariffKind;
  startTs: string;
  endTs: string;
  rateChfPerKwh: number;
  source: string;
  publicationTimestamp: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * An additive per-kWh component layered on top of the resolved `kind` rate
 * for the same instant — e.g. a "Herkunftsnachweis" (origin certificate) or
 * "Mindestvergütungsprämie" (minimum feed-in premium) on top of the feed-in
 * rate. Unlike `TariffPeriod`, multiple surcharges of the same kind may
 * overlap the same period — they all get summed onto the base rate rather
 * than one being picked.
 */
export interface TariffSurcharge {
  id: string;
  siteId: string;
  kind: TariffKind;
  startTs: string; // ISO datetime, half-open [startTs, endTs)
  endTs: string;
  rateChfPerKwh: number;
  label: string;
  createdAt: string;
  updatedAt: string;
}

export interface CostItem {
  id: string;
  siteId: string;
  /** The participant whose plant this was spent on — one with feed-in. */
  partyId: string;
  category: CostCategory;
  label: string;
  amountChf: number; // negative = subsidy / tax reduction
  incurredOn: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CostItemsSummary {
  battery: number;
  solar: number;
  total: number;
}

export type ReadingImportMode = "delta" | "cumulative";

/**
 * An external consumption-tracked entity (a neighbour in a VZEV-style
 * setup). The homeowner's own consumption stays derived, so there's no
 * "owner" party.
 */
/**
 * What a party is to the RCP.
 *
 * Administering and being billed are independent, which is why there are two
 * admin values: the owner normally consumes from the same connection, pays a
 * share of the fixed costs and imports from the grid like everyone else
 * (`rcp_admin`), but whoever runs the app might instead be outside the RCP
 * altogether (`rcp_admin_only`) — a managing agent, say.
 *
 * `rcp_admin_only` and `viewer` are excluded from invoicing and from the
 * participant count that divides the shared fixed costs; `rcp_admin` and
 * `rcp_party` are billed alike.
 */
export type PartyRole = "rcp_party" | "rcp_admin" | "rcp_admin_only" | "viewer";

/** Roles that consume from the connection, so are billed and counted. */
export const BILLED_PARTY_ROLES: readonly PartyRole[] = ["rcp_party", "rcp_admin"];

/** Roles that administer the app. At most one party per site holds one. */
export const ADMIN_PARTY_ROLES: readonly PartyRole[] = ["rcp_admin", "rcp_admin_only"];

export interface Party {
  id: string;
  siteId: string;
  /** Participant number as used on paperwork, e.g. "592971". */
  reference: string | null;
  name: string;
  /** Contact addresses; a household can have several. */
  emails: string[];
  /** Postal address for the QR-bill's "payable by" half. */
  address: string | null;
  buildingNumber: string | null;
  zip: string | null;
  city: string | null;
  country: string;
  /** What this party is to the RCP. See `PartyRole`. */
  role: PartyRole;
  /** Account the QR-bill is payable to. Only meaningful on an admin party. */
  iban: string | null;
  /** When this party's membership starts/ends — null means no bound either way. */
  startDate: string | null;
  endDate: string | null;
  /**
   * Whether this member feeds energy in — has a plant behind their meter.
   * Independent of the role, which says what they are to the vZEV; this
   * says what their house does. It is what opens the export sensors and the
   * investment figures (see partySensors.ts). Only ever true for a member.
   */
  feedIn: boolean;
  /** The plant's own counters are mapped too, so revenue can be split by where the energy went. */
  detailedRevenue: boolean;
  /** The plant's other live readings and its forecast are mapped too. */
  detailedLiveView: boolean;
  /**
   * When this participant's plant started producing, "YYYY-MM-DD". Bounds
   * payback, so days before the panels existed do not count as days that
   * earned nothing. Null means not stated. Part of the detailed revenue
   * option: only read while that is on.
   */
  productionStartDate: string | null;
  /**
   * Fraction (0-1) of this plant's battery charge lost to conversion. Null
   * means not stated, and the default of 0.1 applies. Part of the detailed
   * revenue option, like the start date.
   */
  batteryConversionLoss: number | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Attribute model: one row per (site, timestamp, metric) instead of fixed
 * columns — mirrors TariffPeriod's `kind`. "consumption" is per-party
 * (`partyId` required); every other kind is site-level (`partyId` null).
 */
export type IntervalMetricKind =
  /** PV's share of inverter AC output. Derived — see homeAssistant/split.ts. */
  | "production"
  /** Raw inverter AC output: PV *and* battery discharge. Synced. */
  | "inverter_ac"
  /** Raw DC yield of the panels. Synced; used only as the split's ratio. */
  | "pv_dc"
  /** The battery's share of inverter AC output. Derived. */
  | "battery_discharge_ac"
  /**
   * Everything that left a producer's meter, whoever took it. From their
   * export sensor, or from the grid provider.
   */
  | "export"
  /**
   * The part of `export` that reached the grid, once the participants had
   * taken theirs. The grid provider's figure only: no sensor can know it.
   * Until it arrives it is worked out — see `settleVzevExport`.
   */
  | "export_grid"
  | "import_grid"
  | "battery_charge"
  | "battery_discharge"
  | "consumption" // per-party (a neighbour); `partyId` required
  | "consumption_own" // the household's own total load ("Verbrauch"); site-level
  | "consumption_grid"; // per-party: what that participant drew from the grid rather than local PV

export interface IntervalMetric {
  siteId: string;
  ts: string; // ISO timestamp, interval start
  metricKind: IntervalMetricKind;
  partyId: string | null;
  valueKwh: number;
  source: string;
}

/**
 * One Home Assistant sensor mapped to a participant: what it measures
 * (`kind`, see partySensors.ts) and which entity reports it. Entity ids
 * encode the user's own device names, so this is configuration rather than
 * something the code can assume.
 */
export interface PartySensor {
  id: string;
  partyId: string;
  kind: PartySensorKind;
  /** A statistic id for a stored kind, an entity id for a live one — the same string in practice. */
  entityId: string;
  /** The sensor reads negative in the direction its kind names (exporting, charging). */
  inverted: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * A published price series the installation reads, known by its key —
 * "public_bkw_dynamic_feed_in", say. Defined once under Integrations; a
 * site chooses which one prices its feed-in. The key is stamped on every
 * rate synced from the feed, as its source.
 */
export interface PriceFeed {
  id: string;
  /** Lower-case letters, digits and underscores; unique across the installation. */
  key: string;
  /** What the feed is, for somebody choosing between several. */
  label: string | null;
  /** What it prices — feed-in is the only kind published dynamically today. */
  kind: TariffKind;
  /** The Home Assistant price-forecast entity that carries the series. */
  entityId: string;
  /** How many sites are priced by it — a feed in use is not deleted lightly. */
  siteCount: number;
  createdAt: string;
  updatedAt: string;
}

/** One selectable statistic as Home Assistant reports it, for the mapping UI. */
export interface HaStatisticOption {
  statisticId: string;
  name: string | null;
  unit: string | null;
  /** Home Assistant's own classification, e.g. "energy" — used to offer only energy statistics. */
  unitClass: string | null;
  hasSum: boolean;
}

/**
 * A live Home Assistant entity shaped like a price-forecast sensor — carries
 * `today`/`tomorrow` slot attributes, not a cumulative `sum` (so it never
 * appears in HaStatisticOption's list; it needs its own).
 */
export interface HaDynamicTariffCandidate {
  entityId: string;
  friendlyName: string | null;
  /** What it claims to price, e.g. "feed_in" — shown to help tell candidates apart. */
  priceComponent: string | null;
  unit: string | null;
}

/** One sensor of a given device class, for the live-view mapping dropdowns. */
export interface HaSensorCandidate {
  entityId: string;
  friendlyName: string | null;
  unit: string | null;
  deviceClass: string | null;
}

export interface HaSyncResult {
  from: string;
  to: string;
  granularity: "quarter_hour" | "hour";
  metrics: Array<{ metricKind: IntervalMetricKind; statisticId: string; rows: number }>;
  inserted: number;
  updated: number;
  skipped: string[];
}

export type BillingCategory = "energie" | "netznutzung" | "messung" | "abgaben";

/**
 * How a grid-invoice position is spread across the pool. `pool_shared` is
 * billed once to the connection and divided by participants; `per_participant`
 * is billed once for each of them; `per_kwh` follows their own grid draw, and
 * `per_kwh_total` everything they consumed including local PV.
 */
export type BillingAllocation = "per_kwh" | "per_kwh_total" | "pool_shared" | "per_participant";

export interface GridTariffPosition {
  id: string;
  siteId: string;
  category: BillingCategory;
  label: string;
  allocation: BillingAllocation;
  /** CHF/kWh for `per_kwh`, CHF/year otherwise. */
  rateChf: number;
  validFrom: string;
  validTo: string;
  countsInDirectBilling: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Lines the app makes itself, as opposed to the provider's positions. Named
 * so the invoice can print them in the reader's language rather than in
 * whatever the engine wrote.
 */
export type InvoiceLineKind =
  /** Energy taken from the site's own production at the agreed RCP rate. */
  | "local"
  /** The owner's PV used as it was made — worth nothing on the invoice, everything in the comparison. */
  | "self_direct"
  /** The owner's load covered from the battery — the same. */
  | "self_battery"
  /**
   * Credit for energy exported to the grid, priced by the grid provider (not
   * the RCP) — negative, since it reduces what's owed rather than adding to
   * it. Attributed to whichever party's own metering shows the export; today
   * only the owner ever does.
   */
  | "feed_in";

export interface InvoiceLine {
  category: BillingCategory;
  label: string;
  /** Set on the app's own lines; absent on a provider position. */
  kind?: InvoiceLineKind;
  allocation: BillingAllocation;
  /** kWh for per_kwh lines, days for the annual ones. */
  quantity: number;
  quantityUnit: "kWh" | "days";
  /** What one unit costs after allocation — CHF/kWh, or CHF/day already divided by the pool. */
  unitRateChf: number;
  amountChf: number;
}

/** What the participant would have paid billed directly by the grid provider. */
export interface DirectBillingComparison {
  lines: InvoiceLine[];
  totalChf: number;
  savingChf: number;
  /**
   * Where the saving comes from. Direct use and the battery are the owner's
   * own kWh priced at what the grid would have charged for them; the RCP
   * part is the rest — the shared standing charges, and local energy bought
   * below the grid's price.
   */
  savingSplit: { directUseChf: number; batteryChf: number; rcpChf: number };
}

export interface ParticipantInvoice {
  partyId: string | null;
  partyReference: string | null;
  partyName: string;
  from: string;
  to: string;
  days: number;
  participantCount: number;
  gridKwh: number;
  localKwh: number;
  /** The owner's own PV used as produced. Zero on a participant's invoice. */
  selfDirectKwh: number;
  /** The owner's load covered from the battery. Zero on a participant's invoice. */
  selfBatteryKwh: number;
  lines: InvoiceLine[];
  totalChf: number;
  comparison: DirectBillingComparison;
}

/** A postal address as a QR-bill prints it. */
export interface PostalAddress {
  name: string;
  address: string | null;
  buildingNumber: string | null;
  zip: string | null;
  city: string | null;
  country: string;
}

/** Who an invoice is payable to: the party administering the RCP. */
export interface InvoicePayee extends PostalAddress {
  partyId: string;
  iban: string | null;
}

/** An invoice as issued: the figures, plus the address it goes to. */
export interface IssuedInvoice extends ParticipantInvoice {
  payer: PostalAddress;
}

/**
 * One run of the invoices for a period.
 *
 * Carries the payee and each payer itself, so the page printing the QR-bills
 * never needs the party list — which a participant may not see, since it holds
 * every neighbour's address and email.
 */
export interface InvoiceRun {
  from: string;
  to: string;
  days: number;
  participantCount: number;
  localRateChf: number | null;
  payee: InvoicePayee | null;
  invoices: IssuedInvoice[];
  warnings: string[];
}

/**
 * A generated invoice as stored and shown on the Account tab — a dated,
 * persisted record of what `runInvoices` computed at the moment Generate was
 * clicked, not a live view. Every non-cancelled row for a given party and
 * period is unique (see the DB's partial unique index), so a batch either
 * exists once for a period or not at all.
 */
export type InvoiceStatus = "issued" | "paid" | "cancelled";

export interface Invoice {
  id: string;
  /** Every invoice one Generate call produced shares this — see cancelBatch. */
  batchId: string;
  siteId: string;
  partyId: string;
  partyReference: string | null;
  partyName: string;
  from: string;
  to: string;
  /** When this was generated — "invoice date", not the period it covers. */
  issuedAt: string;
  gridKwh: number;
  localKwh: number;
  selfDirectKwh: number;
  selfBatteryKwh: number;
  totalChf: number;
  /** The vZEV benefit shown on the Account tab: comparison.savingChf at generation time. */
  savingChf: number;
  status: InvoiceStatus;
  paidAt: string | null;
  cancelledAt: string | null;
  /** The archived PDF's Drive file id, if it was archived at generation time. */
  drivePdfFileId: string | null;
}

/**
 * One party's existing lock on a period: an active (non-cancelled) invoice
 * already covers them, so generating again for them is refused until the
 * batch it came from is cancelled. Generating is per-party now, so a period
 * can have some parties locked (from an earlier, narrower Generate) and
 * others still free — this is why a lock is reported per party rather than
 * once for the whole period.
 */
export interface InvoiceLock {
  partyId: string;
  batchId: string;
  issuedAt: string;
  status: InvoiceStatus;
}

export interface ReadingsImportResult {
  inserted: number;
  updated: number;
  skipped: number;
  errors: Array<{ row: number; message: string }>;
}

export interface DailySavings {
  date: string;
  producedKwh: number;
  directUseKwh: number;
  batteryChargeKwh: number;
  batteryDischargeKwh: number;
  exportedKwh: number;
  /** Total energy leaving the household (the inverter's export figure); `exportedKwh` is what remains after neighbours take their share. */
  exportLocalKwh: number;
  /** Energy consumed by neighbours, summed across parties. */
  neighborConsumptionKwh: number;
  /**
   * What the house drew from the grid. Never priced here — savings are what
   * the panels did — but carried so a period's energy balance (where the
   * house's power came from) can be drawn from these rows alone.
   */
  importedKwh: number;
  purchaseRateChfPerKwh: number | null;
  sellRateChfPerKwh: number | null;
  neighborSellRateChfPerKwh: number | null;
  selfConsumptionValueChf: number;
  exportRevenueChf: number;
  savingsWithBatteryChf: number;
  savingsWithoutBatteryChf: number;
  batteryOnlySavingsChf: number;
  /** Cost of charging, priced as the feed-in value that energy could have earned as an export instead. */
  batteryChargingCostChf: number;
  /** Portion of discharge that covered load (avoided an import), vs. pushed straight back out to the grid. */
  batteryDischargeConsumedKwh: number;
  batteryDischargeExportedKwh: number;
  /** batteryDischargeConsumedKwh priced at the purchase rate. */
  batteryDischargeConsumedValueChf: number;
  /** batteryDischargeExportedKwh priced at the feed-in rate. */
  batteryDischargeExportedValueChf: number;
  /** consumedValue + exportedValue - chargingCost: the battery's actual net economic contribution this interval. */
  batteryRevenueChf: number;
  /** exportRevenueChf minus whatever's attributed to the battery (batteryDischargeExportedValueChf) — the production-only slice of grid export revenue. */
  directExportRevenueChf: number;
  /** directUseKwh priced at the purchase rate: PV consumed as produced, worth the import it avoided. */
  directConsumptionRevenueChf: number;
  /** neighborConsumptionKwh priced at the neighbour-sale rate. */
  neighborSellRevenueChf: number;
  /**
   * What the energy sold to participants would have earned exported instead,
   * at the same interval's feed-in rate — the same opportunity cost
   * `batteryChargingCostChf` measures for charging. Reported, never
   * subtracted from a total: the sale itself is already the revenue, and the
   * grid export figure already excludes these kWh.
   */
  neighborExportForgoneChf: number;
  /** neighborSellRevenueChf less that forgone export: what selling locally really gained. */
  neighborNetChf: number;
  /**
   * The share of `exportedKwh` / `neighborConsumptionKwh` that had a rate to
   * price it. What an average price per kWh sold divides by: an interval with
   * no rate earns nothing on paper, and counting its kWh would read as having
   * sold them for free.
   */
  exportedPricedKwh: number;
  neighborPricedKwh: number;
  /**
   * The owner's standing charges for the period, alone and inside the RCP
   * (their share of the pooled positions), and the difference — what sharing
   * the connection saves the owner. Counted on days with readings, like every
   * other figure here, and part of both savings totals: the battery has no
   * bearing on it. Zero when the owner is not a member of the RCP.
   */
  ownerFixedAloneChf: number;
  ownerFixedRcpChf: number;
  rcpFixedAdvantageChf: number;
  /**
   * Export revenue in the counterfactual where no battery exists: the PV that
   * charged it would have been exported, and the export that came out of it
   * never happens. Direct consumption and neighbour sales are unaffected, so
   * those fields serve both scenarios.
   */
  noBatteryDirectExportRevenueChf: number;
  /**
   * What the producers drew from the vZEV's own feed-in — in a quarter-hour
   * where their meter both fed in and drew. Not a sale to a participant: it
   * is their own consumption, which their bill prices at the vZEV rate (the
   * grid's while there is none).
   */
  ownVzevKwh: number;
  /**
   * Its worth to the plant: the purchase price it spared less the vZEV rate
   * the bill charges for it — together with the bill, the grid price, as for
   * direct use. Zero while no vZEV rate is in force: the bill then charges
   * the grid's price, and nothing was spared.
   */
  ownVzevRevenueChf: number;
  /** What the battery drew from the grid — no part of what the panels made (see splitBatteryCharge). */
  batteryGridChargeKwh: number;
  /**
   * Its cost at the purchase rate: money actually spent, taken off the
   * battery's net revenue and the total with the battery.
   */
  batteryGridChargeCostChf: number;
}

/**
 * One metering interval, priced — the grain every average on the day view is
 * built from.
 *
 * It is a `DailySavings` because that is literally what it is: the engine
 * prices a single interval and a whole day with the same function, and the
 * daily row is these summed. Carrying the same shape means the detail behind
 * an average and the figure it rolls up to can never be computed two
 * different ways.
 */
export interface SavingsSlot extends DailySavings {
  /** ISO instant the interval starts at. `date` is only hour-resolution. */
  ts: string;
  /**
   * Battery charge after conversion loss: the AC export it actually
   * displaced, and so the quantity the feed-in rate is applied to.
   */
  batteryChargeAcKwh: number;
}

/** What one party drew from the local pool on a day, and what it is worth. */
export interface SavingsDayParty {
  partyId: string;
  name: string;
  kwh: number;
  /** Priced interval by interval, so a rate that moved during the day is respected. */
  chf: number;
}

/** A single day, its totals, and the intervals they were summed from. */
export interface SavingsDayDetail {
  date: string;
  totals: DailySavings | null;
  slots: SavingsSlot[];
  /** The per-party split of `totals.neighborConsumptionKwh`. */
  parties: SavingsDayParty[];
}

/**
 * The feed-in rate at one metering-interval instant, resolved the same way
 * as every kWh actually priced — but for every interval of the day, not only
 * ones with a reading. A dynamic rate is published ahead of the day it
 * prices, so the hours still to come are usually already known; a flat
 * period's rate is known for as far as the period itself runs. Null where
 * neither can price the instant yet.
 */
export interface FeedInRatePoint {
  ts: string;
  rateChfPerKwh: number | null;
  /**
   * What the household pays for a kWh at the same instant — the bar a
   * feed-in rate is measured against (see shared/feedInBands.ts). Null
   * where no purchase period covers the instant.
   */
  purchaseRateChfPerKwh: number | null;
}

export interface SavingsSummary {
  from: string;
  to: string;
  totals: {
    withBatteryChf: number;
    withoutBatteryChf: number;
    batteryOnlyChf: number;
    batteryRevenueChf: number;
  };
  /**
   * Everything that left the house and was paid for: grid export at the
   * feed-in rate, and energy sold to participants at the neighbour rate, each
   * priced at its own interval. Only kWh that had a rate are counted.
   */
  sold: {
    gridKwh: number;
    gridChf: number;
    neighbourKwh: number;
    neighbourChf: number;
    /** kWh that left the house in intervals with no rate: excluded from the price, named instead. */
    unpricedKwh: number;
  };
  /** (gridChf + neighbourChf) / (gridKwh + neighbourKwh); null when nothing priced was sold. */
  soldPricePerKwhChf: number | null;
  /**
   * The range in energy rather than money: what the panels generated, and
   * what left the house. Every kWh counts here, priced or not.
   */
  energy: {
    /** Everything the panels generated: the AC production plus what went into the battery. */
    producedKwh: number;
    /** The part of `producedKwh` that charged the battery. */
    batteryChargeKwh: number;
    /** What left the house for the grid — what remains once participants took their share. */
    exportedGridKwh: number;
    /** What left the house for the participants. */
    exportedNeighbourKwh: number;
    /**
     * What the plant's own house used of it: directly, out of the battery,
     * and drawn back from the vZEV's feed-in by its producers.
     */
    usedKwh: number;
  };
  /**
   * The total gain per kWh that earned it — every kWh sold (to the grid or
   * the vZEV) or used at home in place of a purchase: withBatteryChf over
   * usedKwh + exportedGridKwh + exportedNeighbourKwh. The revenue chart's
   * money stack over its energy stack. Null when no such kWh.
   */
  gainPerKwhChf: number | null;
  daysWithData: number;
  avgDaily: {
    withBatteryChf: number;
    withoutBatteryChf: number;
    batteryOnlyChf: number;
    batteryRevenueChf: number;
  };
  costs: CostItemsSummary;
  payback: {
    withBatteryYears: number | null;
    withoutBatteryYears: number | null;
    batteryOnlyYears: number | null;
  };
  breakeven: {
    withBatteryDate: string | null;
    withoutBatteryDate: string | null;
    batteryOnlyDate: string | null;
  };
}

/**
 * What one participant's draw from the local pool earned, against what the
 * same energy would have earned exported to the grid.
 */
export interface NeighbourSale {
  partyId: string;
  name: string;
  /** Energy the participant took from local production. */
  kwh: number;
  /** Earned from them at the neighbour-sale rate — ties to the site's revenue chart. */
  revenueChf: number;
  /** The same kWh at the feed-in rate of each interval, surcharges included. */
  exportValueChf: number;
  /**
   * Revenue less the export it replaced: what selling to them was really
   * worth. Over compared intervals only, so while `unpricedKwh` is zero it is
   * exactly `revenueChf - exportValueChf`.
   */
  gainChf: number;
  /**
   * kWh sold in intervals missing the neighbour or the feed-in rate, left out
   * of the comparison so a known revenue is never set against an export worth
   * "zero".
   */
  unpricedKwh: number;
  /**
   * What this participant saved against being supplied directly over the same
   * range — the figure their own Consumption page leads with, priced by the
   * same engine so the two agree.
   */
  participantSavedChf: number;
}

export interface NeighbourSales {
  from: string;
  to: string;
  parties: NeighbourSale[];
  totals: Omit<NeighbourSale, "partyId" | "name">;
  /**
   * The owner's own gain from the RCP: standing charges alone against their
   * share inside it, over the same days as the savings figures. Null when the
   * owner runs the RCP without being a member of it.
   */
  owner: { aloneChf: number; rcpChf: number; advantageChf: number } | null;
  /**
   * How many participants besides the owner were members for any part of
   * the range. Zero means the vZEV had nobody to sell to in it — before the
   * neighbours joined — and there is nothing here to show.
   */
  memberCount: number;
}

/**
 * What the site is doing at this instant, for the participants' view: how
 * much is leaving the house right now, and how much sun the day still holds.
 *
 * Every figure is nullable: each comes from its own Home Assistant entity,
 * any of which may be unconfigured, unavailable, or briefly unreadable, and
 * a missing one should leave a gap rather than read as zero.
 */
/** One local hour of a day and the energy in it. */
export interface HourKwh {
  /** 0–23, in the site's time zone. */
  hour: number;
  kwh: number;
}

/**
 * Today, hour by hour: what the panels made in each hour that has passed,
 * and what the forecast expected for every hour of the day.
 */
export interface LiveDayCurve {
  /** YYYY-MM-DD in the site's time zone. */
  day: string;
  /** The hour in progress — its actual figure, if any, is partial. */
  currentHour: number;
  /** Production per completed hour, from the interval store. Hours with no reading are absent. */
  actual: HourKwh[];
  /** The forecast per hour, from Home Assistant. Empty when no forecast source is configured. */
  forecast: HourKwh[];
  /**
   * What went into the battery each hour, DC side — energy `actual` never
   * counted, because it never reached the inverter as AC that hour. Added to
   * `actual`'s own value for the same hour, this is what the panels really
   * made: the same "production + charging" the admin dashboard's own line
   * shows (see DashboardPage.tsx). Kept raw and per-hour, like `actual`,
   * rather than pre-summed, so the frontend combines them the same way in
   * both places and can draw the split hour by hour, not just as a day total.
   */
  batteryCharge: HourKwh[];
  /** What left the house each hour — to the grid or to a neighbour. */
  exportedLocal: HourKwh[];
  /**
   * The day at a finer grain than the hours above: the producers' live PV
   * and export power sensors, as Home Assistant's 5-minute means since
   * local midnight, closed by the reading of this instant. Empty without
   * those sensors, or when Home Assistant has no short-term statistics for
   * them — the chart then falls back to the hours.
   */
  power: PowerSample[];
}

/** One instant of the day's power curve, in watts. */
export interface PowerSample {
  /** The 5-minute bucket's start, or the live reading's instant for the last one. */
  ts: string;
  /** What the panels deliver; null when no PV sensor reported for this bucket. */
  pvW: number | null;
  /** Leaving the house, floored at zero; null when no export sensor reported. */
  exportW: number | null;
  /** What the producers' houses consume; null when no load sensor reported. */
  loadW: number | null;
  /**
   * The vZEV's consumption: what its members draw at their meters, summed
   * over all of them — never one household's figure — and at most what the
   * producers export at the same moment, since only that much can come from
   * the vZEV. Null when no member's sensor reported.
   */
  vzevDrawW: number | null;
}

export interface CfAccessStatus {
  /** True once CF_API_TOKEN and CF_ACCOUNT_ID are both set. */
  configured: boolean;
}

/**
 * What a sync (automatic or the manual button) did to the Cloudflare Access
 * policy's include list. Addresses only — never what a party is, since this
 * is shown after any party save, including a participant's own.
 */
export interface CfAccessSyncResult {
  configured: boolean;
  added: string[];
  removed: string[];
  /** Already matched what Cloudflare had; nothing was sent. */
  unchangedCount: number;
  /** True the one time this call had to create the policy rather than update it. */
  created: boolean;
  /** The policy's name — null only when `configured` is false. */
  policyName: string | null;
}

/**
 * Tomorrow, hour by hour — forecast only, since nothing has happened yet.
 * Solar forecast feeds and day-ahead tariffs both typically publish for the
 * next day in the evening, so this is usually empty until then.
 */
export interface TomorrowForecast {
  /** YYYY-MM-DD in the site's time zone — tomorrow, not today. */
  day: string;
  /** Per hour that the forecast has anything for. Empty if not published yet. */
  hourly: HourKwh[];
}

export interface LiveEnergyView {
  /** Today's curve — null when the site has no interval data at all. */
  today: LiveDayCurve | null;
  /** Null once there is nothing yet — see TomorrowForecast. */
  tomorrow: TomorrowForecast | null;
  /** When these values were read. */
  at: string;
  /** Leaving the house for the grid, in watts; 0 while the house draws. */
  exportW: number | null;
  /**
   * The grid's other direction: what the house draws, in watts. The same
   * sensor as `exportW` read the other way, so the two are never both
   * above zero.
   */
  importW: number | null;
  /** PV output at this instant, in watts. */
  pvW: number | null;
  /** Into and out of the battery, in watts, never both at once; null without a battery power sensor. */
  batteryChargeW: number | null;
  batteryDischargeW: number | null;
  /** State of charge, 0–100. */
  batterySocPct: number | null;
  /** What the house is consuming at this instant, in watts. */
  loadW: number | null;
  /**
   * Where the sun is, from Home Assistant's own `sun.sun`: degrees above
   * the horizon (negative below it), and whether it is on its way up. What
   * the brand mark reads for night, dawn and dusk (see shared/sky.ts). Null
   * when the entity is missing.
   */
  sun: { elevation: number; rising: boolean } | null;
  /**
   * What the producers' PV made at this time of day on their best day of
   * the last three weeks, in watts — the clear sky as these panels know it,
   * which the brand mark grades the current output against (see
   * shared/sky.ts). Null without a live PV sensor or its history.
   */
  pvReferenceW: number | null;
  /** Forecast for the whole day, in kWh. */
  forecastTodayKwh: number | null;
  /** Of that, still to come, in kWh. */
  forecastRemainingKwh: number | null;
  forecastTomorrowKwh: number | null;
  /** True once at least one entity is configured for this site. */
  configured: boolean;
}

export interface CumulativeSavingsPoint {
  date: string;
  cumulativeWithBatteryChf: number;
  cumulativeWithoutBatteryChf: number;
  cumulativeBatteryOnlyChf: number;
}

/**
 * Who is calling the API.
 *
 * - `admin` — full read/write.
 * - `viewer` — reads everything, writes nothing.
 * - `participant` — a VZEV neighbour. Sees only their own consumption and
 *   invoice plus site-level community totals; never another participant's
 *   figures, and never the owner's production, battery, export or investment
 *   data.
 *
 * Deliberately not a linear hierarchy: a participant is not "less than" a
 * viewer, it sees a different and much narrower slice. Permissions are
 * therefore expressed as explicit role sets, never as `role >= x`.
 */
export type Role = "admin" | "viewer" | "participant";

export interface AuthIdentity {
  role: Role;
  /** Null when authentication is disabled, or for the local/LAN door. */
  email: string | null;
  /** Set only for `participant`; the party whose data this user may see. */
  partyId: string | null;
  partyName: string | null;
  /** The site this identity belongs to. Null for admin/viewer, who see all. */
  siteId: string | null;
  /**
   * The site this address is assigned to, through its party — for every
   * role, and only ever to be shown or used as a starting point. It is not
   * a scope: `siteId` is what confines a participant, and an admin or a
   * viewer may look at any site whatever theirs is. Null when the address
   * has no party behind it (the configured admin list, or authentication
   * off).
   */
  homeSite: { id: string; name: string } | null;
  /**
   * The party this address is on, for every role — the household behind the
   * person, where the dashboard starts. Like `homeSite`, never a scope: a
   * participant's scope is `partyId`, and an admin or a viewer may look at
   * any party. Null when the address has no party behind it.
   */
  homeParty: { id: string; name: string } | null;
  /**
   * A local preview (AUTH_DEV_AS) rather than a real sign-in: there is no
   * Cloudflare session behind it to sign out of.
   */
  simulated: boolean;
}

/**
 * Site-level context a participant is allowed to see: enough to understand how
 * the local pool they were billed from came about, with no per-party
 * breakdown and no money.
 */
export interface CommunitySummary {
  from: string;
  to: string;
  /** PV generated at the site over the range. */
  productionKwh: number;
  /** Energy shared locally with participants (the pool). */
  localPoolKwh: number;
  /** How many participants the pool was shared between. */
  participantCount: number;
}

/**
 * Why some of a party's consumption could not be priced: no grid-tariff
 * position was valid on a day in the range, or no neighbour-sale rate covered
 * it. Codes rather than sentences, so the page can say it in the reader's
 * language.
 */
export type PartyConsumptionWarning = "no_positions" | "no_local_rate";

/** One period of a party's consumption, and what it cost. */
export interface PartyConsumptionPeriod {
  /** Same keys as the savings series: "YYYY-MM-DD", "YYYY-MM", "YYYY-Q3", "YYYY", "YYYY-MM-DDTHH" or "overall". */
  date: string;
  /** Taken from the site's own production. */
  localKwh: number;
  /** Drawn from the grid through the shared connection. */
  gridKwh: number;
  /** What the party pays through the RCP — the invoice for this period. */
  rcpCostChf: number;
  /** Of that, the local energy at the agreed neighbour rate. */
  localEnergyChf: number;
  /**
   * Of that, the standing charges (per-day positions), pro rata to the days in
   * the period. What is left — `rcpCostChf - localEnergyChf - rcpFixedChf` —
   * is the grid energy and every per-kWh levy.
   */
  rcpFixedChf: number;
  /** The same consumption billed by the grid provider on its own connection. */
  directCostChf: number;
  /** Of that, the standing charges, each borne in full rather than shared. */
  directFixedChf: number;
  /** `directCostChf - rcpCostChf`. */
  savedChf: number;
}

export interface PartyConsumption {
  partyId: string;
  partyName: string;
  from: string;
  to: string;
  /** First and last day this party has any readings at all, whatever the range. */
  dataFrom: string | null;
  dataTo: string | null;
  totals: Omit<PartyConsumptionPeriod, "date">;
  periods: PartyConsumptionPeriod[];
  warnings: PartyConsumptionWarning[];
}
