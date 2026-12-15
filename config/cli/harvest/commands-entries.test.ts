import { describe, expect, test } from "bun:test";
import type { QueryParams } from "./api";
import { cmdDelete, cmdEdit, cmdLog, cmdStart, noteHasLink } from "./commands";
import type { HarvestConfig } from "./config";
import { apiStub, assignment, makeDeps, timeEntry } from "./test-support";

describe("cmdLog", () => {
  test("bad hours fails", async () => {
    const api = apiStub({});
    const { deps } = makeDeps(api);
    expect(cmdLog(deps, "abc", "website")).rejects.toThrow(/bad hours/);
  });

  test("fuzzy project + explicit task, date override", async () => {
    const created = timeEntry({ id: 300, hours: 1.5, spent_date: "2026-09-14", notes: "catch-up" });
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      projectAssignments: [[assignment({ id: 10, name: "Website" }, "Acme", [{ id: 20, name: "Development" }])]],
      company: [{ wants_timestamp_timers: false }],
      createTimeEntry: [Promise.resolve(created)],
    });
    const { deps } = makeDeps(api);
    const r = await cmdLog(deps, "1:30", "site", "dev", "2026-09-14", "catch-up");
    expect(r.text).toBe("logged 1:30 → Acme / Website / Development (2026-09-14, id 300) — catch-up");
  });

  test("alias with a stored task needs no task argument", async () => {
    const created = timeEntry({ id: 301, hours: 1, notes: null });
    const bodies: unknown[] = [];
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      company: [{ wants_timestamp_timers: false }],
      createTimeEntry: [
        (body: unknown) => {
          bodies.push(body);
          return Promise.resolve(created);
        },
      ],
    });
    const cfg: HarvestConfig = {
      aliases: { web: { projectId: 10, projectName: "Website", taskId: 20, taskName: "Development" } },
    };
    const { deps } = makeDeps(api, cfg);
    await cmdLog(deps, "1:00", "web");
    expect(bodies[0]).toEqual({ project_id: 10, task_id: 20, spent_date: "2026-09-15", hours: 1 });
  });

  test("unknown or ambiguous task fails with candidates", async () => {
    const base = {
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      projectAssignments: [
        [
          assignment({ id: 10, name: "Website" }, "Acme", [
            { id: 20, name: "Development" },
            { id: 21, name: "Design" },
            { id: 22, name: "Design Review" },
          ]),
        ],
      ],
    };
    const { deps } = makeDeps(apiStub(base));
    expect(cmdLog(deps, "1:30", "website", "qa")).rejects.toThrow(/no task matching "qa" on Website[\s\S]*21\s+Design/);
    const { deps: deps2 } = makeDeps(apiStub(base));
    expect(cmdLog(deps2, "1:30", "website", "des")).rejects.toThrow(
      /ambiguous task "des" on Website[\s\S]*21\s+Design[\s\S]*22\s+Design Review/,
    );
  });
});

describe("cmdEdit", () => {
  const me = [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }];
  // Two client projects sharing one task set by id, one internal project with
  // its own tasks — the two shapes the carryover rule separates.
  const shared = [
    { id: 100, name: "Development" },
    { id: 101, name: "Analysis" },
  ];
  const base = {
    me,
    projectAssignments: [
      [
        assignment({ id: 10, name: "Website Phase 1" }, "Acme", shared),
        assignment({ id: 11, name: "Website Phase 2" }, "Acme", shared),
        assignment({ id: 12, name: "Internal" }, null, [
          { id: 200, name: "Development Budget" },
          { id: 201, name: "Research" },
        ]),
      ],
    ],
  };

  test("moves between projects sharing a task id without --task", async () => {
    const moved = timeEntry({ id: 55, project: { id: 11, name: "Website Phase 2" } });
    const bodies: unknown[] = [];
    const api = apiStub({
      ...base,
      timeEntry: [Promise.resolve(timeEntry({ id: 55, hours: 1.5, task: { id: 100, name: "Development" } }))],
      request: [
        (_m: unknown, _p: unknown, body: unknown) => {
          bodies.push(body);
          return Promise.resolve(moved);
        },
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdEdit(deps, "55", { project: "phase 2" });
    expect(bodies[0]).toEqual({ project_id: 11, task_id: 100 });
    expect(r.text).toContain("moved Acme / Website Phase 2 / Development");
    expect(r.text).toContain("id 55");
  });

  test("explicit --task by id wins on a disjoint project", async () => {
    const moved = timeEntry({ id: 55, project: { id: 12, name: "Internal" }, client: null });
    const bodies: unknown[] = [];
    const api = apiStub({
      ...base,
      timeEntry: [Promise.resolve(timeEntry({ id: 55, hours: 1.5 }))],
      request: [
        (_m: unknown, _p: unknown, body: unknown) => {
          bodies.push(body);
          return Promise.resolve(moved);
        },
      ],
    });
    const { deps } = makeDeps(api);
    await cmdEdit(deps, "55", { project: "internal", task: "201" });
    expect(bodies[0]).toEqual({ project_id: 12, task_id: 201 });
  });

  test("no carryover on a disjoint project fails with the task list", async () => {
    const api = apiStub({
      ...base,
      timeEntry: [Promise.resolve(timeEntry({ id: 55, hours: 1.5 }))],
    });
    const { deps } = makeDeps(api);
    expect(cmdEdit(deps, "55", { project: "internal" })).rejects.toThrow(
      /task "Development" is not on Internal and no --task given[\s\S]*Development Budget/,
    );
  });

  test("task-only move resolves against the entry's current project", async () => {
    const moved = timeEntry({ id: 55, task: { id: 101, name: "Analysis" } });
    const bodies: unknown[] = [];
    const api = apiStub({
      ...base,
      timeEntry: [Promise.resolve(timeEntry({ id: 55, hours: 1.5 }))],
      request: [
        (_m: unknown, _p: unknown, body: unknown) => {
          bodies.push(body);
          return Promise.resolve(moved);
        },
      ],
    });
    const { deps } = makeDeps(api);
    await cmdEdit(deps, "55", { task: "analysis" });
    expect(bodies[0]).toEqual({ task_id: 101 });
  });

  test("single-task target autopicks without --task", async () => {
    const moved = timeEntry({ id: 55, project: { id: 13, name: "Solo" } });
    const bodies: unknown[] = [];
    const api = apiStub({
      ...base,
      projectAssignments: [
        [
          assignment({ id: 10, name: "Website Phase 1" }, "Acme", shared),
          assignment({ id: 13, name: "Solo" }, null, [{ id: 300, name: "Only Task" }]),
        ],
      ],
      timeEntry: [Promise.resolve(timeEntry({ id: 55, hours: 1.5 }))],
      request: [
        (_m: unknown, _p: unknown, body: unknown) => {
          bodies.push(body);
          return Promise.resolve(moved);
        },
      ],
    });
    const { deps } = makeDeps(api);
    await cmdEdit(deps, "55", { project: "solo" });
    expect(bodies[0]).toEqual({ project_id: 13, task_id: 300 });
  });

  test("hours-only edit keeps the edited verb and skips the GET", async () => {
    const bodies: unknown[] = [];
    const api = apiStub({
      ...base,
      request: [
        (_m: unknown, _p: unknown, body: unknown) => {
          bodies.push(body);
          return Promise.resolve(timeEntry({ id: 55, hours: 2 }));
        },
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdEdit(deps, "55", { hours: "2" });
    expect(bodies[0]).toEqual({ hours: 2 });
    expect(r.text).toContain("edited Acme / Website / Development");
  });

  test("nothing to edit lists all fields", async () => {
    const { deps } = makeDeps(apiStub(base));
    expect(cmdEdit(deps, "55", {})).rejects.toThrow(/nothing to edit.*--project.*--task/);
  });
});

describe("cmdEdit reorder", () => {
  const me = { id: 7, first_name: "A", last_name: "B", email: "a@b.c" };
  const mk = (id: number, taskId: number, taskName: string, hours: number, notes: string | null = null) =>
    timeEntry({
      id,
      spent_date: "2026-09-15",
      hours,
      notes,
      project: { id: 10, name: "Website" },
      task: { id: taskId, name: taskName },
    });
  const a = mk(10, 20, "Development", 1, "build");
  const b = mk(20, 21, "Design", 2);
  const ref = { id: "ext-c", group_id: "g", account_id: "a", permalink: "https://tracker.example/ref" };
  const c = { ...mk(30, 22, "Analysis", 0.5, "analysis"), external_reference: ref };
  const base = {
    me: [me],
    company: [{ wants_timestamp_timers: false }],
  };

  test("recreates the changed suffix in order, then deletes the old entries", async () => {
    const bodies: unknown[] = [];
    const deleted: number[] = [];
    const queries: QueryParams[] = [];
    const api = apiStub({
      ...base,
      timeEntry: [c],
      timeEntries: [
        (params: QueryParams) => {
          queries.push(params);
          return Promise.resolve([c, b, a]);
        },
      ],
      createTimeEntry: [
        (body: unknown) => {
          bodies.push(body);
          return Promise.resolve({ ...c, id: 101 });
        },
        (body: unknown) => {
          bodies.push(body);
          return Promise.resolve({ ...b, id: 102 });
        },
      ],
      deleteEntry: [
        (id: number) => {
          deleted.push(id);
          return Promise.resolve();
        },
        (id: number) => {
          deleted.push(id);
          return Promise.resolve();
        },
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdEdit(deps, "30", { before: "20" });
    expect(queries[0]).toMatchObject({ user_id: 7, from: "2026-09-15", to: "2026-09-15" });
    expect(bodies).toEqual([
      {
        project_id: 10,
        task_id: 22,
        spent_date: "2026-09-15",
        hours: 0.5,
        notes: "analysis",
        external_reference: ref,
      },
      { project_id: 10, task_id: 21, spent_date: "2026-09-15", hours: 2 },
    ]);
    expect(deleted).toEqual([20, 30]);
    expect(r.text).toBe(
      "reordered 2026-09-15 (2 entries replaced)\n  101  Acme / Website / Analysis (was 30)\n  102  Acme / Website / Design (was 20)",
    );
    const json = r.json as {
      reordered: boolean;
      date: string;
      entries: { id: number }[];
      mapping: { oldId: number; newId: number }[];
    };
    expect(json.reordered).toBe(true);
    expect(json.date).toBe("2026-09-15");
    expect(json.entries.map((e) => e.id)).toEqual([10, 101, 102]);
    expect(json.mapping).toEqual([
      { oldId: 30, newId: 101 },
      { oldId: 20, newId: 102 },
    ]);
  });

  test("--after recreates from the first moved entry", async () => {
    const bodies: unknown[] = [];
    const deleted: number[] = [];
    const api = apiStub({
      ...base,
      timeEntry: [a],
      timeEntries: [[b, a]],
      createTimeEntry: [
        (body: unknown) => {
          bodies.push(body);
          return Promise.resolve({ ...b, id: 101 });
        },
        (body: unknown) => {
          bodies.push(body);
          return Promise.resolve({ ...a, id: 102 });
        },
      ],
      deleteEntry: [
        (id: number) => {
          deleted.push(id);
          return Promise.resolve();
        },
        (id: number) => {
          deleted.push(id);
          return Promise.resolve();
        },
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdEdit(deps, "10", { after: "20" });
    expect(bodies.map((body) => (body as { project_id: number; task_id: number }).task_id)).toEqual([21, 20]);
    expect(deleted).toEqual([10, 20]);
    expect(r.text).toContain("  101  Acme / Website / Design (was 20)");
    expect(r.text).toContain("  102  Acme / Website / Development (was 10)");
  });

  test("a no-op move writes nothing", async () => {
    const api = apiStub({ ...base, timeEntry: [a], timeEntries: [[b, a]] });
    const { deps } = makeDeps(api);
    const r = await cmdEdit(deps, "10", { before: "20" });
    expect(r.text).toBe("already in order: Acme / Website / Development (id 10)");
    const json = r.json as { reordered: boolean; mapping: unknown[]; entries: { id: number }[] };
    expect(json.reordered).toBe(false);
    expect(json.mapping).toEqual([]);
    expect(json.entries.map((e) => e.id)).toEqual([10, 20]);
  });

  test("rejects conflicting flags, self-placement, and missing anchor", async () => {
    const { deps } = makeDeps(apiStub({}));
    await expect(cmdEdit(deps, "10", { before: "20", after: "20" })).rejects.toThrow(/pick one/);
    const others = [{ hours: "1" }, { notes: "x" }, { date: "2026-09-15" }, { project: "acme" }, { task: "dev" }];
    for (const other of others) {
      await expect(cmdEdit(deps, "10", { before: "20", ...other })).rejects.toThrow(/cannot be combined/);
    }
    await expect(cmdEdit(deps, "10", { before: "10" })).rejects.toThrow(/relative to itself/);
    await expect(cmdEdit(deps, "10", { before: "abc" })).rejects.toThrow(/bad entry id/);

    const api = apiStub({ ...base, timeEntry: [a], timeEntries: [[b, a]] });
    const { deps: deps2 } = makeDeps(api);
    await expect(cmdEdit(deps2, "10", { before: "99" })).rejects.toThrow(/entry 99 is not on 2026-09-15/);

    const missingTarget = apiStub({ ...base, timeEntry: [a], timeEntries: [[b]] });
    const { deps: deps3 } = makeDeps(missingTarget);
    await expect(cmdEdit(deps3, "10", { before: "20" })).rejects.toThrow(/entry 10 is not on 2026-09-15/);
  });

  test("refuses timestamp-timer accounts", async () => {
    const api = apiStub({
      me: [me],
      company: [{ wants_timestamp_timers: true }],
      timeEntry: [b],
      timeEntries: [[a, b]],
    });
    const { deps } = makeDeps(api);
    await expect(cmdEdit(deps, "20", { before: "10" })).rejects.toThrow(/reorder requires duration timers/);
  });

  test("refuses entries that cannot be deleted", async () => {
    const cases: [Partial<typeof b>, RegExp][] = [
      [{ is_running: true }, /entry 20 is running/],
      [{ is_locked: true }, /entry 20 is locked/],
      [{ is_billed: true }, /entry 20 is billed/],
      [{ approval_status: "submitted" }, /entry 20 is approval status submitted/],
    ];
    for (const [overrides, pattern] of cases) {
      const blocked = { ...b, ...overrides };
      const api = apiStub({ ...base, timeEntry: [blocked], timeEntries: [[a, blocked]] });
      const { deps } = makeDeps(api);
      await expect(cmdEdit(deps, "20", { before: "10" })).rejects.toThrow(pattern);
    }
  });

  test("keeps a locked entry outside the recreated suffix", async () => {
    const locked = { ...mk(5, 23, "Support", 1), is_locked: true };
    const x = mk(10, 20, "Development", 1);
    const y = mk(20, 21, "Design", 2);
    const deleted: number[] = [];
    const api = apiStub({
      ...base,
      timeEntry: [y],
      timeEntries: [[y, x, locked]],
      createTimeEntry: [() => Promise.resolve({ ...y, id: 101 }), () => Promise.resolve({ ...x, id: 102 })],
      deleteEntry: [
        (id: number) => {
          deleted.push(id);
          return Promise.resolve();
        },
        (id: number) => {
          deleted.push(id);
          return Promise.resolve();
        },
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdEdit(deps, "20", { before: "10" });
    expect(deleted).toEqual([10, 20]);
    const json = r.json as { entries: { id: number }[] };
    expect(json.entries.map((e) => e.id)).toEqual([5, 101, 102]);
  });

  test("rolls back created copies when a create fails", async () => {
    const deleted: number[] = [];
    const api = apiStub({
      ...base,
      timeEntry: [b],
      timeEntries: [[a, b]],
      createTimeEntry: [() => Promise.resolve({ ...b, id: 101 }), () => Promise.reject(new Error("boom"))],
      deleteEntry: [
        (id: number) => {
          deleted.push(id);
          return Promise.resolve();
        },
      ],
    });
    const { deps } = makeDeps(api);
    await expect(cmdEdit(deps, "20", { before: "10" })).rejects.toThrow(
      /reorder failed creating replacement for entry 10: boom; originals untouched/,
    );
    expect(deleted).toEqual([101]);
  });

  test("reports rollback leftovers and old-delete failures by id", async () => {
    const rollbackApi = apiStub({
      ...base,
      timeEntry: [b],
      timeEntries: [[a, b]],
      createTimeEntry: [() => Promise.resolve({ ...b, id: 101 }), () => Promise.reject(new Error("boom"))],
      deleteEntry: [() => Promise.reject(new Error("down"))],
    });
    const { deps } = makeDeps(rollbackApi);
    await expect(cmdEdit(deps, "20", { before: "10" })).rejects.toThrow(/rollback could not delete new id\(s\) 101/);

    const attempted: number[] = [];
    const deleteApi = apiStub({
      ...base,
      timeEntry: [b],
      timeEntries: [[a, b]],
      createTimeEntry: [() => Promise.resolve({ ...b, id: 101 }), () => Promise.resolve({ ...a, id: 102 })],
      deleteEntry: [
        (id: number) => {
          attempted.push(id);
          return Promise.reject(new Error("no"));
        },
        (id: number) => {
          attempted.push(id);
          return Promise.resolve();
        },
      ],
    });
    const { deps: deps2 } = makeDeps(deleteApi);
    await expect(cmdEdit(deps2, "20", { before: "10" })).rejects.toThrow(
      /reorder created new id\(s\) 101, 102, but could not delete old id\(s\) 10/,
    );
    expect(attempted).toEqual([10, 20]);
  });
});

describe("requireNoteLinks", () => {
  const base = {
    me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
    projectAssignments: [[assignment({ id: 10, name: "Website" }, "Acme", [{ id: 20, name: "Development" }])]],
    company: [{ wants_timestamp_timers: false }],
  };
  const cfg: HarvestConfig = { aliases: {}, requireNoteLinks: true };

  test("log warns on an unlinked note, silent with a link", async () => {
    const unlinked = timeEntry({ id: 300, hours: 1.5, notes: "catch-up work" });
    const api = apiStub({ ...base, createTimeEntry: [Promise.resolve(unlinked)] });
    const { deps } = makeDeps(api, cfg);
    const r = await cmdLog(deps, "1:30", "website", undefined, undefined, "catch-up work");
    expect(r.text).toContain("⚠ note has no link");
    expect(r.text).toContain("harvest edit 300");

    const linked = timeEntry({ id: 301, hours: 1.5, notes: "fixing bug\nhttps://tracker.example/t/9" });
    const api2 = apiStub({ ...base, createTimeEntry: [Promise.resolve(linked)] });
    const { deps: deps2 } = makeDeps(api2, cfg);
    const r2 = await cmdLog(deps2, "1:30", "website", undefined, undefined, "fixing bug");
    expect(r2.text).not.toContain("⚠");
  });

  test("start warns for a noteless timer", async () => {
    const created = timeEntry({ id: 200, is_running: true, notes: null });
    const api = apiStub({ ...base, timeEntries: [[], []], createTimeEntry: [Promise.resolve(created)] });
    const { deps } = makeDeps(api, cfg);
    const r = await cmdStart(deps, "website");
    expect(r.text).toContain("⚠ note has no link");
  });

  test("edit warns when the resulting note has no link", async () => {
    const api = apiStub({ request: [Promise.resolve(timeEntry({ id: 55, hours: 2, notes: "still no link" }))] });
    const { deps } = makeDeps(api, cfg);
    const r = await cmdEdit(deps, "55", { notes: "still no link" });
    expect(r.text).toContain("⚠ note has no link");
  });

  test("off by default", async () => {
    const unlinked = timeEntry({ id: 300, hours: 1.5, notes: "catch-up work" });
    const api = apiStub({ ...base, createTimeEntry: [Promise.resolve(unlinked)] });
    const { deps } = makeDeps(api);
    const r = await cmdLog(deps, "1:30", "website", undefined, undefined, "catch-up work");
    expect(r.text).not.toContain("⚠");
  });
});

describe("noteHasLink", () => {
  test("detects http(s) urls", () => {
    expect(noteHasLink("work\nhttps://tracker.example/t/1")).toBe(true);
    expect(noteHasLink("http://intranet.example/x")).toBe(true);
    expect(noteHasLink("plain note")).toBe(false);
    expect(noteHasLink(null)).toBe(false);
    expect(noteHasLink(undefined)).toBe(false);
  });
});

describe("cmdDelete", () => {
  const entry = timeEntry({ id: 42, notes: "summary line\nhttps://tracker.example/t/42" });

  test("json carries the full multiline note", async () => {
    const api = apiStub({ timeEntry: [entry], deleteEntry: [null] });
    const { deps } = makeDeps(api);
    const r = await cmdDelete(deps, "42", { force: true });
    const json = r.json as { deleted: boolean; entry: { notes: string } };
    expect(json.deleted).toBe(true);
    expect(json.entry.notes).toBe("summary line\nhttps://tracker.example/t/42");
  });

  test("confirm declined cancels", async () => {
    const api = apiStub({ timeEntry: [entry] });
    const { deps } = makeDeps(api);
    const r = await cmdDelete(deps, "42", { confirm: async () => false });
    expect(r.text).toBe("cancelled");
  });

  test("confirm accepted deletes and prints a multiline note unindented", async () => {
    const api = apiStub({ timeEntry: [entry], deleteEntry: [null] });
    const { deps } = makeDeps(api);
    const r = await cmdDelete(deps, "42", { confirm: async () => true });
    expect(r.text).toBe(
      "deleted Acme / Website / Development (2026-09-15, 0:00, id 42)\nnote:\nsummary line\nhttps://tracker.example/t/42",
    );
    const json = r.json as { deleted: boolean };
    expect(json.deleted).toBe(true);
  });

  test("single-line note prints on the note line; a missing note prints no note line", async () => {
    const single = timeEntry({ id: 43, notes: "fix login" });
    const api = apiStub({ timeEntry: [single], deleteEntry: [null] });
    const { deps } = makeDeps(api);
    const r = await cmdDelete(deps, "43", { force: true });
    expect(r.text).toBe("deleted Acme / Website / Development (2026-09-15, 0:00, id 43)\nnote: fix login");

    const plain = timeEntry({ id: 44, notes: null });
    const api2 = apiStub({ timeEntry: [plain], deleteEntry: [null] });
    const { deps: deps2 } = makeDeps(api2);
    const r2 = await cmdDelete(deps2, "44", { force: true });
    expect(r2.text).toBe("deleted Acme / Website / Development (2026-09-15, 0:00, id 44)");
  });

  test("force skips confirm", async () => {
    const api = apiStub({ timeEntry: [entry], deleteEntry: [null] });
    const { deps } = makeDeps(api);
    const r = await cmdDelete(deps, "42", { force: true });
    expect(r.text.startsWith("deleted Acme")).toBe(true);
  });

  test("no force and no confirm fails with hint", async () => {
    const api = apiStub({ timeEntry: [entry] });
    const { deps } = makeDeps(api);
    expect(cmdDelete(deps, "42")).rejects.toThrow(/--force/);
  });
});
