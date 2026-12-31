import "./test-env";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarvestApiError } from "./api";
import {
  concealMoney,
  confirmDelete,
  deleteConfirm,
  documentedCommands,
  handledCommands,
  handlerFor,
  helpText,
  isAliasListForm,
  mapError,
  parseCli,
  printResult,
} from "./harvest";
import { apiStub, assignment, makeDeps, timeEntry } from "./test-support";

describe("parseCli", () => {
  test("log takes every field as a flag", () => {
    const c = parseCli([
      "log",
      "--hours",
      "1:30",
      "--project",
      "acme",
      "--task",
      "dev",
      "--date",
      "2026-09-14",
      "-n",
      "note text",
      "--json",
    ]);
    expect(c.positionals).toEqual(["log"]);
    expect([c.hours, c.project, c.task, c.date, c.note, c.json]).toEqual([
      "1:30",
      "acme",
      "dev",
      "2026-09-14",
      "note text",
      true,
    ]);
  });

  test("no command means empty positionals", () => {
    expect(parseCli([]).positionals).toEqual([]);
  });

  test("unknown flag throws", () => {
    expect(() => parseCli(["--bogus"])).toThrow();
  });

  test("bad date format throws", () => {
    expect(() => parseCli(["log", "--hours", "1", "--project", "a", "--date", "tomorrow"])).toThrow(/yyyy-mm-dd/);
  });

  test("--group-by parses dim and rejects others", () => {
    expect(parseCli(["week", "--group-by", "note"]).groupBy).toBe("note");
    expect(parseCli(["week"]).groupBy).toBeUndefined();
    expect(() => parseCli(["week", "--group-by", "wat"])).toThrow(/project, task, or note/);
  });

  test("conceal flag parses", () => {
    expect(parseCli(["status"]).conceal).toBe(false);
    expect(parseCli(["status", "--conceal"]).conceal).toBe(true);
  });

  test("day takes a date and the report flags", () => {
    const c = parseCli(["day", "2026-12-11", "--conceal", "--group-by", "note"]);
    expect(c.positionals).toEqual(["day", "2026-12-11"]);
    expect(c.conceal).toBe(true);
    expect(c.groupBy).toBe("note");
    expect(() => parseCli(["day", "2026-12-11", "--date", "2026-12-11"])).toThrow(/Unknown option/);
  });

  test("start parses --task and --offset", () => {
    const c = parseCli(["start", "acme", "--task", "dev", "--offset", "25m"]);
    expect(c.positionals).toEqual(["start", "acme"]);
    expect([c.task, c.offset]).toEqual(["dev", "25m"]);
    expect(parseCli(["start", "acme"]).offset).toBeUndefined();
  });

  test("alias forms parse", () => {
    expect(parseCli(["alias"]).positionals).toEqual(["alias"]);
    expect(parseCli(["alias", "list"]).positionals).toEqual(["alias", "list"]);
    const set = parseCli(["alias", "web", "--project", "acme", "--task", "dev"]);
    expect(set.positionals).toEqual(["alias", "web"]);
    expect([set.project, set.task]).toEqual(["acme", "dev"]);
    expect(parseCli(["alias", "-r", "acme"]).remove).toBe(true);
  });

  test("edit accepts --before and --after", () => {
    expect(parseCli(["edit", "10", "--before", "20"]).before).toBe("20");
    expect(parseCli(["edit", "10", "--after", "20"]).after).toBe("20");
    expect(() => parseCli(["log", "--before", "2"])).toThrow(/Unknown option/);
  });

  test("backup accepts --out", () => {
    expect(parseCli(["backup", "--out", "/tmp/b.json"]).out).toBe("/tmp/b.json");
    expect(parseCli(["backup"]).out).toBeUndefined();
    expect(() => parseCli(["status", "--out", "x"])).toThrow(/Unknown option/);
  });

  test("audit range flags parse and validate", () => {
    expect(parseCli(["audit", "--days", "7"]).days).toBe("7");
    const r = parseCli(["audit", "--from", "2026-08-01", "--to", "2026-08-15"]);
    expect([r.from, r.to]).toEqual(["2026-08-01", "2026-08-15"]);
    expect(() => parseCli(["audit", "--from", "yesterday"])).toThrow(/yyyy-mm-dd/);
    expect(() => parseCli(["audit", "--to", "2026/08/15"])).toThrow(/yyyy-mm-dd/);
  });

  test("per-command flags parse", () => {
    const e = parseCli([
      "edit",
      "1",
      "--hours",
      "1:30",
      "--project",
      "acme",
      "--task",
      "dev",
      "-n",
      "x",
      "--date",
      "2026-09-15",
    ]);
    expect([e.hours, e.project, e.task, e.note, e.date]).toEqual(["1:30", "acme", "dev", "x", "2026-09-15"]);
    expect(parseCli(["delete", "1", "-f"]).force).toBe(true);
    expect(parseCli(["alias", "-r", "acme"]).remove).toBe(true);
    expect(parseCli(["resume", "123", "--json"]).json).toBe(true);
  });

  test("a flag the command does not take is rejected", () => {
    expect(() => parseCli(["resume", "123", "-n", "x"])).toThrow(/harvest resume --help/);
    expect(() => parseCli(["resume", "123", "-n", "x"])).not.toThrow(/To specify/);
    expect(() => parseCli(["resume", "--bogus"])).toThrow(/harvest resume --help/);
    expect(() => parseCli(["stop", "--force"])).toThrow(/Unknown option/);
    expect(() => parseCli(["status", "--offset", "25m"])).toThrow(/Unknown option/);
    expect(() => parseCli(["delete", "1", "--hours", "1:30"])).toThrow(/Unknown option/);
  });
});

describe("helpText", () => {
  test("resume --help shows the resume usage and only its flags", () => {
    const text = helpText(parseCli(["resume", "--help"]));
    expect(text).toContain("usage: harvest resume [<entry-id>]");
    expect(text).toContain("--json");
    expect(text).not.toContain("--offset");
  });

  test("help <command> and -h reach the same text", () => {
    expect(helpText(parseCli(["log", "-h"]))).toBe(helpText(parseCli(["help", "log"])));
    expect(helpText(parseCli(["start", "--help"]))).toContain("--offset");
  });

  test("the help table and the dispatch handle the same commands", () => {
    expect([...handledCommands()].sort()).toEqual([...documentedCommands()].sort());
  });

  test("full help wraps long summaries", () => {
    const text = helpText(parseCli(["--help"])) ?? "";
    for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(100);
  });

  test("every command the dispatch handles has its own help", () => {
    const full = helpText(parseCli(["--help"]));
    for (const name of handledCommands()) {
      expect(helpText(parseCli([name, "--help"]))).not.toBe(full);
    }
  });

  test("a command with several forms lists every usage", () => {
    const text = helpText(parseCli(["alias", "--help"]));
    expect(text).toContain("harvest alias [list|ls]");
    expect(text).toContain("harvest alias <name> --project P [--task T]");
    expect(text).toContain("harvest alias -r <name>");
  });

  test("log help lists its flags", () => {
    const text = helpText(parseCli(["log", "--help"]));
    expect(text).toContain("usage: harvest log --hours H --project P [--task T] [-n text] [--date D]");
    expect(text).toContain("--hours <hours>");
    expect(text).toContain("--project <query>");
    expect(text).toContain("--task <query>");
  });

  test("delete has its own help", () => {
    const text = helpText(parseCli(["delete", "--help"]));
    expect(text).toContain("usage: harvest delete <entry-id> [--force]");
    expect(text).toContain("-f, --force");
  });

  test("day help shows its date and report flags", () => {
    const text = helpText(parseCli(["day", "--help"]));
    expect(text).toContain("usage: harvest day <yyyy-mm-dd> [--conceal] [--group-by DIM]");
    expect(text).toContain("--group-by <dim>");
  });

  test("edit help lists the reorder flags", () => {
    const text = helpText(parseCli(["edit", "--help"]));
    expect(text).toContain("--before <entry-id>");
    expect(text).toContain("--after <entry-id>");
  });

  test("backup help lists --out", () => {
    const text = helpText(parseCli(["backup", "--help"]));
    expect(text).toContain("usage: harvest backup [--out FILE]");
    expect(text).toContain("--out <path>");
  });

  test("bare --help lists every command and points at per-command help", () => {
    const text = helpText(parseCli(["--help"]));
    expect(text).toContain("usage: harvest [<command>]");
    expect(text).toContain("run harvest <command> --help");
    expect(text).toContain("alias <name> --project P [--task T]");
    expect(text).toContain("resume [<entry-id>]");
    expect(text).toContain("delete <entry-id> [--force]");
    expect(text).toContain("start <project> [-n text] [--task T] [--offset DUR]");
    expect(text).toContain("log --hours H --project P [--task T] [-n text] [--date D]");
    expect(text).toContain("today [--conceal] [--group-by DIM]");
    expect(text).toContain("day <yyyy-mm-dd> [--conceal] [--group-by DIM]");
    expect(text).toContain("backup [--out FILE]");
    expect(text).not.toContain("hide money amounts");
  });

  test("no help flag means no help text", () => {
    expect(helpText(parseCli(["resume"]))).toBeNull();
    expect(helpText(parseCli(["status", "--conceal"]))).toBeNull();
  });
});

describe("handler wiring", () => {
  test("start passes --task to cmdStart", async () => {
    const bodies: unknown[] = [];
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      projectAssignments: [
        [
          assignment({ id: 10, name: "Website" }, "Acme", [
            { id: 20, name: "Development" },
            { id: 21, name: "Design" },
          ]),
        ],
      ],
      timeEntries: [[]],
      company: [{ wants_timestamp_timers: false }],
      createTimeEntry: [
        (body: unknown) => {
          bodies.push(body);
          return Promise.resolve(timeEntry({ id: 200, is_running: true }));
        },
      ],
    });
    const { deps } = makeDeps(api);
    const cli = parseCli(["start", "website", "--task", "design", "-n", "x"]);
    const handler = handlerFor("start");
    if (!handler) throw new Error("missing start handler");
    await handler.run(deps, ["website"], cli);
    expect(bodies[0]).toEqual({ project_id: 10, task_id: 21, spent_date: "2026-09-15", notes: "x" });
  });

  test("log passes hours, project, task, date, and note from flags", async () => {
    const bodies: unknown[] = [];
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      projectAssignments: [
        [
          assignment({ id: 10, name: "Website" }, "Acme", [
            { id: 20, name: "Development" },
            { id: 21, name: "Design" },
          ]),
        ],
      ],
      company: [{ wants_timestamp_timers: false }],
      createTimeEntry: [
        (body: unknown) => {
          bodies.push(body);
          return Promise.resolve(timeEntry({ id: 300, hours: 1.5, spent_date: "2026-09-14", notes: "catch-up" }));
        },
      ],
    });
    const { deps } = makeDeps(api);
    const cli = parseCli([
      "log",
      "--hours",
      "1:30",
      "--project",
      "website",
      "--task",
      "design",
      "--date",
      "2026-09-14",
      "-n",
      "catch-up",
    ]);
    const handler = handlerFor("log");
    if (!handler) throw new Error("missing log handler");
    await handler.run(deps, [], cli);
    expect(bodies[0]).toEqual({
      project_id: 10,
      task_id: 21,
      spent_date: "2026-09-14",
      hours: 1.5,
      notes: "catch-up",
    });
  });

  test("alias set passes --project and --task to aliasSet", async () => {
    const api = apiStub({
      projectAssignments: [[assignment({ id: 10, name: "Website" }, "Acme", [{ id: 20, name: "Development" }])]],
    });
    const { deps, configs } = makeDeps(api);
    const cli = parseCli(["alias", "web", "--project", "Website", "--task", "Development"]);
    const handler = handlerFor("alias");
    if (!handler) throw new Error("missing alias handler");
    await handler.run(deps, ["web"], cli);
    expect(configs[0]?.aliases.web).toEqual({
      projectId: 10,
      projectName: "Website",
      taskId: 20,
      taskName: "Development",
    });
  });

  test("alias list, list, and ls all list", async () => {
    const { deps } = makeDeps(apiStub({}));
    const handler = handlerFor("alias");
    if (!handler) throw new Error("missing alias handler");
    for (const args of [[], ["list"], ["ls"]]) {
      const result = await handler.run(deps, args, parseCli(["alias", ...args]));
      expect(result.text).toContain("no aliases");
      expect(result.json).toEqual({ aliases: {} });
    }
  });

  test("alias -r removes the named alias", async () => {
    const { deps, configs } = makeDeps(apiStub({}), {
      aliases: { web: { projectId: 10, projectName: "Website", taskId: null, taskName: null } },
    });
    const cli = parseCli(["alias", "-r", "web"]);
    const handler = handlerFor("alias");
    if (!handler) throw new Error("missing alias handler");
    const result = await handler.run(deps, ["web"], cli);
    expect(result.text).toBe("removed alias web");
    expect(configs[0]?.aliases).toEqual({});
  });

  test("alias rejects a set without --project and conflicting flags", async () => {
    const { deps } = makeDeps(apiStub({}));
    const handler = handlerFor("alias");
    if (!handler) throw new Error("missing alias handler");
    await expect(handler.run(deps, ["web"], parseCli(["alias", "web"]))).rejects.toThrow(/--project <project>/);
    await expect(handler.run(deps, ["web"], parseCli(["alias", "web", "--task", "dev"]))).rejects.toThrow(
      "--task requires --project",
    );
    await expect(handler.run(deps, ["web"], parseCli(["alias", "web", "-r", "--project", "x"]))).rejects.toThrow(
      /cannot be combined/,
    );
    await expect(handler.run(deps, ["web"], parseCli(["alias", "web", "-r", "--task", "dev"]))).rejects.toThrow(
      /cannot be combined/,
    );
    await expect(handler.run(deps, [], parseCli(["alias", "--project", "x"]))).rejects.toThrow(/expected nothing/);
  });
});

describe("handler backup", () => {
  test("passes --out to cmdBackup", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      company: [{ wants_timestamp_timers: false }],
      projectAssignments: [[]],
      timeEntries: [[]],
    });
    const { deps, backups } = makeDeps(api);
    const handler = handlerFor("backup");
    if (!handler) throw new Error("missing backup handler");
    await handler.run(deps, [], parseCli(["backup", "--out", "/tmp/b.json"]));
    expect(backups[0]?.path).toBe("/tmp/b.json");
  });
});

describe("handlerFor", () => {
  test("prototype names are not commands", () => {
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(handlerFor(name)).toBeUndefined();
    }
    expect(handlerFor("resume")).toBeDefined();
  });

  test("edit passes its flags to cmdEdit", async () => {
    const api = apiStub({ request: [timeEntry({ id: 55, hours: 2 })] });
    const { deps } = makeDeps(api);
    const cli = parseCli(["edit", "55", "--hours", "2", "-n", "moved"]);
    const handler = handlerFor("edit");
    if (!handler) throw new Error("missing edit handler");
    const result = await handler.run(deps, ["55"], cli);
    expect(result.json).toEqual({ entry: timeEntry({ id: 55, hours: 2 }) });
  });

  test("delete with --force deletes", async () => {
    const api = apiStub({ timeEntry: [timeEntry({ id: 55 })], deleteEntry: [() => undefined] });
    const { deps } = makeDeps(api);
    const handler = handlerFor("delete");
    if (!handler) throw new Error("missing delete handler");
    const forced = await handler.run(deps, ["55"], parseCli(["delete", "55", "--force"]));
    expect(forced.text).toContain("deleted");
  });

  test("delete confirmation rejects without a TTY and reads answers when interactive", async () => {
    await expect(
      confirmDelete({
        interactive: false,
        prompt: () => {
          throw new Error("prompt should not run");
        },
      }),
    ).rejects.toThrow(/non-interactive/);
    expect(await confirmDelete({ interactive: true, prompt: async () => "y" })).toBe(true);
    expect(await confirmDelete({ interactive: true, prompt: async () => " YES " })).toBe(true);
    expect(await confirmDelete({ interactive: true, prompt: async () => "n" })).toBe(false);
  });

  test("deleteConfirm returns no callback with --force and wires non-forced confirmation", async () => {
    expect(deleteConfirm(true, false, async () => "y")).toBeUndefined();
    const confirm = deleteConfirm(false, false, async () => "y");
    await expect(confirm?.()).rejects.toThrow(/non-interactive/);
    const interactive = deleteConfirm(false, true, async () => "y");
    expect(await interactive?.()).toBe(true);
  });
});

describe("result printing and error mapping", () => {
  const cli = (args: string[]) => parseCli(args);

  test("prints text or json, concealing money only in json", () => {
    const lines: string[] = [];
    printResult({ text: "plain", json: { totalAmount: 10, total: 2 } }, cli(["status"]), (line) => lines.push(line));
    expect(lines).toEqual(["plain"]);
    lines.length = 0;
    printResult({ text: "plain", json: { totalAmount: 10, total: 2 } }, cli(["status", "--json"]), (line) =>
      lines.push(line),
    );
    expect(JSON.parse(lines[0] ?? "{}")).toEqual({ totalAmount: 10, total: 2 });
    lines.length = 0;
    printResult(
      { text: "plain", json: { totalAmount: 10, total: 2 } },
      cli(["status", "--json", "--conceal"]),
      (line) => lines.push(line),
    );
    expect(JSON.parse(lines[0] ?? "{}")).toEqual({ total: 2 });
  });

  test("maps Harvest API errors with auth and role hints", () => {
    expect(mapError(new Error("other"))).toBeUndefined();
    expect(mapError(new HarvestApiError(401, "unauthorized"))).toEqual({
      code: 1,
      lines: [
        "harvest api error 401: unauthorized",
        "(token invalid or expired — create a new one at https://id.getharvest.com/developers)",
      ],
    });
    expect(mapError(new HarvestApiError(403, "forbidden"))).toEqual({
      code: 1,
      lines: ["harvest api error 403: forbidden", "(your Harvest role does not allow this action)"],
    });
    expect(mapError(new HarvestApiError(500, "boom"))).toEqual({
      code: 1,
      lines: ["harvest api error 500: boom"],
    });
  });
});

describe("CLI process", () => {
  async function runHarvest(...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    const home = mkdtempSync(join(tmpdir(), "harvest-test-"));
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "harvest.ts"), ...args], {
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        HARVEST_TOKEN: "test-token",
        HARVEST_ACCOUNT_ID: "test-account",
        HARVEST_TOKEN_FILE: join(home, "no-token"),
        HARVEST_ACCOUNT_FILE: join(home, "no-account"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  }

  test("a usage error exits 2", async () => {
    expect((await runHarvest("alias", "x")).code).toBe(2);
  });

  test("a prototype name is an unknown command, not a crash", async () => {
    const result = await runHarvest("constructor");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('unknown command "constructor"');
  });

  test("old positional forms are rejected", async () => {
    const log = await runHarvest("log", "1:30", "acme");
    expect(log.code).toBe(2);
    expect(log.stderr).toContain("log: too many arguments");
    const logStray = await runHarvest("log", "--hours", "1:30", "--project", "acme", "stray");
    expect(logStray.code).toBe(2);
    expect(logStray.stderr).toContain("log: too many arguments");
    const start = await runHarvest("start", "acme", "dev");
    expect(start.code).toBe(2);
    expect(start.stderr).toContain("start: too many arguments");
    const alias = await runHarvest("alias", "acme", "Acme Website");
    expect(alias.code).toBe(2);
    expect(alias.stderr).toContain("alias: too many arguments");
  });

  test("missing required flags exit 2 naming them", async () => {
    const both = await runHarvest("log");
    expect(both.code).toBe(2);
    expect(both.stderr).toContain("log: missing required flags --hours, --project");
    const project = await runHarvest("log", "--hours", "1:30");
    expect(project.code).toBe(2);
    expect(project.stderr).toContain("log: missing required flag --project");
  });

  test("an offline command builds runtime deps from the temp home", async () => {
    const result = await runHarvest("alias");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("no aliases");
  });
});

describe("isAliasListForm", () => {
  test("bare, list, and ls are the list form", () => {
    expect(isAliasListForm([])).toBe(true);
    expect(isAliasListForm(["list"])).toBe(true);
    expect(isAliasListForm(["ls"])).toBe(true);
    expect(isAliasListForm(["foo"])).toBe(false);
    expect(isAliasListForm(["list", "acme"])).toBe(false);
  });
});

describe("concealMoney", () => {
  test("strips money fields at any depth, keeps hours", () => {
    const out = concealMoney({
      totalAmount: 500,
      total: 2,
      entries: [{ id: 1, hours: 2, billable_rate: 100, cost_rate: 50, project: { id: 9, name: "X" } }],
      groups: [{ project: "X", hours: 2, amount: 200, ratedHours: 2 }],
    });
    expect(out).toEqual({
      total: 2,
      entries: [{ id: 1, hours: 2, project: { id: 9, name: "X" } }],
      groups: [{ project: "X", hours: 2, ratedHours: 2 }],
    });
  });
});
