// Command implementations. All I/O goes through Deps so tests inject stubs.

import type { HarvestClient, HarvestCompany, HarvestUser, ProjectAssignment, TimeEntry } from "./api";
import type { Alias, HarvestCache, HarvestConfig } from "./config";
import { BACKUP_DIR, backupPath, isFresh } from "./config";
import {
  buildCreateEntryBody,
  clockTime,
  entryElapsed,
  entryElapsedMs,
  formatElapsedMs,
  formatHours,
  formatMoney,
  localDateString,
  parseHours,
  weekDates,
  withNotes,
} from "./format";
import { formatCandidates, matchOne } from "./resolve";

const DAY = 24 * 3600_000;
const WEEK = 7 * DAY;

export interface Deps {
  getApi(): HarvestClient;
  cfg: HarvestConfig;
  cache: HarvestCache;
  saveCache(next: HarvestCache): void;
  saveConfig(next: HarvestConfig): void;
  writeBackup(path: string, content: string): void;
  now: Date;
}

interface BackupSnapshot {
  version: 1;
  fetchedAt: string;
  user: HarvestUser;
  company: HarvestCompany;
  projectAssignments: ProjectAssignment[];
  timeEntries: TimeEntry[];
}

export interface CmdResult {
  text: string;
  json: unknown;
}

function remember(deps: Deps, key: string): void {
  deps.cache.fetchedAt = { ...deps.cache.fetchedAt, [key]: deps.now.getTime() };
}

async function ensureMe(deps: Deps) {
  if (deps.cache.me) return deps.cache.me;
  const me = await deps.getApi().me();
  deps.cache.me = me;
  remember(deps, "me");
  deps.saveCache(deps.cache);
  return me;
}

async function ensureTimerMode(deps: Deps): Promise<boolean> {
  if (deps.cache.timestampTimers !== undefined && isFresh(deps.cache, "company", WEEK, deps.now.getTime())) {
    return deps.cache.timestampTimers;
  }
  const company = await deps.getApi().company();
  deps.cache.timestampTimers = company.wants_timestamp_timers;
  deps.cache.currencyCode = company.currency ? company.currency.toUpperCase() : null;
  remember(deps, "company");
  deps.saveCache(deps.cache);
  return company.wants_timestamp_timers;
}

async function ensureCurrency(deps: Deps): Promise<string | null> {
  await ensureTimerMode(deps);
  return deps.cache.currencyCode ?? null;
}

async function ensureProjects(deps: Deps, force = false): Promise<NonNullable<HarvestCache["projects"]>> {
  if (force || !deps.cache.projects || !isFresh(deps.cache, "projects", DAY, deps.now.getTime())) {
    // Members can't list account projects; their own project assignments carry
    // everything a personal CLI needs (projects + tasks per project).
    const assignments = await deps.getApi().projectAssignments();
    deps.cache.projects = assignments
      .filter((a) => a.is_active)
      .map((a) => ({ id: a.project.id, name: a.project.name, code: a.project.code, client: a.client?.name ?? null }));
    const tasksByProject: Record<string, { id: number; name: string }[]> = {};
    for (const a of assignments) {
      tasksByProject[String(a.project.id)] = a.task_assignments
        .filter((t) => t.is_active)
        .map((t) => ({ id: t.task.id, name: t.task.name }));
    }
    deps.cache.tasksByProject = tasksByProject;
    remember(deps, "projects");
    deps.saveCache(deps.cache);
  }
  return deps.cache.projects ?? [];
}

async function ensureTasks(deps: Deps, projectId: number): Promise<{ id: number; name: string }[]> {
  await ensureProjects(deps);
  return deps.cache.tasksByProject?.[String(projectId)] ?? [];
}

function fail(message: string): never {
  throw new Error(message);
}

function parseEntryId(input: string): number {
  const id = Number(input);
  if (!Number.isInteger(id) || id <= 0) fail(`bad entry id "${input}"`);
  return id;
}

function parsePositiveHours(input: string): number {
  const hours = parseHours(input);
  if (hours === null || hours <= 0) fail(`bad hours "${input}" (use e.g. 1.5, 1:30, 90m)`);
  return hours;
}

function countPhrase(count: number): string {
  return `${count} ${count === 1 ? "entry" : "entries"}`;
}

/** True when the note contains an http(s) URL. */
export function noteHasLink(note: string | null | undefined): boolean {
  return note !== null && note !== undefined && /https?:\/\//.test(note);
}

/**
 * Warning lines appended after create/update when the resulting note has no
 * link and requireNoteLinks is on. The entry exists either way — the warning
 * points at the fix instead of blocking.
 */
function noteLinkWarnings(cfg: HarvestConfig, entry: TimeEntry): string[] {
  if (cfg.requireNoteLinks !== true || noteHasLink(entry.notes)) return [];
  return [
    `⚠ note has no link (requireNoteLinks) — fix with: harvest edit ${entry.id} -n "<note with the work-thread link>"`,
  ];
}

interface Target {
  projectId: number;
  projectName: string;
  taskId: number;
  taskName: string;
}

/**
 * Alias-first project lookup, shared by every command that takes a project
 * query: the alias name wins, otherwise a fuzzy match (fresh-cache retry on
 * a miss).
 */
async function resolveProjectRef(
  deps: Deps,
  projectQuery: string,
): Promise<{ id: number; name: string; viaAlias: Alias | null }> {
  const alias = deps.cfg.aliases[projectQuery.trim().toLowerCase()];
  if (alias) return { id: alias.projectId, name: alias.projectName, viaAlias: alias };
  const projects = await ensureProjects(deps);
  let hit = matchOne(projectQuery, projects);
  if (hit.kind === "none") hit = matchOne(projectQuery, await ensureProjects(deps, true));
  if (hit.kind === "none") {
    fail(`no project matching "${projectQuery}". Known projects:\n${formatCandidates(await ensureProjects(deps))}`);
  }
  if (hit.kind === "ambiguous") {
    fail(`ambiguous project "${projectQuery}":\n${formatCandidates(hit.candidates)}`);
  }
  return { id: hit.item.id, name: hit.item.name, viaAlias: null };
}

/** Resolve a user-typed name like "acme" or "Acme Website" to project + task ids. Alias names win. */
async function resolveProjectAndTask(deps: Deps, projectQuery: string, taskQuery?: string): Promise<Target> {
  const ref = await resolveProjectRef(deps, projectQuery);
  const projectId = ref.id;
  const projectName = ref.name;

  if (!taskQuery && ref.viaAlias?.taskId) {
    return { projectId, projectName, taskId: ref.viaAlias.taskId, taskName: ref.viaAlias.taskName ?? "" };
  }

  const tasks = await ensureTasks(deps, projectId);
  if (taskQuery) {
    const hit = matchOne(taskQuery, tasks);
    if (hit.kind === "none")
      fail(`no task matching "${taskQuery}" on ${projectName}. Tasks:\n${formatCandidates(tasks)}`);
    if (hit.kind === "ambiguous")
      fail(`ambiguous task "${taskQuery}" on ${projectName}:\n${formatCandidates(hit.candidates)}`);
    return { projectId, projectName, taskId: hit.item.id, taskName: hit.item.name };
  }
  if (tasks.length === 1 && tasks[0]) {
    return { projectId, projectName, taskId: tasks[0].id, taskName: tasks[0].name };
  }
  fail(`no task given for ${projectName} and ${tasks.length} tasks are assigned. Tasks:\n${formatCandidates(tasks)}`);
}

async function runningEntries(deps: Deps): Promise<TimeEntry[]> {
  const me = await ensureMe(deps);
  return deps.getApi().timeEntries({ user_id: me.id, is_running: true });
}

async function todayEntries(deps: Deps): Promise<TimeEntry[]> {
  const me = await ensureMe(deps);
  const today = localDateString(deps.now);
  return deps.getApi().timeEntries({ user_id: me.id, from: today, to: today });
}

function entryLabel(e: TimeEntry): string {
  const client = e.client?.name ? `${e.client.name} / ` : "";
  return `${client}${e.project.name} / ${e.task.name}`;
}

function totalHours(entries: TimeEntry[]): number {
  return entries.reduce((sum, e) => sum + e.hours, 0);
}

interface MoneySum {
  hours: number;
  ratedHours: number;
  amount: number;
}

/** Rate for an entry: config wins, entry rate fallback. Null = no rate known. */
function entryRate(cfg: HarvestConfig, e: TimeEntry): number | null {
  if (cfg.hourlyRate !== undefined) return cfg.hourlyRate;
  return e.billable_rate;
}

function sumMoney(entries: TimeEntry[], cfg: HarvestConfig): MoneySum {
  const sum: MoneySum = { hours: 0, ratedHours: 0, amount: 0 };
  for (const e of entries) {
    sum.hours += e.hours;
    const rate = entryRate(cfg, e);
    if (rate !== null) {
      sum.amount += e.hours * rate;
      sum.ratedHours += e.hours;
    }
  }
  return sum;
}

/** " — 12 345.00 CZK" suffix, or "" when concealed / unrated / currency unknown. */
function moneySuffix(
  sum: MoneySum,
  currency: string | null,
  cfg: HarvestConfig,
  conceal: boolean,
  withRate = false,
): string {
  if (conceal || currency === null || sum.ratedHours <= 0) return "";
  const rateNote = withRate && cfg.hourlyRate !== undefined ? ` (rate ${cfg.hourlyRate})` : "";
  return ` — ${formatMoney(sum.amount, currency)}${rateNote}`;
}

/**
 * One entry line for the list views. The id leads so every edit/delete target
 * is visible without a --json detour; notes render in full.
 */
function entryLines(e: TimeEntry, deps: Deps, currency: string | null, conceal: boolean): string[] {
  const money = moneySuffix(sumMoney([e], deps.cfg), currency, deps.cfg, conceal);
  const marker = e.is_running ? " ▶" : "";
  return withNotes(`  ${e.id}  ${formatHours(e.hours)}${marker}  ${entryLabel(e)}${money}`, e.notes);
}

function sortedEntryLines(entries: TimeEntry[], deps: Deps, currency: string | null, conceal: boolean): string[] {
  return [...entries].sort((a, b) => a.id - b.id).flatMap((e) => entryLines(e, deps, currency, conceal));
}

async function stopRunning(deps: Deps): Promise<TimeEntry[]> {
  const running = await runningEntries(deps);
  const stopped: TimeEntry[] = [];
  for (const entry of running) {
    stopped.push(await deps.getApi().stopEntry(entry.id));
  }
  return stopped;
}

function elapsedFields(
  entry: TimeEntry,
  nowMs: number,
): { elapsed: string; totalElapsed: string | null; elapsedLabel: string } {
  const elapsedMs = entryElapsedMs(entry, nowMs);
  if (elapsedMs === null) return { elapsed: "?", totalElapsed: null, elapsedLabel: "?" };
  const elapsed = formatElapsedMs(elapsedMs);
  const totalElapsed = formatElapsedMs(entry.hours_without_timer * 3600_000 + elapsedMs);
  const elapsedLabel = entry.hours_without_timer > 0 ? `${totalElapsed} (${elapsed} running)` : elapsed;
  return { elapsed, totalElapsed, elapsedLabel };
}

function timerSince(entry: TimeEntry): string {
  if (entry.timer_started_at) return `since ${clockTime(new Date(entry.timer_started_at))}`;
  if (entry.started_time) return `since ${entry.started_time}`;
  return "";
}

function staleSuffix(entry: TimeEntry, now: Date): string {
  return entry.spent_date !== localDateString(now) ? ` — STALE (started ${entry.spent_date}, run harvest stop)` : "";
}

export async function cmdStatus(deps: Deps, opts: { conceal?: boolean } = {}): Promise<CmdResult> {
  const conceal = opts.conceal === true;
  const running = await runningEntries(deps);
  const today = await todayEntries(deps);
  const currency = await ensureCurrency(deps);
  const lines: string[] = [];
  let runningJson: Record<string, unknown> | null = null;
  const runningEntry = running[0];
  if (runningEntry) {
    const { elapsed, totalElapsed, elapsedLabel } = elapsedFields(runningEntry, deps.now.getTime());
    lines.push(
      `▶ ${entryLabel(runningEntry)} ${elapsedLabel} ${timerSince(runningEntry)}${staleSuffix(runningEntry, deps.now)}`.trimEnd(),
    );
    if (runningEntry.notes) lines.push(`  ${runningEntry.notes}`);
    runningJson = { ...runningEntry, elapsed, totalElapsed };
  } else {
    lines.push("no timer running");
  }
  const todaySum = sumMoney(today, deps.cfg);
  lines.push(
    `today: ${formatHours(todaySum.hours)} (${countPhrase(today.length)})${moneySuffix(todaySum, currency, deps.cfg, conceal)}`,
  );
  for (const e of sortedEntryLines(today, deps, currency, conceal)) lines.push(e);
  return {
    text: lines.join("\n"),
    json: { running: runningJson, today, total: totalHours(today), totalAmount: todaySum.amount },
  };
}

/** Parse an --offset duration ("25m", "1:30", "1h30m") to hours; must be > 0. */
function parseOffsetHours(input: string): number {
  const h = parseHours(input);
  if (h === null || h <= 0) fail(`bad offset "${input}" (use e.g. 25m, 1:30, 1h30m)`);
  return h;
}

export async function cmdStart(
  deps: Deps,
  projectQuery: string,
  taskQuery?: string,
  notes?: string,
  opts: { offset?: string } = {},
): Promise<CmdResult> {
  // Validate before any API work (same fail-fast order as cmdLog's hours).
  const offsetHours = opts.offset !== undefined ? parseOffsetHours(opts.offset) : undefined;
  const target = await resolveProjectAndTask(deps, projectQuery, taskQuery);
  const stopped = await stopRunning(deps);
  const timestampTimers = await ensureTimerMode(deps);
  let entry = await deps.getApi().createTimeEntry(
    buildCreateEntryBody({
      timestampTimers,
      projectId: target.projectId,
      taskId: target.taskId,
      spentDate: localDateString(deps.now),
      notes,
      // Timestamp accounts backdate natively via started_time.
      hours: timestampTimers ? offsetHours : undefined,
      now: deps.now,
    }),
  );
  let headStart = "";
  if (!timestampTimers && offsetHours !== undefined) {
    // Base hours on a running timer: the server records the patch as
    // hours_without_timer and keeps the timer ticking on top.
    entry = await deps.getApi().request<TimeEntry>("PATCH", `/time_entries/${entry.id}`, { hours: offsetHours });
    headStart = ` (+${formatHours(offsetHours)} head start)`;
  }
  const lines: string[] = [];
  for (const s of stopped) lines.push(`■ stopped ${entryLabel(s)} (id ${s.id}) at ${formatHours(s.hours)}`);
  lines.push(
    ...withNotes(`▶ ${entryLabel(entry)} (id ${entry.id}) — started ${clockTime(deps.now)}${headStart}`, notes ?? null),
  );
  lines.push(...noteLinkWarnings(deps.cfg, entry));
  return { text: lines.join("\n"), json: { entry, stopped } };
}

export async function cmdStop(deps: Deps): Promise<CmdResult> {
  const running = await runningEntries(deps);
  if (running.length === 0) fail("no running timer");
  const stopped: TimeEntry[] = [];
  for (const entry of running) {
    stopped.push(await deps.getApi().stopEntry(entry.id));
  }
  return {
    text: stopped.map((s) => `■ ${entryLabel(s)} (id ${s.id}) — stopped at ${formatHours(s.hours)}`).join("\n"),
    json: { stopped },
  };
}

/**
 * Most recently touched stopped entry. Harvest exposes no stop timestamp, so
 * updated_at is the closest proxy, with id (creation order) as tie-break.
 */
function lastStopped(entries: TimeEntry[]): TimeEntry | undefined {
  return [...entries]
    .filter((e) => !e.is_running)
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || b.id - a.id)[0];
}

/**
 * Continue a stopped entry: the restart endpoint reopens it, so its project,
 * task, note and hours carry over instead of a pause splitting one thread
 * into two entries. No id means today's stopped entry touched most recently.
 */
export async function cmdResume(deps: Deps, entryId?: string): Promise<CmdResult> {
  let target: TimeEntry;
  if (entryId !== undefined) {
    const id = parseEntryId(entryId);
    target = await deps.getApi().timeEntry(id);
  } else {
    const candidate = lastStopped(await todayEntries(deps));
    if (!candidate) fail("no stopped entry today (pass an entry id, or use harvest start)");
    target = candidate;
  }
  if (target.is_running) {
    const elapsed = entryElapsed(target, deps.now.getTime()) ?? "?";
    return {
      text: withNotes(
        `▶ already running: ${entryLabel(target)} (id ${target.id}) — ${elapsed} elapsed`,
        target.notes,
      ).join("\n"),
      json: { entry: target, stopped: [] },
    };
  }
  const stopped = await stopRunning(deps);
  const entry = await deps.getApi().restartEntry(target.id);
  const lines: string[] = [];
  for (const s of stopped) lines.push(`■ stopped ${entryLabel(s)} (id ${s.id}) at ${formatHours(s.hours)}`);
  lines.push(
    ...withNotes(
      `▶ resumed ${entryLabel(entry)} (${entry.spent_date}, id ${entry.id}) — ${formatHours(entry.hours)} so far, started ${clockTime(deps.now)}`,
      entry.notes,
    ),
  );
  return { text: lines.join("\n"), json: { entry, stopped } };
}

export async function cmdLog(
  deps: Deps,
  hoursInput: string,
  projectQuery: string,
  taskQuery?: string,
  date?: string,
  notes?: string,
): Promise<CmdResult> {
  const hours = parsePositiveHours(hoursInput);
  const target = await resolveProjectAndTask(deps, projectQuery, taskQuery);
  const timestampTimers = await ensureTimerMode(deps);
  const entry = await deps.getApi().createTimeEntry(
    buildCreateEntryBody({
      timestampTimers,
      projectId: target.projectId,
      taskId: target.taskId,
      spentDate: date ?? localDateString(deps.now),
      notes,
      hours,
      now: deps.now,
    }),
  );
  const lines = withNotes(
    `logged ${formatHours(hours)} → ${entryLabel(entry)} (${entry.spent_date}, id ${entry.id})`,
    entry.notes,
    "",
  );
  lines.push(...noteLinkWarnings(deps.cfg, entry));
  return {
    text: lines.join("\n"),
    json: { entry },
  };
}

/**
 * Project/task target for an edit move. Project: resolveProjectRef (alias
 * wins, id or fuzzy name). Task: an explicit --task wins; otherwise the
 * entry's task when the target project has it assigned (task ids are
 * account-global, so projects sharing a task set carry it over); otherwise
 * the project's single assigned task; otherwise fail — task sets differ
 * across projects, so guessing is not safe.
 */
async function resolveEditTarget(
  deps: Deps,
  entry: TimeEntry,
  opts: { project?: string; task?: string },
): Promise<{ projectId: number; taskId: number }> {
  const ref =
    opts.project !== undefined
      ? await resolveProjectRef(deps, opts.project)
      : { id: entry.project.id, name: entry.project.name };
  const tasks = await ensureTasks(deps, ref.id);
  if (opts.task !== undefined) {
    const hit = matchOne(opts.task, tasks);
    if (hit.kind === "none") fail(`no task matching "${opts.task}" on ${ref.name}. Tasks:\n${formatCandidates(tasks)}`);
    if (hit.kind === "ambiguous")
      fail(`ambiguous task "${opts.task}" on ${ref.name}:\n${formatCandidates(hit.candidates)}`);
    return { projectId: ref.id, taskId: hit.item.id };
  }
  if (tasks.some((t) => t.id === entry.task.id)) return { projectId: ref.id, taskId: entry.task.id };
  if (tasks.length === 1 && tasks[0]) return { projectId: ref.id, taskId: tasks[0].id };
  fail(`task "${entry.task.name}" is not on ${ref.name} and no --task given. Tasks:\n${formatCandidates(tasks)}`);
}

function reorderBlocker(entry: TimeEntry): string | null {
  if (entry.is_running) return "running";
  if (entry.is_locked) return "locked";
  if (entry.is_billed) return "billed";
  if (entry.approval_status !== "unsubmitted") return `approval status ${entry.approval_status}`;
  return null;
}

/**
 * Reorder server-side by recreating the affected suffix of the day in the new
 * order, then deleting the old entries. New entries are created first so a
 * failure never leaves fewer entries than before.
 */
function planReorder(
  current: TimeEntry[],
  spentDate: string,
  entryId: number,
  anchorId: number,
  position: "before" | "after",
): { desired: TimeEntry[]; firstDiff: number } {
  const targetEntry = current.find((e) => e.id === entryId);
  if (!targetEntry) fail(`entry ${entryId} is not on ${spentDate}`);
  const anchorEntry = current.find((e) => e.id === anchorId);
  if (!anchorEntry) fail(`entry ${anchorId} is not on ${spentDate}`);
  const others = current.filter((e) => e.id !== entryId);
  const anchorIndex = others.findIndex((e) => e.id === anchorEntry.id);
  const insertAt = anchorIndex + (position === "after" ? 1 : 0);
  const desired = [...others.slice(0, insertAt), targetEntry, ...others.slice(insertAt)];
  const firstDiff = desired.findIndex((e, i) => e.id !== current[i]?.id);
  return { desired, firstDiff };
}

function checkReorderBlockers(entries: TimeEntry[]): void {
  for (const entry of entries) {
    const blocker = reorderBlocker(entry);
    if (blocker !== null) fail(`cannot reorder: entry ${entry.id} is ${blocker}`);
  }
}

function reorderCreateBody(old: TimeEntry): Record<string, unknown> {
  const body: Record<string, unknown> = {
    project_id: old.project.id,
    task_id: old.task.id,
    spent_date: old.spent_date,
    hours: old.hours,
  };
  if (old.notes) body.notes = old.notes;
  if (old.external_reference) body.external_reference = old.external_reference;
  return body;
}

async function createReorderReplacements(
  api: HarvestClient,
  entries: TimeEntry[],
): Promise<Array<{ old: TimeEntry; entry: TimeEntry }>> {
  const created: Array<{ old: TimeEntry; entry: TimeEntry }> = [];
  let creatingId = 0;
  try {
    for (const old of entries) {
      creatingId = old.id;
      const entry = await api.createTimeEntry(reorderCreateBody(old));
      created.push({ old, entry });
    }
    return created;
  } catch (error) {
    const leftovers: number[] = [];
    for (const { entry } of created) {
      try {
        await api.deleteEntry(entry.id);
      } catch {
        leftovers.push(entry.id);
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    const extra = leftovers.length > 0 ? `; rollback could not delete new id(s) ${leftovers.join(", ")}` : "";
    fail(`reorder failed creating replacement for entry ${creatingId}: ${message}; originals untouched${extra}`);
  }
}

async function deleteReorderOriginals(
  api: HarvestClient,
  originals: TimeEntry[],
  created: Array<{ old: TimeEntry; entry: TimeEntry }>,
): Promise<void> {
  const failedDeletes: number[] = [];
  for (const old of originals) {
    try {
      await api.deleteEntry(old.id);
    } catch {
      failedDeletes.push(old.id);
    }
  }
  if (failedDeletes.length > 0) {
    const newIds = created.map(({ entry }) => entry.id).join(", ");
    fail(`reorder created new id(s) ${newIds}, but could not delete old id(s) ${failedDeletes.join(", ")}`);
  }
}

function reorderResult(
  target: TimeEntry,
  current: TimeEntry[],
  created: Array<{ old: TimeEntry; entry: TimeEntry }>,
  firstDiff: number,
): CmdResult {
  const finalEntries = [...current.slice(0, firstDiff), ...created.map(({ entry }) => entry)];
  const mapping = created.map(({ old, entry }) => ({ oldId: old.id, newId: entry.id }));
  const lines = [
    `reordered ${target.spent_date} (${created.length} entries replaced)`,
    ...created.map(({ old, entry }) => `  ${entry.id}  ${entryLabel(entry)} (was ${old.id})`),
  ];
  return {
    text: lines.join("\n"),
    json: { reordered: true, date: target.spent_date, entries: finalEntries, mapping },
  };
}

async function reorderEntry(
  deps: Deps,
  entryId: number,
  anchorId: number,
  position: "before" | "after",
): Promise<CmdResult> {
  if (entryId === anchorId) fail(`cannot place entry ${entryId} relative to itself`);
  const target = await deps.getApi().timeEntry(entryId);
  const me = await ensureMe(deps);
  const entries = await deps.getApi().timeEntries({ user_id: me.id, from: target.spent_date, to: target.spent_date });
  const current = [...entries].sort((a, b) => a.id - b.id);
  const { desired, firstDiff } = planReorder(current, target.spent_date, entryId, anchorId, position);
  if (firstDiff === -1) {
    return {
      text: `already in order: ${entryLabel(target)} (id ${target.id})`,
      json: { reordered: false, date: target.spent_date, entries: current, mapping: [] },
    };
  }
  const timestampTimers = await ensureTimerMode(deps);
  if (timestampTimers) fail("reorder requires duration timers");
  const suffixOld = current.slice(firstDiff);
  const suffixDesired = desired.slice(firstDiff);
  checkReorderBlockers(suffixDesired);
  const api = deps.getApi();
  const created = await createReorderReplacements(api, suffixDesired);
  await deleteReorderOriginals(api, suffixOld, created);
  return reorderResult(target, current, created, firstDiff);
}

export interface EditOpts {
  hours?: string;
  notes?: string;
  date?: string;
  project?: string;
  task?: string;
  before?: string;
  after?: string;
}

function reorderRequest(opts: EditOpts): { anchorId: number; position: "before" | "after" } | undefined {
  if (opts.before === undefined && opts.after === undefined) return undefined;
  if (opts.before !== undefined && opts.after !== undefined) fail("pick one: --before or --after");
  const otherEdits = [opts.hours, opts.notes, opts.date, opts.project, opts.task];
  if (otherEdits.some((value) => value !== undefined)) fail("ordering cannot be combined with other edits");
  const anchorInput = opts.before ?? opts.after ?? "";
  const anchorId = parseEntryId(anchorInput);
  return { anchorId, position: opts.before !== undefined ? "before" : "after" };
}

async function buildEditBody(deps: Deps, id: number, opts: EditOpts): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  if (opts.hours !== undefined) body.hours = parsePositiveHours(opts.hours);
  if (opts.notes !== undefined) body.notes = opts.notes;
  if (opts.date !== undefined) body.spent_date = opts.date;
  if (opts.project !== undefined || opts.task !== undefined) {
    const current = await deps.getApi().timeEntry(id);
    const target = await resolveEditTarget(deps, current, opts);
    if (opts.project !== undefined) body.project_id = target.projectId;
    body.task_id = target.taskId;
  }
  if (Object.keys(body).length === 0) {
    fail("nothing to edit (use --hours, --note, --date, --project, --task, --before, or --after)");
  }
  return body;
}

export async function cmdEdit(deps: Deps, entryId: string, opts: EditOpts): Promise<CmdResult> {
  const id = parseEntryId(entryId);
  const reorder = reorderRequest(opts);
  if (reorder) return reorderEntry(deps, id, reorder.anchorId, reorder.position);
  const body = await buildEditBody(deps, id, opts);
  const entry = await deps.getApi().request<TimeEntry>("PATCH", `/time_entries/${id}`, body);
  const verb = body.project_id !== undefined || body.task_id !== undefined ? "moved" : "edited";
  const lines = withNotes(
    `${verb} ${entryLabel(entry)} (${entry.spent_date}, id ${entry.id}) → ${formatHours(entry.hours)}`,
    entry.notes,
    "",
  );
  lines.push(...noteLinkWarnings(deps.cfg, entry));
  return {
    text: lines.join("\n"),
    json: { entry },
  };
}

export async function cmdDelete(
  deps: Deps,
  entryId: string,
  opts: { force?: boolean; confirm?: () => Promise<boolean> } = {},
): Promise<CmdResult> {
  const id = parseEntryId(entryId);
  const entry = await deps.getApi().timeEntry(id);
  const summary = `deleted ${entryLabel(entry)} (${entry.spent_date}, ${formatHours(entry.hours)}, id ${entry.id})`;
  if (!opts.force) {
    if (!opts.confirm) fail("refusing to delete without --force (non-interactive shell)");
    if (!(await opts.confirm())) return { text: "cancelled", json: { deleted: false, entry } };
  }
  await deps.getApi().deleteEntry(id);
  const noteLines = !entry.notes
    ? []
    : entry.notes.includes("\n")
      ? ["note:", ...entry.notes.split("\n")]
      : [`note: ${entry.notes}`];
  return {
    text: [summary, ...noteLines].join("\n"),
    json: { deleted: true, entry },
  };
}

export function dayRange(day: string): { label: string; from: string; to: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) fail(`day must be yyyy-mm-dd, got "${day}"`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const da = Number(m[3]);
  const d = new Date(0);
  d.setUTCFullYear(y, mo - 1, da);
  if (d.getUTCFullYear() !== y || d.getUTCMonth() !== mo - 1 || d.getUTCDate() !== da) {
    fail(`day must be a real date, got "${day}"`);
  }
  return { label: day, from: day, to: day };
}

async function dayView(
  deps: Deps,
  label: string,
  from: string,
  to: string,
  opts: { conceal?: boolean; groupBy?: GroupDim },
): Promise<CmdResult> {
  const conceal = opts.conceal === true;
  const me = await ensureMe(deps);
  const entries = await deps.getApi().timeEntries({ user_id: me.id, from, to });
  const currency = await ensureCurrency(deps);
  const sum = sumMoney(entries, deps.cfg);
  const header = `${label}: ${formatHours(sum.hours)} (${countPhrase(entries.length)})${moneySuffix(sum, currency, deps.cfg, conceal)}`;
  if (opts.groupBy) {
    const grouped = groupedLines(entries, opts.groupBy, deps.cfg, currency, conceal);
    return {
      text: [header, ...grouped.lines].join("\n"),
      json: { entries, total: totalHours(entries), totalAmount: sum.amount, groups: grouped.groups },
    };
  }
  const lines = [header, ...sortedEntryLines(entries, deps, currency, conceal)];
  return { text: lines.join("\n"), json: { entries, total: totalHours(entries), totalAmount: sum.amount } };
}

export async function cmdToday(deps: Deps, opts: { conceal?: boolean; groupBy?: GroupDim } = {}): Promise<CmdResult> {
  const today = localDateString(deps.now);
  return dayView(deps, "today", today, today, opts);
}

export async function cmdDay(
  deps: Deps,
  day: string,
  opts: { conceal?: boolean; groupBy?: GroupDim } = {},
): Promise<CmdResult> {
  const { label, from, to } = dayRange(day);
  return dayView(deps, label, from, to, opts);
}

export function monthRange(monthArg: string | undefined, now: Date): { label: string; from: string; to: string } {
  const label = monthArg ?? localDateString(now).slice(0, 7);
  const m = /^(\d{4})-(\d{2})$/.exec(label);
  if (!m) fail(`month must be YYYY-MM, got "${monthArg ?? label}"`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) fail(`month must be YYYY-MM, got "${label}"`);
  const to = new Date(y, mo, 0); // day 0 of month index mo = last day of month mo
  return { label, from: `${label}-01`, to: localDateString(to) };
}

export type AuditIssue = "no-note" | "no-link" | "zero-hours" | "whole-hour" | "duplicate" | "locked";

const AUDIT_LABELS: Record<AuditIssue, string> = {
  "no-note": "no note",
  "no-link": "no link",
  "zero-hours": "zero hours",
  "whole-hour": "whole hour",
  duplicate: "possible duplicate",
  locked: "locked",
};

/** Whole-hour durations read as guessed logging; zero-duration entries are a different problem. */
export function isWholeHour(hours: number): boolean {
  const minutes = Math.round(hours * 60);
  return minutes > 0 && minutes % 60 === 0;
}

/** Data-quality flags for one entry, in report order. */
export function auditIssues(entry: TimeEntry, duplicate = false): AuditIssue[] {
  const issues: AuditIssue[] = [];
  if (!entry.notes || entry.notes.trim() === "") issues.push("no-note");
  else if (!noteHasLink(entry.notes)) issues.push("no-link");
  if (!entry.is_running) {
    if (entry.hours <= 0) issues.push("zero-hours");
    else if (isWholeHour(entry.hours)) issues.push("whole-hour");
  }
  if (duplicate) issues.push("duplicate");
  // Locked is an annotation, not a problem: a clean locked entry needs no action,
  // but a flagged one needs the timesheet reopened before it can be fixed.
  if (entry.is_locked && issues.length > 0) issues.push("locked");
  return issues;
}

/** Ids of stopped entries that repeat another entry's date, project, task, hours, and notes. */
export function duplicateEntryIds(entries: TimeEntry[]): Set<number> {
  const byKey = new Map<string, number[]>();
  for (const e of entries) {
    if (e.is_running) continue;
    const key = [e.spent_date, e.project.id, e.task.id, e.hours, e.notes ?? ""].join("|");
    byKey.set(key, [...(byKey.get(key) ?? []), e.id]);
  }
  const out = new Set<number>();
  for (const ids of byKey.values()) {
    if (ids.length > 1) for (const id of ids) out.add(id);
  }
  return out;
}

export interface AuditRangeOpts {
  month?: string;
  from?: string;
  to?: string;
  days?: string;
}

/** Resolve an audit range: a YYYY-MM month, --days N, or --from/--to. */
export function auditRange(now: Date, opts: AuditRangeOpts): { label: string; from: string; to: string } {
  const modes = [opts.month !== undefined, opts.days !== undefined, opts.from !== undefined || opts.to !== undefined];
  if (modes.filter(Boolean).length > 1) fail("pick one range: [YYYY-MM], --days N, or --from/--to");
  if (opts.days !== undefined) {
    const n = Number(opts.days);
    if (!Number.isInteger(n) || n <= 0) fail(`bad --days "${opts.days}" (positive integer)`);
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (n - 1));
    return { label: `last ${n} ${n === 1 ? "day" : "days"}`, from: localDateString(start), to: localDateString(now) };
  }
  if (opts.from !== undefined || opts.to !== undefined) {
    if (opts.from === undefined || opts.to === undefined) fail("--from and --to go together");
    if (opts.from > opts.to) fail(`--from ${opts.from} is after --to ${opts.to}`);
    return { label: `${opts.from}..${opts.to}`, from: opts.from, to: opts.to };
  }
  return monthRange(opts.month, now);
}

/** Report-only scan of a date range for note and duration smells. */
export async function cmdAudit(deps: Deps, opts: AuditRangeOpts = {}): Promise<CmdResult> {
  const { label, from, to } = auditRange(deps.now, opts);
  const me = await ensureMe(deps);
  const entries = await deps.getApi().timeEntries({ user_id: me.id, from, to });
  const dupes = duplicateEntryIds(entries);
  const flagged = entries
    .map((entry) => ({ entry, issues: auditIssues(entry, dupes.has(entry.id)) }))
    .filter((f) => f.issues.length > 0)
    .sort((a, b) => a.entry.spent_date.localeCompare(b.entry.spent_date) || a.entry.id - b.entry.id);
  const lines: string[] = [];
  if (flagged.length === 0) {
    lines.push(`audit ${label}: nothing flagged (${entries.length} ${entries.length === 1 ? "entry" : "entries"})`);
  } else {
    lines.push(`audit ${label}: ${flagged.length} of ${entries.length} entries flagged`);
    for (const { entry, issues } of flagged) {
      const tags = issues.map((i) => AUDIT_LABELS[i]).join(", ");
      lines.push(
        ...withNotes(
          `  ${entry.spent_date}  ${entry.id}  ${formatHours(entry.hours)}  ${entryLabel(entry)}  [${tags}]`,
          entry.notes,
        ),
      );
    }
  }
  return {
    text: lines.join("\n"),
    json: {
      range: label,
      from,
      to,
      total: entries.length,
      flagged: flagged.map(({ entry, issues }) => ({ ...entry, issues })),
    },
  };
}

export type GroupDim = "project" | "task" | "note";

function groupKey(dim: GroupDim, e: TimeEntry): string {
  if (dim === "project") return e.project.name;
  if (dim === "task") return `${e.project.name} / ${e.task.name}`;
  return (e.notes ? e.notes.split("\n")[0] : "") || "(no note)";
}

function groupEntries(entries: TimeEntry[], dim: GroupDim, cfg: HarvestConfig): { key: string; sum: MoneySum }[] {
  const map = new Map<string, MoneySum>();
  for (const e of entries) {
    const key = groupKey(dim, e);
    const sum = map.get(key) ?? { hours: 0, ratedHours: 0, amount: 0 };
    sum.hours += e.hours;
    const rate = entryRate(cfg, e);
    if (rate !== null) {
      sum.amount += e.hours * rate;
      sum.ratedHours += e.hours;
    }
    map.set(key, sum);
  }
  return [...map.entries()].sort((a, b) => b[1].hours - a[1].hours).map(([key, sum]) => ({ key, sum }));
}

function jsonGroups(
  groups: Array<{ key: string; sum: MoneySum }>,
): Array<{ key: string; hours: number; amount: number; ratedHours: number }> {
  return groups.map((g) => ({
    key: g.key,
    hours: g.sum.hours,
    amount: g.sum.amount,
    ratedHours: g.sum.ratedHours,
  }));
}

function groupDisplayLines(
  groups: Array<{ key: string; sum: MoneySum }>,
  currency: string | null,
  cfg: HarvestConfig,
  conceal: boolean,
): string[] {
  return groups.map((g) => `  ${formatHours(g.sum.hours)}  ${g.key}${moneySuffix(g.sum, currency, cfg, conceal)}`);
}

function groupedLines(
  entries: TimeEntry[],
  dim: GroupDim,
  cfg: HarvestConfig,
  currency: string | null,
  conceal: boolean,
): { lines: string[]; groups: { key: string; hours: number; amount: number; ratedHours: number }[] } {
  const grouped = groupEntries(entries, dim, cfg);
  return { lines: groupDisplayLines(grouped, currency, cfg, conceal), groups: jsonGroups(grouped) };
}

export async function cmdMonth(
  deps: Deps,
  monthArg?: string,
  opts: { conceal?: boolean; groupBy?: GroupDim } = {},
): Promise<CmdResult> {
  const conceal = opts.conceal === true;
  const { label, from, to } = monthRange(monthArg, deps.now);
  const me = await ensureMe(deps);
  const entries = await deps.getApi().timeEntries({ user_id: me.id, from, to });
  const currency = await ensureCurrency(deps);

  // Exact tracked hours (raw `hours`, the rounding-agnostic ground truth).
  // Rate: config wins, entry rate fallback; the billable flag is
  // ignored — in practice the user's work is billable regardless of project flags.
  const dim = opts.groupBy;
  const groups = groupEntries(entries, dim ?? "project", deps.cfg);
  const totals = groups.reduce(
    (sum, g) => ({
      hours: sum.hours + g.sum.hours,
      amount: sum.amount + g.sum.amount,
      ratedHours: sum.ratedHours + g.sum.ratedHours,
    }),
    { hours: 0, amount: 0, ratedHours: 0 },
  );
  const money = (amount: number): string => (currency ? formatMoney(amount, currency) : amount.toFixed(2));
  const rateNote = deps.cfg.hourlyRate !== undefined ? ` (rate ${deps.cfg.hourlyRate})` : "";
  const headerMoney = !conceal && totals.ratedHours > 0 ? ` — ${money(totals.amount)}${rateNote}` : "";
  const lines = [`${label}: ${formatHours(totals.hours)} total${headerMoney}`];
  if (dim) {
    lines.push(...groupDisplayLines(groups, currency, deps.cfg, conceal));
  } else {
    for (const g of groups) {
      const amount = !conceal && g.sum.ratedHours > 0 && currency ? ` — ${money(g.sum.amount)}` : "";
      lines.push(`  ${formatHours(g.sum.hours)}  ${g.key}${amount}`);
    }
  }
  const unrated = totals.hours - totals.ratedHours;
  if (unrated > 0.0001) {
    lines.push(`  ${formatHours(unrated)} without a rate — set "hourlyRate" in ~/.config/harvest/config.json`);
  }
  return {
    text: lines.join("\n"),
    json: {
      month: label,
      from,
      to,
      entries,
      groups: jsonGroups(groups),
      totalHours: totals.hours,
      totalAmount: totals.amount,
    },
  };
}

export async function cmdWeek(deps: Deps, opts: { conceal?: boolean; groupBy?: GroupDim } = {}): Promise<CmdResult> {
  const conceal = opts.conceal === true;
  const me = await ensureMe(deps);
  const days = weekDates(deps.now);
  const entries = await deps.getApi().timeEntries({ user_id: me.id, from: days[0], to: days[days.length - 1] });
  const currency = await ensureCurrency(deps);
  if (opts.groupBy) {
    const grouped = groupedLines(entries, opts.groupBy, deps.cfg, currency, conceal);
    const lines = [
      `week: ${formatHours(totalHours(entries))}${moneySuffix(sumMoney(entries, deps.cfg), currency, deps.cfg, conceal)}`,
      ...grouped.lines,
    ];
    return { text: lines.join("\n"), json: { entries, total: totalHours(entries), groups: grouped.groups } };
  }
  const byDate = new Map<string, TimeEntry[]>();
  const byProject = new Map<string, number>();
  for (const e of entries) {
    const list = byDate.get(e.spent_date) ?? [];
    list.push(e);
    byDate.set(e.spent_date, list);
    byProject.set(e.project.name, (byProject.get(e.project.name) ?? 0) + e.hours);
  }
  const lines: string[] = [];
  for (const day of days) {
    const list = byDate.get(day);
    if (!list) continue;
    lines.push(
      `${day}: ${formatHours(totalHours(list))}${moneySuffix(sumMoney(list, deps.cfg), currency, deps.cfg, conceal)}`,
    );
    for (const e of sortedEntryLines(list, deps, currency, conceal)) {
      lines.push(e);
    }
  }
  lines.push(
    `week: ${formatHours(totalHours(entries))}${moneySuffix(sumMoney(entries, deps.cfg), currency, deps.cfg, conceal)}`,
  );
  for (const [project, hours] of [...byProject.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`  ${formatHours(hours)}  ${project}`);
  }
  return { text: lines.join("\n"), json: { entries, total: totalHours(entries) } };
}

export async function cmdProjects(deps: Deps): Promise<CmdResult> {
  const projects = await ensureProjects(deps, true);
  const lines = projects.map(
    (p) => `${p.id}  ${p.client ? `${p.client} / ` : ""}${p.name}${p.code ? ` (${p.code})` : ""}`,
  );
  return { text: lines.join("\n"), json: { projects } };
}

export async function cmdTasks(deps: Deps, projectQuery: string): Promise<CmdResult> {
  const ref = await resolveProjectRef(deps, projectQuery);
  const tasks = await ensureTasks(deps, ref.id);
  const cached = (await ensureProjects(deps)).find((p) => p.id === ref.id);
  const project = cached ?? { id: ref.id, name: ref.name, code: null, client: null };
  return {
    text: tasks.map((t) => `${t.id}  ${t.name}`).join("\n"),
    json: { project, tasks },
  };
}

export function aliasList(deps: Deps): CmdResult {
  const names = Object.keys(deps.cfg.aliases).sort();
  if (names.length === 0)
    return {
      text: "no aliases (set with: harvest alias <name> --project <project> [--task <task>])",
      json: { aliases: {} },
    };
  const lines = names.map((n) => {
    const a = deps.cfg.aliases[n];
    if (!a) return `  ${n}`;
    return `  ${n} → ${a.projectId}  ${a.projectName}${a.taskName ? ` / ${a.taskId}  ${a.taskName}` : ""}`;
  });
  return { text: lines.join("\n"), json: { aliases: deps.cfg.aliases } };
}

export async function aliasSet(deps: Deps, name: string, projectQuery: string, taskQuery?: string): Promise<CmdResult> {
  // Taskless aliases are allowed: start/log then require the task each time.
  const projects = await ensureProjects(deps);
  let hit = matchOne(projectQuery, projects);
  if (hit.kind === "none") hit = matchOne(projectQuery, await ensureProjects(deps, true));
  if (hit.kind === "none")
    fail(`no project matching "${projectQuery}". Known projects:\n${formatCandidates(await ensureProjects(deps))}`);
  if (hit.kind === "ambiguous") fail(`ambiguous project "${projectQuery}":\n${formatCandidates(hit.candidates)}`);
  let taskId: number | null = null;
  let taskName: string | null = null;
  if (taskQuery) {
    const tasks = await ensureTasks(deps, hit.item.id);
    const taskHit = matchOne(taskQuery, tasks);
    if (taskHit.kind === "none")
      fail(`no task matching "${taskQuery}" on ${hit.item.name}. Tasks:\n${formatCandidates(tasks)}`);
    if (taskHit.kind === "ambiguous")
      fail(`ambiguous task "${taskQuery}" on ${hit.item.name}:\n${formatCandidates(taskHit.candidates)}`);
    taskId = taskHit.item.id;
    taskName = taskHit.item.name;
  }
  const alias: Alias = {
    projectId: hit.item.id,
    projectName: hit.item.name,
    taskId,
    taskName,
  };
  deps.cfg.aliases = { ...deps.cfg.aliases, [name.toLowerCase()]: alias };
  deps.saveConfig(deps.cfg);
  return {
    text: `alias ${name.toLowerCase()} → ${hit.item.name}${taskName ? ` / ${taskName}` : ""}`,
    json: { alias },
  };
}

export function aliasRemove(deps: Deps, name: string): CmdResult {
  const key = name.toLowerCase();
  if (!deps.cfg.aliases[key]) fail(`no alias "${key}"`);
  const aliases = { ...deps.cfg.aliases };
  delete aliases[key];
  deps.cfg.aliases = aliases;
  deps.saveConfig(deps.cfg);
  return { text: `removed alias ${key}`, json: { aliases } };
}

export async function cmdBackup(deps: Deps, opts: { out?: string } = {}): Promise<CmdResult> {
  const api = deps.getApi();
  const user = await api.me();
  const company = await api.company();
  const projectAssignments = await api.projectAssignments();
  const timeEntries = await api.timeEntries({ user_id: user.id });
  const snapshot: BackupSnapshot = {
    version: 1,
    fetchedAt: deps.now.toISOString(),
    user,
    company,
    projectAssignments,
    timeEntries,
  };
  const path = opts.out ?? backupPath(deps.now, BACKUP_DIR);
  deps.writeBackup(path, `${JSON.stringify(snapshot, null, 2)}\n`);
  const entryLabel = timeEntries.length === 1 ? "entry" : "entries";
  const projectLabel = projectAssignments.length === 1 ? "project" : "projects";
  return {
    text: `wrote ${path} (${timeEntries.length} time ${entryLabel}, ${projectAssignments.length} ${projectLabel})`,
    json: {
      path,
      fetchedAt: snapshot.fetchedAt,
      timeEntries: timeEntries.length,
      projectAssignments: projectAssignments.length,
    },
  };
}

export async function cmdWhoami(deps: Deps): Promise<CmdResult> {
  const me = await ensureMe(deps);
  const timestampTimers = await ensureTimerMode(deps);
  const text = [
    `${[me.first_name, me.last_name].filter(Boolean).join(" ")} <${me.email}> (user id ${me.id})`,
    `timer mode: ${timestampTimers ? "start/end times" : "duration"}`,
    `cached projects: ${deps.cache.projects?.length ?? 0}`,
  ].join("\n");
  return { text, json: { user: me, timestampTimers } };
}
