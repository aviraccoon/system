// The scheduled job: mirror every target into this machine's directory on the
// destination remote, then report. Exits 0 when the run completed or was
// skipped, 1 on any failure; the notification carries the counts either way.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { NtfyFetcher } from "../../llm/pi/extensions/shared/ntfy";
import { type Destination, loadMachine, type Machine, type Paths, paths, type Settings, type Target } from "./config";
import {
  buildFilters,
  type FilterResult,
  type FilterStats,
  type RepoIgnores,
  renderFilter,
  slicePath,
} from "./filters";
import { guardVerdict, type ObserveDeps, observe } from "./guards";
import { acquireLock, releaseLock } from "./lock";
import { deadlockPaths, materialize } from "./materialize";
import { type NotifyOptions, notify, resolveNtfyUrl } from "./notify";
import { type Counts, parseCounts, rcloneReady, remoteConfigured, remotes, runSync, syncArgs } from "./rclone";
import { collectRepoIgnores, discoverRepos } from "./repos";

const LOG_ROTATE_BYTES = 10_000_000;

export interface RunOptions {
  dryRun?: boolean;
  /** Run only this target, by dest. */
  only?: string;
  /** Run only this destination, by name. */
  destination?: string;
  /** Debug slice: only these paths (relative to each selected target's root). */
  path?: string[];
  configDir?: string;
  platform?: NodeJS.Platform;
  /** Poll behaviour of the cloud-only fetch; tests shorten it. */
  materialize?: { intervalMs?: number; deadlineMs?: number };
}

export interface RunDeps {
  observeDeps: ObserveDeps;
  fetch: NtfyFetcher;
}

export interface GeneratedFilter {
  file: string;
  rules: FilterResult;
  repoErrors: string[];
}

/**
 * Write the filter file for one target. With `gitignore`, every repo under the
 * target contributes the paths git ignores; `~/.config/raccache/ignore` adds
 * whole trees by $HOME-relative path.
 */
export function generateFilter(target: Target, settings: Settings, p: Paths, slice: string[] = []): GeneratedFilter {
  const userIgnore = existsSync(p.ignore) ? readFileSync(p.ignore, "utf8").split("\n") : [];
  let repoIgnores: RepoIgnores[] = [];
  let repoErrors: string[] = [];
  if (target.gitignore) {
    const collected = collectRepoIgnores(target.src, discoverRepos(target.src), settings.git);
    repoIgnores = collected.ignores;
    repoErrors = collected.errors;
  }
  const rules = buildFilters({
    dest: target.dest,
    include: settings.include,
    exclude: settings.exclude,
    repoIgnores,
    userIgnore,
    slice,
  });
  // A slice gets its own file, so the target's filter is never left sliced on disk.
  const suffix = slice.length > 0 ? ".slice" : "";
  const file = join(p.dir, `filter.${target.dest.replaceAll("/", "_")}${suffix}`);
  writeFileSync(`${file}.tmp`, renderFilter(target.dest, rules.lines));
  renameSync(`${file}.tmp`, file);
  return { file, rules, repoErrors };
}

/** Log lines written after `offset`, which is a *byte* count from statSync. */
export function logLinesSince(file: string, offset: number): string[] {
  try {
    return readFileSync(file).subarray(offset).toString("utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/** Destination/target pairs for a pass, in the order the runner walks them. */
export function pairLabels(targets: Target[], destinations: Destination[]): string[] {
  return targets.flatMap((target) => destinations.map((destination) => `${destination.name}/${target.dest}`));
}

/** One line per destination, so a per-target failure still ends every pair it covers. */
export function pairMessages(destinations: Destination[], targetDest: string, message: string): string[] {
  return destinations.map((destination) => `${destination.name}/${targetDest} ${message}`);
}

/** The start line carries the pass's own pairs, so a narrowed run reports its scope. */
export function startLine(planned: string[], dryRun: boolean): string {
  const count = `${planned.length} pair${planned.length === 1 ? "" : "s"}${dryRun ? ", dry run" : ""}`;
  return `raccache start (${count}: ${planned.join(", ")})`;
}

interface RunContext {
  p: Paths;
  options: RunOptions;
  deps: RunDeps;
  machine: Machine;
  settings: Settings;
  env: NodeJS.ProcessEnv;
  ntfyUrl: string | undefined;
  title: string;
  log: (line: string) => void;
  push: (options: NotifyOptions) => Promise<void>;
  fail: (message: string) => Promise<number>;
}

interface PairOutcome {
  label: string;
  counts: Counts;
  failed: boolean;
}

function createContext(options: RunOptions, deps: RunDeps): RunContext {
  const p = paths({ platform: options.platform, dir: options.configDir });
  mkdirSync(p.dir, { recursive: true });
  mkdirSync(dirname(p.log), { recursive: true });
  const log = (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`;
    appendFileSync(p.log, `${stamped}\n`);
    // A manual run should say what it is doing; launchd redirects stdout anyway.
    if (process.stdout.isTTY) process.stdout.write(`${stamped}\n`);
  };
  const host = hostname().split(".")[0];
  const title = `raccache ${host || "run"}`;
  const machine = loadMachine(p);
  const { settings } = machine;
  const env = { ...process.env, ...machine.env };
  const ntfyUrl = machine.env.RACCACHE_NTFY_URL;
  // The push is best-effort, and whether it went out is part of the log: a log
  // with no notify line can only mean there was nothing to report.
  const push = async (notifyOptions: NotifyOptions): Promise<void> => {
    const result = await notify(p.ntfy, notifyOptions, deps.fetch);
    log(result.sent ? `notify: sent '${notifyOptions.title}'` : `notify: NOT sent (${result.reason})`);
  };
  const fail = async (message: string): Promise<number> => {
    log(`ERROR: ${message}`);
    await push({ title: `${title}: FAILED`, message, priority: "high", tags: "rotating_light", url: ntfyUrl });
    return 1;
  };
  for (const warning of machine.warnings) log(`config: ${warning}`);
  if (!resolveNtfyUrl(p.ntfy, ntfyUrl)) log("config: no ntfy URL configured - notifications stay off");
  return { p, options, deps, machine, settings, env, ntfyUrl, title, log, push, fail };
}

async function preflight(ctx: RunContext): Promise<number | undefined> {
  const ready = rcloneReady(ctx.settings.rclone, ctx.env);
  if (!ready.ok) return ctx.fail(ready.reason ?? "rclone not runnable");
  if (ctx.machine.errors.length > 0) return ctx.fail(ctx.machine.errors.join("; "));
  const configured = remotes(ctx.settings.rclone, ctx.env);
  const missing = ctx.machine.destinations.filter((destination) => !remoteConfigured(configured, destination.remote));
  if (missing.length > 0) {
    return ctx.fail(`not configured as rclone remotes: ${missing.map((d) => `${d.name} (${d.remote})`).join(", ")}`);
  }
  return undefined;
}

function guardFor(ctx: RunContext): { ok: boolean; reason?: string } {
  return guardVerdict(observe(ctx.options.platform ?? process.platform, ctx.deps.observeDeps), {
    powerGuard: ctx.settings.powerGuard,
    homeGateway: ctx.settings.homeGateway,
  });
}

function selectTargets(machine: Machine, only?: string): Target[] {
  return only ? machine.targets.filter((target) => target.dest === only) : machine.targets;
}

function selectDestinations(machine: Machine, destination?: string): Destination[] {
  return destination ? machine.destinations.filter((entry) => entry.name === destination) : machine.destinations;
}

function filterSummaryLine(dest: string, stats: FilterStats): string {
  const { include, exclude, gitignore, user, repos, slice } = stats;
  return (
    `${dest} filters: ${gitignore} from ${repos} repos, ${user} from ignore, ${exclude + include} built in` +
    `${slice > 0 ? `, ${slice} slice` : ""}`
  );
}

function logSliceWarnings(src: string, dest: string, slice: string[], log: (line: string) => void): void {
  // An entry that is not on disk here, or a directory without its trailing slash,
  // is an empty pass that rclone reports as success: say so instead.
  for (const entry of slice) {
    if (/[?*[{]/.test(entry)) continue;
    const stat = statSync(join(src, slicePath(entry)), { throwIfNoEntry: false });
    if (!stat) {
      log(`slice ${dest}: '${entry}' is not found (or not readable) under ${src}`);
    } else if (entry.endsWith("/") && !stat.isDirectory()) {
      log(`slice ${dest}: '${entry}' names a file - drop the trailing slash`);
    } else if (!entry.endsWith("/") && stat.isDirectory()) {
      log(`slice ${dest}: '${entry}' is a directory - add a trailing slash for its contents`);
    }
  }
}

async function syncPair(
  ctx: RunContext,
  target: Target,
  destination: Destination,
  filterFile: string,
  slice: string[],
): Promise<PairOutcome> {
  const label = `${destination.name}/${target.dest}`;
  const offset = statSync(ctx.p.log, { throwIfNoEntry: false })?.size ?? 0;
  const args = syncArgs({
    src: target.src,
    dest: `${destination.remote}/${target.dest}`,
    filterFile,
    logFile: ctx.p.log,
    bwLimit: ctx.settings.bwLimit,
    dryRun: ctx.options.dryRun,
    mode: destination.mode,
    slice: slice.length > 0,
    extraFlags: destination.flags,
  });
  let status = runSync(ctx.settings.rclone, args, ctx.p.log, ctx.env);
  // A cloud-only file aborts the read and with it the target's delete phase.
  // Fetch what the log named and give the sync one more pass.
  let cloudOnly: string[] = [];
  if (status !== 0 && !ctx.options.dryRun) {
    const deadlocked = deadlockPaths(logLinesSince(ctx.p.log, offset));
    if (deadlocked.length > 0) {
      const fetched = await materialize(deadlocked, {
        brctl: ctx.settings.brctl,
        env: ctx.env,
        ...ctx.options.materialize,
      });
      cloudOnly = fetched.pending;
      const readable = deadlocked.length - cloudOnly.length;
      ctx.log(
        `${label} dataless: ${deadlocked.length} named, ${readable} readable` +
          `${cloudOnly.length > 0 ? `, ${cloudOnly.length} still cloud-only` : ""}`,
      );
      // A named path that reads now earns the second pass even when the daemon had
      // nothing to fetch for it: a file can materialise between the failed read and
      // the end of the sync.
      if (readable > 0) status = runSync(ctx.settings.rclone, args, ctx.p.log, ctx.env);
    }
  }
  const counts = parseCounts(logLinesSince(ctx.p.log, offset));
  if (status === 0) {
    ctx.log(`${label} ok (${counts.copied} new, ${counts.changed} changed, ${counts.deleted} deleted)`);
    return { label, counts, failed: false };
  }
  ctx.log(
    `${label} FAILED rc=${status}${cloudOnly.length > 0 ? ` (${cloudOnly.length} file(s) still cloud-only)` : ""}`,
  );
  return { label, counts, failed: true };
}

function prepareTargetFilter(
  ctx: RunContext,
  target: Target,
  destinations: Destination[],
  slice: string[],
): GeneratedFilter | undefined {
  let filter: GeneratedFilter;
  try {
    filter = generateFilter(target, ctx.settings, ctx.p, slice);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    for (const line of pairMessages(destinations, target.dest, `FAILED to build filters: ${detail}`)) ctx.log(line);
    return undefined;
  }
  for (const warning of filter.repoErrors) ctx.log(`filters ${target.dest}: ${warning}`);
  if (filter.rules.errors.length > 0) {
    // An exclusion the config asked for cannot be honored; uploading with
    // the rules that remain would be silent data loss of intent.
    const detail = `FAILED: ${filter.rules.errors.join("; ")}`;
    for (const line of pairMessages(destinations, target.dest, detail)) ctx.log(line);
    return undefined;
  }
  return filter;
}

async function runTarget(
  ctx: RunContext,
  target: Target,
  destinations: Destination[],
  slice: string[],
): Promise<{ pairs: PairOutcome[]; failed: boolean }> {
  if (!existsSync(target.src)) {
    for (const line of pairMessages(destinations, target.dest, `SKIPPED (missing): ${target.src}`)) ctx.log(line);
    return { pairs: [], failed: false };
  }
  const midRun = guardFor(ctx);
  if (!midRun.ok) {
    for (const line of pairMessages(destinations, target.dest, `ABORTED: ${midRun.reason}`)) ctx.log(line);
    return { pairs: [], failed: true };
  }
  const filter = prepareTargetFilter(ctx, target, destinations, slice);
  if (!filter) return { pairs: [], failed: true };
  ctx.log(filterSummaryLine(target.dest, filter.rules.stats));
  logSliceWarnings(target.src, target.dest, slice, ctx.log);

  const pairs: PairOutcome[] = [];
  for (const destination of destinations) {
    pairs.push(await syncPair(ctx, target, destination, filter.file, slice));
  }
  return { pairs, failed: pairs.some((pair) => pair.failed) };
}

function sumCounts(pairs: PairOutcome[]): Counts {
  return pairs.reduce<Counts>(
    (sum, pair) => ({
      copied: sum.copied + pair.counts.copied,
      changed: sum.changed + pair.counts.changed,
      deleted: sum.deleted + pair.counts.deleted,
    }),
    { copied: 0, changed: 0, deleted: 0 },
  );
}

function breakdownLines(pairs: PairOutcome[]): string {
  return pairs
    .filter((pair) => pair.counts.copied + pair.counts.changed + pair.counts.deleted > 0)
    .map(
      (pair) =>
        `${pair.label}: ${pair.counts.copied} new, ${pair.counts.changed} changed, ${pair.counts.deleted} deleted`,
    )
    .join("\n");
}

async function reportSummary(
  ctx: RunContext,
  pairs: PairOutcome[],
  destinations: Destination[],
  rc: number,
  startTs: number,
): Promise<void> {
  const total = sumCounts(pairs);
  const took = Math.round((Date.now() - startTs) / 1000);
  ctx.log(
    `raccache done rc=${rc} (${total.copied} new, ${total.changed} changed, ${total.deleted} deleted in ${took}s)`,
  );
  const breakdown = breakdownLines(pairs);
  const suffix = `${ctx.options.dryRun ? " (dry run)" : ""}`;
  const totals = `${total.copied} new, ${total.changed} changed, ${total.deleted} deleted`;
  if (rc !== 0) {
    await ctx.push({
      title: `${ctx.title}: FAILED`,
      message: `rc=${rc} after ${took}s — ${totals}${suffix}. Log: ${ctx.p.log}${breakdown ? `\n${breakdown}` : ""}`,
      priority: "high",
      tags: "rotating_light",
      url: ctx.ntfyUrl,
    });
    return;
  }
  if (breakdown) {
    await ctx.push({
      title: `${ctx.title}: ${totals}`,
      message: `uploaded to ${destinations.map((d) => d.name).join(", ")} in ${took}s${suffix}\n${breakdown}`,
      url: ctx.ntfyUrl,
    });
  }
}

export async function runBackup(options: RunOptions = {}, deps: RunDeps): Promise<number> {
  const ctx = createContext(options, deps);
  const blocked = await preflight(ctx);
  if (blocked !== undefined) return blocked;

  if (existsSync(ctx.p.pause)) {
    ctx.log(`paused: ${ctx.p.pause} exists - skipping (remove the file to resume)`);
    return 0;
  }

  const lock = acquireLock(ctx.p.lock);
  if (!lock.acquired) {
    ctx.log(`${lock.reason} - skipping`);
    return 0;
  }
  try {
    const size = statSync(ctx.p.log, { throwIfNoEntry: false })?.size ?? 0;
    if (size > LOG_ROTATE_BYTES) renameSync(ctx.p.log, `${ctx.p.log}.1`);

    const start = guardFor(ctx);
    if (!start.ok) {
      ctx.log(`skip: guard condition not met at start (${start.reason})`);
      return 0;
    }

    const targets = selectTargets(ctx.machine, options.only);
    const destinations = selectDestinations(ctx.machine, options.destination);
    if (options.only && targets.length === 0) return ctx.fail(`no target named '${options.only}'`);
    if (options.destination && destinations.length === 0)
      return ctx.fail(`no destination named '${options.destination}'`);

    const planned = pairLabels(targets, destinations);
    const slice = options.path ?? [];
    ctx.log(startLine(planned, options.dryRun === true));
    if (slice.length > 0) ctx.log(`slice: ${slice.join(", ")}`);
    const startTs = Date.now();
    let rc = 0;
    const pairs: PairOutcome[] = [];

    for (const target of targets) {
      const result = await runTarget(ctx, target, destinations, slice);
      if (result.failed) rc = 1;
      pairs.push(...result.pairs);
    }

    await reportSummary(ctx, pairs, destinations, rc, startTs);
    return rc;
  } finally {
    releaseLock(ctx.p.lock);
  }
}
