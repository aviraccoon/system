import { describe, expect, test } from "bun:test";
import type { QueryParams } from "./api";
import {
  auditIssues,
  auditRange,
  cmdAudit,
  cmdDay,
  cmdMonth,
  cmdToday,
  cmdWeek,
  dayRange,
  duplicateEntryIds,
  isWholeHour,
  monthRange,
} from "./commands";
import { apiStub, makeDeps, timeEntry } from "./test-support";

describe("entry ids in list output", () => {
  const me = { id: 7, first_name: "A", last_name: "B", email: "a@b.c" };

  test("today leads each line with the id", async () => {
    const api = apiStub({
      me: [me],
      timeEntries: [[timeEntry({ id: 3009843632, hours: 1.5, notes: "fix login" })]],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdToday(deps);
    expect(r.text).toContain("3009843632  1:30  Acme / Website / Development");
  });

  test("week leads each line with the id", async () => {
    const api = apiStub({
      me: [me],
      timeEntries: [[timeEntry({ id: 3009843640, hours: 2.25 })]],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdWeek(deps);
    expect(r.text).toContain("3009843640  2:15  Acme / Website / Development");
  });
});

describe("auditIssues", () => {
  test("missing and blank notes count as no-note", () => {
    expect(auditIssues(timeEntry({ notes: null }))).toEqual(["no-note", "zero-hours"]);
    expect(auditIssues(timeEntry({ notes: "   " }))).toEqual(["no-note", "zero-hours"]);
  });

  test("a linked note is clean", () => {
    expect(auditIssues(timeEntry({ hours: 1.5, notes: "summary\nhttps://tracker.example/t/1" }))).toEqual([]);
  });

  test("whole hours only, and never while running", () => {
    expect(isWholeHour(2)).toBe(true);
    expect(isWholeHour(2.5)).toBe(false);
    expect(isWholeHour(0)).toBe(false);
    expect(auditIssues(timeEntry({ hours: 2, is_running: true, notes: "https://x.example/1" }))).toEqual([]);
    expect(auditIssues(timeEntry({ hours: 2, notes: "https://x.example/1" }))).toEqual(["whole-hour"]);
  });
});

describe("cmdAudit", () => {
  const me = { id: 7, first_name: "A", last_name: "B", email: "a@b.c" };
  const entries = [
    timeEntry({ id: 1, spent_date: "2026-09-02", hours: 4.5, notes: "shipped it\nhttps://tracker.example/t/1" }),
    timeEntry({ id: 2, spent_date: "2026-09-03", hours: 2, notes: "no link here" }),
    timeEntry({ id: 3, spent_date: "2026-09-04", hours: 1.25, notes: null }),
    timeEntry({ id: 4, spent_date: "2026-09-05", hours: 1, is_running: true, notes: "https://tracker.example/t/4" }),
  ];
  const api = () => apiStub({ me: [me], timeEntries: [entries] });

  test("flags note and duration smells, keeps clean entries out", async () => {
    const { deps } = makeDeps(api());
    const r = await cmdAudit(deps, { month: "2026-09" });
    expect(r.text).toContain("audit 2026-09: 2 of 4 entries flagged");
    expect(r.text).toContain("2026-09-03  2  2:00  Acme / Website / Development  [no link, whole hour]");
    expect(r.text).toContain("2026-09-04  3  1:15  Acme / Website / Development  [no note]");
    expect(r.text).not.toContain("2026-09-02");
    expect(r.text).not.toContain("2026-09-05");
  });

  test("json carries per-entry issues", async () => {
    const { deps } = makeDeps(api());
    const r = await cmdAudit(deps, { month: "2026-09" });
    const json = r.json as { total: number; flagged: { id: number; issues: string[] }[] };
    expect(json.total).toBe(4);
    expect(json.flagged.map((f) => f.id)).toEqual([2, 3]);
    expect(json.flagged[0]?.issues).toEqual(["no-link", "whole-hour"]);
  });

  test("a clean month reports nothing flagged", async () => {
    const clean = [timeEntry({ id: 1, hours: 4.25, notes: "work\nhttps://tracker.example/t/1" })];
    const api2 = apiStub({ me: [me], timeEntries: [clean] });
    const { deps } = makeDeps(api2);
    const r = await cmdAudit(deps, { month: "2026-09" });
    expect(r.text).toBe("audit 2026-09: nothing flagged (1 entry)");
  });
});

describe("audit issue extras", () => {
  test("zero-hour, locked, and duplicate flags", () => {
    expect(auditIssues(timeEntry({ hours: 0, notes: "x\nhttps://t.example/1" }))).toEqual(["zero-hours"]);
    expect(auditIssues(timeEntry({ hours: 1.5, notes: "no link", is_locked: true }))).toEqual(["no-link", "locked"]);
    expect(auditIssues(timeEntry({ hours: 1.5, notes: "x\nhttps://t.example/1", is_locked: true }))).toEqual([]);
    expect(auditIssues(timeEntry({ hours: 1.5, notes: "x\nhttps://t.example/1" }), true)).toEqual(["duplicate"]);
  });
});

describe("duplicateEntryIds", () => {
  test("same date, project, task, hours, and notes", () => {
    const a = timeEntry({ id: 1, hours: 2, notes: "x" });
    const b = timeEntry({ id: 2, hours: 2, notes: "x" });
    const c = timeEntry({ id: 3, hours: 2, notes: "y" });
    expect([...duplicateEntryIds([a, b, c])]).toEqual([1, 2]);
  });

  test("running entries are ignored", () => {
    const a = timeEntry({ id: 1, hours: 2, notes: "x" });
    const b = timeEntry({ id: 2, hours: 2, notes: "x", is_running: true });
    expect(duplicateEntryIds([a, b]).size).toBe(0);
  });
});

describe("auditRange", () => {
  const now = new Date(2026, 8, 17); // Thursday

  test("month by default; --days ends today and includes it", () => {
    expect(auditRange(now, {})).toEqual({ label: "2026-09", from: "2026-09-01", to: "2026-09-30" });
    expect(auditRange(now, { days: "7" })).toEqual({ label: "last 7 days", from: "2026-09-11", to: "2026-09-17" });
    expect(auditRange(now, { days: "1" }).label).toBe("last 1 day");
  });

  test("explicit from/to", () => {
    expect(auditRange(now, { from: "2026-08-01", to: "2026-08-15" })).toEqual({
      label: "2026-08-01..2026-08-15",
      from: "2026-08-01",
      to: "2026-08-15",
    });
  });

  test("rejects mixed modes, half ranges, bad days, reversed ranges", () => {
    expect(() => auditRange(now, { month: "2026-08", days: "7" })).toThrow(/pick one range/);
    expect(() => auditRange(now, { from: "2026-08-01" })).toThrow(/--from and --to go together/);
    expect(() => auditRange(now, { days: "0" })).toThrow(/bad --days/);
    expect(() => auditRange(now, { from: "2026-08-02", to: "2026-08-01" })).toThrow(/after/);
  });
});

describe("cmdAudit ranges", () => {
  const me = { id: 7, first_name: "A", last_name: "B", email: "a@b.c" };

  test("--days narrows the query window and labels the report", async () => {
    const params: unknown[] = [];
    const clean = timeEntry({ id: 1, spent_date: "2026-09-17", hours: 1.5, notes: "x\nhttps://t.example/1" });
    const api = apiStub({
      me: [me],
      timeEntries: [
        (p: unknown) => {
          params.push(p);
          return Promise.resolve([clean]);
        },
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdAudit(deps, { days: "3" });
    expect(params[0]).toMatchObject({ from: "2026-09-13", to: "2026-09-15" });
    expect(r.text).toBe("audit last 3 days: nothing flagged (1 entry)");
    expect((r.json as { range: string }).range).toBe("last 3 days");
  });

  test("duplicates in a range are flagged together", async () => {
    const note = "x\nhttps://t.example/1";
    const a = timeEntry({ id: 1, hours: 2.25, notes: note });
    const b = timeEntry({ id: 2, hours: 2.25, notes: note });
    const api = apiStub({ me: [me], timeEntries: [[a, b]] });
    const { deps } = makeDeps(api);
    const r = await cmdAudit(deps, { month: "2026-09" });
    expect(r.text).toContain("audit 2026-09: 2 of 2 entries flagged");
    expect(r.text).toContain("1  2:15  Acme / Website / Development  [possible duplicate]");
    expect(r.text).toContain("2  2:15  Acme / Website / Development  [possible duplicate]");
  });
});

describe("cmdMonth", () => {
  const entries = [
    timeEntry({ id: 1, project: { id: 10, name: "Website" }, hours: 4.5, billable_rate: null }),
    timeEntry({ id: 2, project: { id: 10, name: "Website" }, hours: 2, billable_rate: null }),
    timeEntry({ id: 3, project: { id: 11, name: "Internal" }, hours: 1.25, billable_rate: 100 }),
  ];

  test("config rate covers all entries with exact hours", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [entries],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api, { aliases: {}, hourlyRate: 620 });
    const r = await cmdMonth(deps, "2026-09");
    expect(r.text).toContain("2026-09: 7:45 total — 4 805.00 CZK (rate 620)");
    expect(r.text).toContain("6:30  Website — 4 030.00 CZK");
    expect(r.text).toContain("1:15  Internal — 775.00 CZK");
  });

  test("without config rate, unrated entries are flagged", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [entries],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api);
    const r = await cmdMonth(deps, "2026-09");
    expect(r.text).toContain("6:30 without a rate");
    expect(r.text).toContain("1:15  Internal — 125.00 CZK");
  });

  test("month parsing", () => {
    expect(monthRange("2026-09", new Date(2026, 8, 16))).toEqual({
      label: "2026-09",
      from: "2026-09-01",
      to: "2026-09-30",
    });
    expect(monthRange("2026-02", new Date(2026, 8, 16)).to).toBe("2026-02-28");
    expect(monthRange(undefined, new Date(2026, 8, 16)).label).toBe("2026-09");
    expect(() => monthRange("september", new Date(2026, 8, 16))).toThrow(/YYYY-MM/);
    expect(() => monthRange("2026-13", new Date(2026, 8, 16))).toThrow(/YYYY-MM/);
  });
});

describe("cmdToday views", () => {
  const entries = [
    timeEntry({
      id: 2,
      project: { id: 10, name: "Website" },
      task: { id: 21, name: "Design" },
      hours: 1,
      notes: "Design home\nhttps://tracker.example/t/2",
    }),
    timeEntry({
      id: 1,
      project: { id: 10, name: "Website" },
      task: { id: 20, name: "Development" },
      hours: 3,
      notes: "Build home\nhttps://tracker.example/t/1",
    }),
  ];
  const api = () =>
    apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [entries],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });

  test("lists entries in creation (id) order", async () => {
    const { deps } = makeDeps(api());
    const r = await cmdToday(deps);
    expect(r.text).toContain("  1  3:00");
    expect(r.text).toContain("  2  1:00");
    expect(r.text.indexOf("  1  3:00")).toBeLessThan(r.text.indexOf("  2  1:00"));
  });

  test("--group-by groups hours and money", async () => {
    const { deps } = makeDeps(api(), { aliases: {}, hourlyRate: 100 });
    const r = await cmdToday(deps, { groupBy: "task" });
    expect(r.text).toContain("today: 4:00 (2 entries) — 400.00 CZK");
    expect(r.text).toContain("3:00  Website / Development — 300.00 CZK");
    expect(r.text).toContain("1:00  Website / Design — 100.00 CZK");
    const json = r.json as { groups: { key: string; hours: number; amount: number; ratedHours: number }[] };
    expect(json.groups).toEqual([
      { key: "Website / Development", hours: 3, amount: 300, ratedHours: 3 },
      { key: "Website / Design", hours: 1, amount: 100, ratedHours: 1 },
    ]);
  });

  test("--conceal hides money from grouped output", async () => {
    const { deps } = makeDeps(api(), { aliases: {}, hourlyRate: 100 });
    const r = await cmdToday(deps, { groupBy: "project", conceal: true });
    expect(r.text).toContain("today: 4:00 (2 entries)");
    expect(r.text).not.toContain("CZK");
    expect(r.text).not.toContain("400.00");
  });
});

describe("cmdDay", () => {
  const entries = [
    timeEntry({
      id: 2,
      spent_date: "2026-12-11",
      project: { id: 10, name: "Website" },
      task: { id: 21, name: "Design" },
      hours: 1,
      notes: "Design home\nhttps://tracker.example/t/2",
    }),
    timeEntry({
      id: 1,
      spent_date: "2026-12-11",
      project: { id: 10, name: "Website" },
      task: { id: 20, name: "Development" },
      hours: 3,
      notes: "Build home\nhttps://tracker.example/t/1",
    }),
  ];

  test("reads one date with the same layout as today", async () => {
    const params: QueryParams[] = [];
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [
        (p: QueryParams) => {
          params.push(p);
          return Promise.resolve(entries);
        },
      ],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api, { aliases: {}, hourlyRate: 100 });
    const r = await cmdDay(deps, "2026-12-11");
    expect(params[0]).toMatchObject({ user_id: 7, from: "2026-12-11", to: "2026-12-11" });
    expect(r.text).toContain("2026-12-11: 4:00 (2 entries) — 400.00 CZK");
    expect(r.text).toContain("  1  3:00  Acme / Website / Development — 300.00 CZK");
    expect(r.text).toContain("  2  1:00  Acme / Website / Design — 100.00 CZK");
    const json = r.json as { entries: unknown[]; total: number; totalAmount: number };
    expect(json.entries).toHaveLength(2);
    expect(json.total).toBe(4);
    expect(json.totalAmount).toBe(400);
  });

  test("supports --group-by and --conceal", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [entries],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });
    const { deps } = makeDeps(api, { aliases: {}, hourlyRate: 100 });
    const r = await cmdDay(deps, "2026-12-11", { groupBy: "task", conceal: true });
    expect(r.text).toContain("2026-12-11: 4:00 (2 entries)");
    expect(r.text).not.toContain("CZK");
    expect(r.text).toContain("3:00  Website / Development");
    expect(r.text).toContain("1:00  Website / Design");
    const json = r.json as { groups: { key: string; hours: number }[] };
    expect(json.groups.map((g) => [g.key, g.hours])).toEqual([
      ["Website / Development", 3],
      ["Website / Design", 1],
    ]);
  });

  test("rejects malformed or nonexistent dates before any request", () => {
    const { deps } = makeDeps(apiStub({}));
    expect(cmdDay(deps, "tomorrow")).rejects.toThrow(/day must be yyyy-mm-dd/);
    expect(cmdDay(deps, "2026-13-01")).rejects.toThrow(/day must be a real date/);
    expect(cmdDay(deps, "2026-02-30")).rejects.toThrow(/day must be a real date/);
  });

  test("validates calendar dates in UTC, including four-digit years under 100", () => {
    expect(dayRange("0099-12-31")).toEqual({ label: "0099-12-31", from: "0099-12-31", to: "0099-12-31" });
    expect(dayRange("2024-02-29").to).toBe("2024-02-29");
    expect(dayRange("2011-12-30").from).toBe("2011-12-30");
    expect(() => dayRange("2023-02-29")).toThrow(/day must be a real date/);
  });
});

describe("cmdWeek views", () => {
  const entries = [
    timeEntry({ id: 6, spent_date: "2026-09-15", project: { id: 11, name: "Internal" }, hours: 1.5 }),
    timeEntry({ id: 5, spent_date: "2026-09-14", project: { id: 10, name: "Website" }, hours: 2 }),
  ];
  const api = () =>
    apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [entries],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });

  test("groups by day in ISO order, then per-project totals", async () => {
    const { deps } = makeDeps(api(), { aliases: {}, hourlyRate: 100 });
    const r = await cmdWeek(deps);
    expect(r.text).toContain("2026-09-14: 2:00 — 200.00 CZK");
    expect(r.text).toContain("2026-09-15: 1:30 — 150.00 CZK");
    expect(r.text).toContain("week: 3:30 — 350.00 CZK");
    expect(r.text).toContain("  2:00  Website");
    expect(r.text).toContain("  1:30  Internal");
    expect(r.text.indexOf("2026-09-14:")).toBeLessThan(r.text.indexOf("2026-09-15:"));
    expect(r.text.indexOf("  2:00  Website")).toBeLessThan(r.text.indexOf("  1:30  Internal"));
  });

  test("--group-by and --conceal regroup the whole week", async () => {
    const { deps } = makeDeps(api(), { aliases: {}, hourlyRate: 100 });
    const r = await cmdWeek(deps, { groupBy: "task", conceal: true });
    expect(r.text).toContain("week: 3:30");
    expect(r.text).not.toContain("CZK");
    expect(r.text).toContain("  2:00  Website / Development");
    expect(r.text).toContain("  1:30  Internal / Development");
    expect(r.text.indexOf("  2:00  Website / Development")).toBeLessThan(
      r.text.indexOf("  1:30  Internal / Development"),
    );
    const json = r.json as { groups: { key: string; hours: number; amount: number; ratedHours: number }[] };
    expect(json.groups).toEqual([
      { key: "Website / Development", hours: 2, amount: 200, ratedHours: 2 },
      { key: "Internal / Development", hours: 1.5, amount: 150, ratedHours: 1.5 },
    ]);
  });
});

describe("cmdMonth grouping", () => {
  const entries = [
    timeEntry({
      id: 1,
      project: { id: 10, name: "Website" },
      task: { id: 20, name: "Development" },
      hours: 3,
      billable_rate: null,
      notes: "Build the thing\nhttps://tracker.example/t/1",
    }),
    timeEntry({
      id: 2,
      project: { id: 10, name: "Website" },
      task: { id: 21, name: "Design" },
      hours: 1,
      billable_rate: null,
    }),
  ];
  const api = () =>
    apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      timeEntries: [entries],
      company: [{ wants_timestamp_timers: false, currency: "czk" }],
    });

  test("--group-by task flattens with project prefix", async () => {
    const { deps } = makeDeps(api(), { aliases: {}, hourlyRate: 100 });
    const r = await cmdMonth(deps, "2026-09", { groupBy: "task" });
    expect(r.text).toContain("3:00  Website / Development — 300.00 CZK");
    expect(r.text).toContain("1:00  Website / Design — 100.00 CZK");
  });

  test("--group-by note merges by first line", async () => {
    const { deps } = makeDeps(api(), { aliases: {}, hourlyRate: 100 });
    const r = await cmdMonth(deps, "2026-09", { groupBy: "note" });
    expect(r.text).toContain("3:00  Build the thing — 300.00 CZK");
    expect(r.text).toContain("1:00  (no note) — 100.00 CZK");
  });
});
