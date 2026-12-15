import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import type { QueryParams } from "./api";
import { cmdBackup } from "./commands";
import { apiStub, assignment, makeDeps, timeEntry } from "./test-support";

describe("cmdBackup", () => {
  const me = { id: 7, first_name: "A", last_name: "B", email: "a@b.c" };
  const company = { wants_timestamp_timers: false, currency: "CZK", name: "Acme" };
  const projects = [assignment({ id: 10, name: "Website" }, "Acme", [{ id: 20, name: "Development" }])];
  const entries = [timeEntry({ id: 1, hours: 1.5, notes: "work\nhttps://example.com/1" })];

  test("writes one snapshot with user, company, projects, and user's entries", async () => {
    const params: QueryParams[] = [];
    const api = apiStub({
      me: [me],
      company: [company],
      projectAssignments: [projects],
      timeEntries: [
        (p: QueryParams) => {
          params.push(p);
          return Promise.resolve(entries);
        },
      ],
    });
    const { deps, backups } = makeDeps(api);
    deps.cache.me = { id: 99, first_name: "Old", last_name: "User", email: "old@example.com" };
    deps.cache.timestampTimers = false;
    deps.cache.currencyCode = "USD";
    deps.cache.projects = [{ id: 99, name: "Old", code: null, client: null }];
    deps.cache.fetchedAt = { me: deps.now.getTime(), company: deps.now.getTime(), projects: deps.now.getTime() };
    const r = await cmdBackup(deps, { out: "/tmp/harvest-backup.json" });
    expect(params[0]).toEqual({ user_id: 7 });
    expect(backups).toHaveLength(1);
    expect(backups[0]?.path).toBe("/tmp/harvest-backup.json");
    const snapshot = JSON.parse(backups[0]?.content ?? "");
    expect(snapshot).toEqual({
      version: 1,
      fetchedAt: deps.now.toISOString(),
      user: me,
      company,
      projectAssignments: projects,
      timeEntries: entries,
    });
    expect(r.text).toBe("wrote /tmp/harvest-backup.json (1 time entry, 1 project)");
    expect(r.json).toEqual({
      path: "/tmp/harvest-backup.json",
      fetchedAt: deps.now.toISOString(),
      timeEntries: 1,
      projectAssignments: 1,
    });
  });

  test("defaults to the timestamped backup directory", async () => {
    const api = apiStub({
      me: [me],
      company: [company],
      projectAssignments: [[]],
      timeEntries: [[]],
    });
    const { deps, backups } = makeDeps(api);
    deps.now = new Date(Date.UTC(2026, 8, 15, 10, 0, 0, 0));
    const r = await cmdBackup(deps);
    expect(backups[0]?.path).toBe(
      join(homedir(), ".local", "share", "harvest", "backups", "harvest-2026-09-15-100000-000Z.json"),
    );
    expect(r.text).toContain("(0 time entries, 0 projects)");
  });

  test("an API failure leaves no backup file", async () => {
    const api = apiStub({ me: [me], company: [new Error("api down")] });
    const { deps, backups } = makeDeps(api);
    await expect(cmdBackup(deps)).rejects.toThrow("api down");
    expect(backups).toHaveLength(0);
  });
});
