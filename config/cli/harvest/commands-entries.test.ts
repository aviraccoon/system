import { describe, expect, test } from "bun:test";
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
