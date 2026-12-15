import type { HarvestClient, TimeEntry } from "./api";
import type { Deps } from "./commands";
import type { HarvestCache, HarvestConfig } from "./config";

export function assignment(
  project: { id: number; name: string; code?: string | null },
  client: string | null,
  tasks: { id: number; name: string }[],
) {
  return {
    id: project.id,
    is_active: true,
    project: { id: project.id, name: project.name, code: project.code ?? null },
    client: client === null ? null : { id: 30, name: client },
    task_assignments: tasks.map((t, i) => ({ id: i + 1, is_active: true, task: t })),
  };
}

export function timeEntry(overrides: Partial<TimeEntry>): TimeEntry {
  return {
    id: 1,
    spent_date: "2026-09-15",
    hours: 0,
    hours_without_timer: 0,
    rounded_hours: 0,
    notes: null,
    is_running: false,
    timer_started_at: null,
    started_time: null,
    ended_time: null,
    is_billed: false,
    is_locked: false,
    approval_status: "unsubmitted",
    billable: false,
    billable_rate: null,
    cost_rate: null,
    external_reference: null,
    updated_at: "2026-09-15T08:00:00Z",
    project: { id: 10, name: "Website" },
    task: { id: 20, name: "Development" },
    client: { id: 30, name: "Acme" },
    ...overrides,
  };
}

/** Scripted stub: methods return queued values in order. */
export function apiStub(script: Partial<Record<keyof HarvestClient, unknown[]>>): HarvestClient {
  const used = new Map<string, number>();
  return new Proxy({} as HarvestClient, {
    get(_t, prop: string) {
      return (...args: unknown[]) => {
        const queue = (script as Record<string, unknown[]>)[prop] ?? [];
        const i = used.get(prop) ?? 0;
        used.set(prop, i + 1);
        const value = queue[i];
        if (value === undefined) throw new Error(`apiStub: no queued value for ${prop} call ${i + 1}`);
        if (value instanceof Error) throw value;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown)(...args) : Promise.resolve(value);
      };
    },
  }) as HarvestClient;
}

export function makeDeps(
  api: HarvestClient,
  cfg: HarvestConfig = { aliases: {} },
): {
  deps: Deps;
  caches: HarvestCache[];
  configs: HarvestConfig[];
  backups: { path: string; content: string }[];
} {
  const cache: HarvestCache = {};
  const caches: HarvestCache[] = [];
  const configs: HarvestConfig[] = [];
  const backups: { path: string; content: string }[] = [];
  return {
    deps: {
      getApi: () => api,
      cfg,
      cache,
      saveCache: (next) => {
        caches.push(JSON.parse(JSON.stringify(next)));
        Object.assign(cache, next);
      },
      saveConfig: (next) => configs.push(JSON.parse(JSON.stringify(next))),
      writeBackup: (path, content) => backups.push({ path, content }),
      now: new Date(2026, 8, 15, 10, 0), // Tuesday 10:00 local
    },
    caches,
    configs,
    backups,
  };
}
