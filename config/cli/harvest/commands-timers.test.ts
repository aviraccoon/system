import { describe, expect, test } from "bun:test";
import type { QueryParams } from "./api";
import { cmdResume, cmdStart, cmdStatus, cmdStop } from "./commands";
import type { HarvestConfig } from "./config";
import { apiStub, assignment, makeDeps, timeEntry } from "./test-support";

describe("cmdStatus", () => {
  test("running timer + today's entries", async () => {
    const running = timeEntry({
      id: 100,
      is_running: true,
      hours: 1.25,
      timer_started_at: new Date(2026, 8, 15, 8, 0).toISOString(),
      notes: "fixing bug",
    });
    const past = timeEntry({ id: 90, hours: 2 });
    const api = apiStub({
      me: [Promise.resolve({ id: 7, first_name: "A", last_name: "B", email: "a@b.c" })],
      timeEntries: [[running], [past]],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStatus(deps);
    expect(r.text).toContain("▶ Acme / Website / Development 2:00 since");
    expect(r.text).toContain("fixing bug");
    expect(r.text).toContain("today: 2:00 (1 entry)");
    expect(r.text).toContain("2:00  Acme / Website / Development");
    expect(r.text).toContain("90  2:00  Acme / Website / Development");
    const json = r.json as { running: { id: number }; today: unknown[]; total: number };
    expect(json.running.id).toBe(100);
    expect(json.total).toBeCloseTo(2);
  });

  test("stale timer from a previous day is flagged", async () => {
    const running = timeEntry({
      id: 100,
      is_running: true,
      hours: 5,
      spent_date: "2026-09-14",
      timer_started_at: "2026-09-14T08:00:00Z",
    });
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[running], []],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStatus(deps);
    expect(r.text).toContain("STALE");
  });

  test("no running timer still lists today's entries and total", async () => {
    const past = timeEntry({ id: 90, hours: 1.5, billable_rate: 100 });
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[], [past]],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStatus(deps);
    expect(r.text).toContain("no timer running");
    expect(r.text).toContain("today: 1:30 (1 entry) — 150.00 CZK");
    expect(r.text).toContain("90  1:30  Acme / Website / Development — 150.00 CZK");
    const json = r.json as { running: unknown; total: number; totalAmount: number };
    expect(json.running).toBeNull();
    expect(json.total).toBe(1.5);
    expect(json.totalAmount).toBe(150);
  });

  test("resumed timer shows the entry total and running segment", async () => {
    const running = timeEntry({
      id: 100,
      is_running: true,
      hours: 0.5,
      hours_without_timer: 0.5,
      timer_started_at: new Date(2026, 8, 15, 8, 0).toISOString(),
    });
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[running], [running]],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStatus(deps);
    expect(r.text).toContain("▶ Acme / Website / Development 2:30 (2:00 running) since 8:00am");
    const json = r.json as { running: { elapsed: string; totalElapsed: string } };
    expect(json.running.elapsed).toBe("2:00");
    expect(json.running.totalElapsed).toBe("2:30");
  });

  test("resumed timer floors total and segment to the same minute rule", async () => {
    const running = timeEntry({
      id: 100,
      is_running: true,
      hours: 0.04,
      hours_without_timer: 0.04,
      timer_started_at: new Date(2026, 8, 15, 7, 59, 30).toISOString(),
    });
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[running], [running]],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStatus(deps);
    expect(r.text).toContain("▶ Acme / Website / Development 2:02 (2:00 running) since 7:59am");
    const json = r.json as { running: { elapsed: string; totalElapsed: string } };
    expect(json.running.elapsed).toBe("2:00");
    expect(json.running.totalElapsed).toBe("2:02");
  });

  test("running entry without a start time shows ? and null totalElapsed", async () => {
    const running = timeEntry({ id: 100, is_running: true, hours: 0, hours_without_timer: 0 });
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[running], [running]],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStatus(deps);
    expect(r.text).toContain("▶ Acme / Website / Development ?");
    const json = r.json as { running: { elapsed: string; totalElapsed: string | null } };
    expect(json.running.elapsed).toBe("?");
    expect(json.running.totalElapsed).toBeNull();
  });

  test("timestamp timer reports elapsed since its started_time", async () => {
    const running = timeEntry({
      id: 100,
      is_running: true,
      hours: 0,
      hours_without_timer: 0,
      spent_date: "2026-09-15",
      started_time: "9:00am",
      timer_started_at: null,
    });
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[running], [running]],
      company: [{ wants_timestamp_timers: true }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStatus(deps);
    expect(r.text).toContain("▶ Acme / Website / Development 1:00 since 9:00am");
  });

  test("conceal hides money from the text", async () => {
    const past = timeEntry({ id: 90, hours: 1.5, billable_rate: 100 });
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[], [past]],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStatus(deps, { conceal: true });
    expect(r.text).toContain("today: 1:30 (1 entry)");
    expect(r.text).not.toContain("CZK");
    expect(r.text).not.toContain("150.00");
  });
});

describe("cmdStart", () => {
  test("resolves via alias, stops previous timer, creates entry", async () => {
    const prev = timeEntry({ id: 100, is_running: true, hours: 1 });
    const created = timeEntry({ id: 200, is_running: true, notes: "new work" });
    const bodies: unknown[] = [];
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[prev], []],
      company: [{ wants_timestamp_timers: false }],
      projectAssignments: [
        [assignment({ id: 10, name: "Website", code: "WEB" }, "Acme", [{ id: 20, name: "Development" }])],
      ],
      createTimeEntry: [
        (body: unknown) => {
          bodies.push(body);
          return Promise.resolve(created);
        },
      ],
      stopEntry: [Promise.resolve(prev)],
    });
    const cfg: HarvestConfig = {
      aliases: { web: { projectId: 10, projectName: "Website", taskId: null, taskName: null } },
    };
    const { deps, caches } = makeDeps(api, cfg);
    const r = await cmdStart(deps, "web", undefined, "new work");
    expect(r.text).toContain("■ stopped Acme / Website / Development (id 100) at 1:00");
    expect(r.text).toContain("▶ Acme / Website / Development (id 200) — started 10:00am — new work");
    expect(bodies[0]).toEqual({ project_id: 10, task_id: 20, spent_date: "2026-09-15", notes: "new work" });
    expect(caches.at(-1)?.tasksByProject?.["10"]).toEqual([{ id: 20, name: "Development" }]);
  });

  test("no alias and ambiguous name fails with candidates", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      projectAssignments: [
        [assignment({ id: 1, name: "Alpha One" }, null, []), assignment({ id: 2, name: "Alpha Two" }, null, [])],
      ],
    });
    const { deps } = makeDeps(api);
    expect(cmdStart(deps, "alpha")).rejects.toThrow(/ambiguous project "alpha"/);
  });

  test("multiple tasks without a task arg fails listing them", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      projectAssignments: [
        [
          assignment({ id: 1, name: "Website" }, null, [
            { id: 20, name: "Development" },
            { id: 21, name: "Design" },
          ]),
        ],
      ],
    });
    const { deps } = makeDeps(api);
    expect(cmdStart(deps, "website")).rejects.toThrow(/no task given for Website/);
  });

  test("--offset patches base hours onto the running entry (duration mode)", async () => {
    const created = timeEntry({ id: 200, is_running: true, hours: 0 });
    const patched = timeEntry({
      id: 200,
      is_running: true,
      hours: 25 / 60,
      hours_without_timer: 25 / 60,
      notes: "thinking",
    });
    const bodies: unknown[] = [];
    const patches: unknown[] = [];
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[], []],
      company: [{ wants_timestamp_timers: false }],
      projectAssignments: [[assignment({ id: 10, name: "Website" }, "Acme", [{ id: 20, name: "Development" }])]],
      createTimeEntry: [
        (body: unknown) => {
          bodies.push(body);
          return Promise.resolve(created);
        },
      ],
      request: [
        (_method: string, _path: string, body: unknown) => {
          patches.push(body);
          return Promise.resolve(patched);
        },
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStart(deps, "website", undefined, "thinking", { offset: "25m" });
    expect(bodies[0]).toEqual({ project_id: 10, task_id: 20, spent_date: "2026-09-15", notes: "thinking" });
    expect(patches[0]).toEqual({ hours: 25 / 60 });
    expect(r.text).toContain("(+0:25 head start)");
    const json = r.json as { entry: { hours_without_timer: number } };
    expect(json.entry.hours_without_timer).toBeCloseTo(25 / 60);
  });

  test("--offset on timestamp accounts backdates started_time instead", async () => {
    const created = timeEntry({ id: 200, is_running: true });
    const bodies: unknown[] = [];
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[], []],
      company: [{ wants_timestamp_timers: true }],
      projectAssignments: [[assignment({ id: 10, name: "Website" }, "Acme", [{ id: 20, name: "Development" }])]],
      createTimeEntry: [
        (body: unknown) => {
          bodies.push(body);
          return Promise.resolve(created);
        },
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStart(deps, "website", undefined, undefined, { offset: "30m" });
    expect(bodies[0]).toMatchObject({ started_time: "9:30am" });
    expect(r.text).not.toContain("head start");
  });

  test("bad offset fails", async () => {
    const api = apiStub({});
    const { deps } = makeDeps(api);
    expect(cmdStart(deps, "website", undefined, undefined, { offset: "xyz" })).rejects.toThrow(/bad offset/);
    expect(cmdStart(deps, "website", undefined, undefined, { offset: "0" })).rejects.toThrow(/bad offset/);
  });
});

describe("cmdStop", () => {
  test("stops and reports captured hours", async () => {
    const running = timeEntry({ id: 100, is_running: true, hours: 0.5 });
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[running]],
      stopEntry: [Promise.resolve(timeEntry({ id: 100, hours: 0.5 }))],
    });
    const { deps } = makeDeps(api);
    const r = await cmdStop(deps);
    expect(r.text).toBe("■ Acme / Website / Development (id 100) — stopped at 0:30");
  });

  test("nothing running errors", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [[]],
    });
    const { deps } = makeDeps(api);
    expect(cmdStop(deps)).rejects.toThrow("no running timer");
  });
});

describe("cmdResume", () => {
  const me = { id: 7, first_name: "A", last_name: "B", email: "a@b.c" };

  test("continues the last stopped entry by updated_at, stopping the running timer", async () => {
    const running = timeEntry({
      id: 90,
      is_running: true,
      hours: 0.25,
      updated_at: "2026-09-15T10:30:00Z",
    });
    const untouched = timeEntry({
      id: 300,
      hours: 2,
      notes: "unrelated",
      updated_at: "2026-09-15T08:00:00Z",
    });
    const yesterday = timeEntry({
      id: 999,
      hours: 3,
      spent_date: "2026-09-14",
      notes: "yesterday",
      updated_at: "2026-09-15T10:40:00Z",
    });
    const target = timeEntry({
      id: 200,
      hours: 1.5,
      notes: "fixing bug",
      updated_at: "2026-09-15T09:30:00Z",
    });
    const resumed = timeEntry({
      id: 200,
      is_running: true,
      hours: 1.5,
      notes: "fixing bug",
      timer_started_at: "2026-09-15T10:00:00Z",
    });
    const restarted: number[] = [];
    const queries: QueryParams[] = [];
    const api = apiStub({
      me: [me],
      timeEntries: [
        (params: QueryParams) => {
          queries.push(params);
          // Model the API's date filter: the unbounded query also returns yesterday's entry.
          return Promise.resolve(
            params.from === "2026-09-15" ? [running, untouched, target] : [running, yesterday, untouched, target],
          );
        },
        (params: QueryParams) => {
          queries.push(params);
          return Promise.resolve([running]);
        },
      ],
      stopEntry: [running],
      restartEntry: [
        (id: number) => {
          restarted.push(id);
          return Promise.resolve(resumed);
        },
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdResume(deps);
    expect(queries[0]).toMatchObject({ from: "2026-09-15", to: "2026-09-15" });
    expect(restarted).toEqual([200]);
    expect(r.text).toContain("■ stopped Acme / Website / Development (id 90) at 0:15");
    expect(r.text).toContain(
      "▶ resumed Acme / Website / Development (2026-09-15, id 200) — 1:30 so far, started 10:00am — fixing bug",
    );
    const json = r.json as { entry: { id: number; is_running: boolean }; stopped: { id: number }[] };
    expect(json.entry.id).toBe(200);
    expect(json.entry.is_running).toBe(true);
    expect(json.stopped.map((s) => s.id)).toEqual([90]);
  });

  test("an explicit id resumes that entry", async () => {
    const target = timeEntry({ id: 123, hours: 0.75, spent_date: "2026-09-14", notes: "yesterday's thread" });
    const restarted: number[] = [];
    const api = apiStub({
      timeEntry: [target],
      me: [me],
      timeEntries: [[]],
      restartEntry: [
        (id: number) => {
          restarted.push(id);
          return Promise.resolve({ ...target, is_running: true, timer_started_at: "2026-09-15T10:00:00Z" });
        },
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdResume(deps, "123");
    expect(restarted).toEqual([123]);
    expect(r.text).toContain("▶ resumed Acme / Website / Development (2026-09-14, id 123) — 0:45 so far");
    expect(r.text).toContain("yesterday's thread");
  });

  test("the id breaks an updated_at tie", async () => {
    const first = timeEntry({ id: 200, updated_at: "2026-09-15T09:30:00Z" });
    const second = timeEntry({ id: 201, updated_at: "2026-09-15T09:30:00Z" });
    const restarted: number[] = [];
    const api = apiStub({
      me: [me],
      timeEntries: [[first, second], []],
      restartEntry: [
        (id: number) => {
          restarted.push(id);
          return Promise.resolve(timeEntry({ id, is_running: true }));
        },
      ],
    });
    const { deps } = makeDeps(api);
    await cmdResume(deps);
    expect(restarted).toEqual([201]);
  });

  test("a running target is left alone", async () => {
    const running = timeEntry({
      id: 123,
      is_running: true,
      timer_started_at: new Date(2026, 8, 15, 9, 30).toISOString(),
    });
    const api = apiStub({ timeEntry: [running] });
    const { deps } = makeDeps(api);
    const r = await cmdResume(deps, "123");
    expect(r.text).toBe("▶ already running: Acme / Website / Development (id 123) — 0:30 elapsed");
    const json = r.json as { stopped: unknown[] };
    expect(json.stopped).toEqual([]);
  });

  test("no stopped entry today fails with the id hint", async () => {
    const api = apiStub({
      me: [me],
      timeEntries: [[timeEntry({ id: 90, is_running: true })]],
      stopEntry: [],
    });
    const { deps } = makeDeps(api);
    expect(cmdResume(deps)).rejects.toThrow(/no stopped entry today/);
  });

  test("a bad id fails before any request", async () => {
    const { deps } = makeDeps(apiStub({}));
    expect(cmdResume(deps, "abc")).rejects.toThrow(/bad entry id/);
    expect(cmdResume(deps, "0")).rejects.toThrow(/bad entry id/);
  });
});
