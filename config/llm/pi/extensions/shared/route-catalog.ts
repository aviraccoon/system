/**
 * One route as the `/router` surface reads it, whatever router it came from.
 *
 * `model` is the checkpoint (not the route id), so rows from different routers
 * can be grouped and compared without comparing two snapshots of the same
 * family by accident. `source` is the router that serves it: a merged list has
 * to say where a row came from, and a pinned id has to be callable as-is.
 */

import type { ModelHandling } from "./model-tags";
import { costForMix, type MixShares } from "./session-workload";
import { type Column, formatRow } from "./table";

export interface Route {
  /** Model id the router selects; an endpoint pin, when present, is in `pin`. */
  id: string;
  /** Checkpoint this route serves, router-independent. */
  model: string;
  /** Router source that serves it. */
  source: string;
  /** Host serving the model, as a person reads it. */
  provider: string;
  country?: string;
  quant?: string;
  inputPerM: number;
  outputPerM: number;
  /** Undefined when the route lists no cache tier; that is not a free tier. */
  cacheReadPerM?: number;
  /** Measured by the router on its own traffic, not by the caller. */
  tokensPerSecond?: number;
  /** Window the throughput figure covers (for example `30m` or `1d`). */
  speedWindow?: string;
  /** Median time to first token in milliseconds, when measured. */
  ttftMs?: number;
  contextLength?: number;
  /** Full endpoint slug the request will be pinned to. Set on gateway endpoints
   * whose upstream host is chosen by the request payload instead of the model id. */
  pin?: string;
  /** Endpoint policy flags reported by a source that gates endpoints on data
   * policy; unset when the source does not report them. */
  zdrEligible?: boolean;
  safetyRetention?: boolean;
  /** False when the endpoint is listed but not serving; absent means not reported. */
  up?: boolean;
  /** Service tier (`flex`, `priority`, `batch`, `economy`); absent is standard. */
  tier?: string;
  /** Undiscounted rates while a campaign applies; undefined when there is none. */
  listInputPerM?: number;
  listOutputPerM?: number;
  discountPercent?: number;
  /** When the campaign ends, so a ranking can say how long it holds. */
  discountEndsAt?: string;
  /** Recurring window summary ("50% 22:00-06:00 Europe/Berlin"); a note, never scored. */
  priceNote?: string;
  /** What this route's host records, so a policy and a row read the same facts. */
  handling?: ModelHandling;
}

/** Can something other than the host you are naming read what you send? This is
 * separate from where inference runs, so an EU host can still hand content on. */
export function onwardFrom(handling: ModelHandling | undefined): "none" | "unknown" | "reads" {
  const fields = [handling?.subprocessors, handling?.thirdParty];
  if (fields.includes("reads")) return "reads";
  if (fields.includes(undefined) || fields.includes("unrecorded")) return "unknown";
  return "none";
}

function formatPrice(perMillion: number): string {
  return `$${perMillion.toFixed(3)}`;
}

/** Some catalogues quote a price as a per-token string; a route reads $/M.
 * A missing, blank, unparseable or negative (dynamic) value is unknown. */
export function pricePerMillion(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return value * 1_000_000;
}

/** Quantization segments inside an endpoint tag are already shown in the quant
 * column, so the label drops them; the provider slug is dropped too. */
const QUANT_SEGMENTS: ReadonlySet<string> = new Set([
  "int4",
  "int8",
  "fp4",
  "mxfp4",
  "nvfp4",
  "fp6",
  "fp8",
  "mxfp8",
  "fp16",
  "bf16",
  "fp32",
  "unknown",
]);

/** A gateway endpoint's label: `model~suffix`, where suffix is the tag's
 * remaining segments after the provider slug and quantization. */
export function compactEndpointLabel(modelId: string, tag: string): string {
  const segments = tag
    .split("/")
    .slice(1)
    .filter((segment) => segment !== "" && !QUANT_SEGMENTS.has(segment));
  return segments.length === 0 ? modelId : `${modelId}~${segments.join("/")}`;
}

/** The id a row shows: the route id, or the compact gateway endpoint label
 * when the route pins a request-level endpoint. */
export function routeLabel(route: Pick<Route, "id" | "pin">): string {
  return route.pin === undefined ? route.id : compactEndpointLabel(route.id, route.pin);
}

/** The name a notice uses: `source/id pinned endpoint` for a pinned route, the id otherwise. */
export function routeReference(route: Pick<Route, "source" | "id" | "pin">): string {
  return route.pin === undefined ? route.id : `${route.source}/${route.id} pinned ${route.pin}`;
}

/** The data-policy mark beside a gateway endpoint label; undefined for routes
 * that are not endpoint-pinned. */
export function zdrMark(route: Pick<Route, "pin" | "zdrEligible" | "safetyRetention">): string | undefined {
  if (route.pin === undefined) return undefined;
  if (route.zdrEligible === undefined) return "zdr?";
  if (!route.zdrEligible) return "no-zdr";
  return route.safetyRetention === true ? "zdr-sr" : "zdr";
}

/** A down route (`up === false`) sorts after every up route, whatever the metric. */
export function upRank(route: Pick<Route, "up">): number {
  return route.up === false ? 1 : 0;
}

/** Deterministic tie-break for two routes that share a checkpoint id. */
export function compareRoutes(a: Route, b: Route): number {
  return (
    upRank(a) - upRank(b) ||
    a.id.localeCompare(b.id) ||
    (a.pin ?? "").localeCompare(b.pin ?? "") ||
    a.provider.localeCompare(b.provider)
  );
}

function formatTtft(ms: number | undefined): string {
  if (ms === undefined) return "-";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function formatSpeed(route: Route): string {
  if (route.tokensPerSecond === undefined) return "-";
  const speed = `${Math.round(route.tokensPerSecond)} t/s`;
  return route.speedWindow === undefined ? speed : `${speed} ${route.speedWindow}`;
}

function formatContext(tokens: number | undefined): string {
  if (tokens === undefined) return "-";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

/** A price cell is `$`, the dollars and three decimals: six characters up to
 * `$9.999`, eight at `$999.999`. An absent rate sits right-aligned in its
 * six-character slot, under the decimals of a real price. */
function priceCell(perMillion?: number): string {
  return perMillion === undefined ? "-".padStart(6) : formatPrice(perMillion);
}

function monthDay(iso: string): string {
  return Number.isFinite(Date.parse(iso)) ? iso.slice(5, 10) : iso;
}

/** One row, one line. `-` in the cache column means the route lists no cache
 * tier, which is not a free tier; a zero rate prints as `$0.000` because it is a
 * real price. The blend cell is the cost of a million tokens at the session
 * mix, or `-` when no workload is known. The onward column distinguishes a
 * recorded no-subprocessor answer (`-`) from one that was never recorded
 * (`sub?`) and one that may read content (`sub!`); a campaign carries its list
 * rates and end date so the discount can be judged. Tier and campaign are
 * free-width, so an empty one costs no padding; the id column is free-width
 * too. The rate cell is 20 characters by construction (three one-digit rates
 * and two slashes) and a two- or three-digit rate pushes the row rather than
 * being cut. Every other column pads, so an absent value cannot shift the row. */
export function formatRoute(route: Route, shares?: MixShares): string {
  const cache = priceCell(route.cacheReadPerM);
  const campaign =
    route.discountPercent === undefined
      ? ""
      : [
          `-${route.discountPercent}%`,
          route.listInputPerM === undefined || route.listOutputPerM === undefined
            ? ""
            : `list ${formatPrice(route.listInputPerM)}/${formatPrice(route.listOutputPerM)}`,
          route.discountEndsAt === undefined ? "" : `until ${monthDay(route.discountEndsAt)}`,
        ]
          .filter((part) => part !== "")
          .join(" ");
  const access = onwardFrom(route.handling);
  const onward = access === "none" ? "-" : access === "unknown" ? "sub?" : "sub!";
  const note = route.priceNote === undefined ? "" : `  (${route.priceNote})`;
  const mark = zdrMark(route);
  const down = route.up === false ? " DOWN" : "";
  const label = `${routeLabel(route)}${mark === undefined ? "" : ` ${mark}`}${down}${note ? `  ${note}` : ""}`;
  return formatRow(
    [
      route.source,
      route.provider,
      route.country ?? "--",
      route.quant ?? "?",
      route.tier ?? "",
      `${priceCell(route.inputPerM)}/${priceCell(route.outputPerM)}/${cache}`,
      priceCell(shares ? costForMix(route, shares) : undefined),
      campaign,
      onward,
      formatTtft(route.ttftMs),
      formatSpeed(route),
      formatContext(route.contextLength),
      label,
    ],
    COLUMNS,
  );
}

const COLUMNS: readonly Column[] = [
  { width: 10 },
  { width: 20 },
  { width: 3 },
  { width: 5, truncate: true },
  {},
  {},
  { width: 6 },
  {},
  { width: 4 },
  { width: 6 },
  { width: 11 },
  { width: 5 },
  {},
];

/** Cheapest input first. A route that is on record as having no subprocessor read
 * wins a price tie over one whose stance was never recorded, so an unanswered
 * question never wins by default. Ties then break on id, so two runs over the
 * same data print the same list. */
export function sortRoutes(routes: Route[]): Route[] {
  const rank = { none: 0, unknown: 1, reads: 2 } as const;
  return [...routes].sort(
    (a, b) =>
      upRank(a) - upRank(b) ||
      a.inputPerM - b.inputPerM ||
      rank[onwardFrom(a.handling)] - rank[onwardFrom(b.handling)] ||
      compareRoutes(a, b),
  );
}

export interface ScoreWeights {
  price: number;
  speed: number;
}

/** Cost is the axis that compounds and speed is the one that costs wall clock;
 * equal-ish weight is the starting point, and the sort key is visible so it can
 * be argued with. */
export const DEFAULT_WEIGHTS: ScoreWeights = { price: 0.55, speed: 0.45 };

export interface ScoredRoute {
  route: Route;
  score: number;
  /** Price ratio against the cheapest priced route: 1 for the cheapest or a free
   * row. A route with no positive price anywhere in the set scores 0. */
  priceRatio: number;
}

/**
 * Rank by a weighted harmonic mean of two ratio-normalized axes: the cost of a
 * million tokens at the caller's mix (output price when no mix is known) and
 * measured throughput.
 *
 * The harmonic mean is the point, not a detail: among routes that have a price
 * and a measured throughput, one that is cheaper and no slower always ranks
 * higher, and the two axes trade off inside the mean. Ratios are against the
 * best candidate in the set, so no threshold is enshrined and the same list
 * always yields the same order.
 *
 * Price is the cost of a million tokens at the caller's mix when shares are
 * given, and the output price otherwise. Input and cache rates are on the row
 * regardless, because a route with no cache tier bills cached tokens at its
 * input rate, which is what makes the mix matter.
 *
 * A route with no measured throughput scores 0 on the speed axis rather than the
 * slowest measured one: any positive ratio would let an unmeasured host win on
 * price. When no route in the set is measured, speed cannot separate them, so the
 * order falls back to the price axis alone.
 */
export function rankRoutes(
  routes: Route[],
  weights: ScoreWeights = DEFAULT_WEIGHTS,
  shares?: MixShares,
): ScoredRoute[] {
  if (routes.length === 0) return [];
  const priceAxis = (route: Route): number => (shares ? costForMix(route, shares) : route.outputPerM);
  // A free route is free; it must not normalize every other route to zero, so
  // the ratio is taken against the cheapest positive price and a zero takes 1.
  const priced = routes.map(priceAxis).filter((price) => Number.isFinite(price) && price > 0);
  const cheapest = priced.length > 0 ? Math.min(...priced) : undefined;
  const measured = routes
    .map((route) => route.tokensPerSecond)
    .filter((tps): tps is number => tps !== undefined && tps > 0);
  const fastest = measured.length > 0 ? Math.max(...measured) : undefined;

  const scored = routes.map((route): ScoredRoute => {
    const pricePerM = priceAxis(route);
    const priceRatio = pricePerM === 0 ? 1 : cheapest !== undefined ? cheapest / pricePerM : 0;
    const speed = route.tokensPerSecond;
    const speedRatio = fastest !== undefined && speed !== undefined && speed > 0 ? speed / fastest : 0;
    const denominator = weights.price / (priceRatio || Number.EPSILON) + weights.speed / (speedRatio || Number.EPSILON);
    const score =
      fastest === undefined ? priceRatio : denominator > 0 ? (weights.price + weights.speed) / denominator : 0;
    return { route, score, priceRatio };
  });

  return scored.sort(
    (a, b) => upRank(a.route) - upRank(b.route) || b.score - a.score || compareRoutes(a.route, b.route),
  );
}

/** What pi's `models` entry needs. Structural, so a source module can produce it
 * without importing pi. */
export interface PiModel {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  /** Where this route runs and what its host records, carried onto the model so
   * a policy reads one endpoint instead of its vendor. Absent when the
   * catalogue publishes no handling data. */
  handling?: ModelHandling;
}
