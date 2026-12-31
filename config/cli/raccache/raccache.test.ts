import "./test-env";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Device, type Machine, type Paths, paths } from "./config";
import {
  type ControlDeps,
  control,
  type FilterDeps,
  parseCli,
  printFilters,
  realControlDeps,
  realFilterDeps,
  realStatusDeps,
  type StatusDeps,
  selectDevices,
  status,
} from "./raccache";

const device = (name: string, local = false): Device => ({ name, local, units: [] });

describe("parseCli", () => {
  test("defaults to a status snapshot", () => {
    const cli = parseCli([]);
    expect(cli.command).toBe("status");
    expect(cli.interval).toBe(30);
    expect(cli.watch).toBe(false);
    expect(cli.devices).toEqual([]);
  });

  test("run carries the dry-run and scope flags", () => {
    const cli = parseCli(["run", "--dry-run", "--only", "dev", "--destination", "r2"]);
    expect(cli.command).toBe("run");
    expect(cli.dryRun).toBe(true);
    expect(cli.only).toBe("dev");
    expect(cli.destination).toBe("r2");
  });

  test("--path is repeatable and empty by default", () => {
    expect(parseCli(["run", "--path", "Downloads", "--path", "Pictures/x.png"]).path).toEqual([
      "Downloads",
      "Pictures/x.png",
    ]);
    expect(parseCli(["run"]).path).toEqual([]);
  });

  test("filters takes the target as a positional", () => {
    const cli = parseCli(["filters", "dev"]);
    expect(cli.command).toBe("filters");
    expect(cli.target).toBe("dev");
  });

  test("a flag the command does not take is rejected", () => {
    expect(() => parseCli(["run", "--watch"])).toThrow(/Unknown option/);
    expect(() => parseCli(["status", "--dry-run"])).toThrow(/Unknown option/);
    expect(() => parseCli(["pause", "--only", "dev"])).toThrow(/Unknown option/);
  });

  test("--device is repeatable", () => {
    const cli = parseCli(["pause", "--device", "a", "--device", "b"]);
    expect(cli.command).toBe("pause");
    expect(cli.devices).toEqual(["a", "b"]);
  });

  test("rejects a non-positive or non-numeric interval", () => {
    expect(() => parseCli(["--interval", "abc"])).toThrow();
    expect(() => parseCli(["--interval", "0"])).toThrow();
    expect(() => parseCli(["--interval", "-5"])).toThrow();
  });

  test("rejects unknown commands", () => {
    expect(() => parseCli(["frobnicate"])).toThrow();
  });
});

describe("CLI process", () => {
  let home = "";
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "raccache-test-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  async function runRaccache(...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "raccache.ts"), ...args], {
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_STATE_HOME: join(home, ".local/state"),
        RACCACHE_CONFIG_DIR: join(home, ".config/raccache"),
        RACCACHE_LOG: join(home, "raccache.log"),
        RACCACHE_SECRETS_ENV: join(home, "no-secrets.env"),
        RACCACHE_NTFY_URL: "",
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

  test("an unknown command exits 2", async () => {
    const result = await runRaccache("frob");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('unknown command "frob"');
  });

  test("a flag on the wrong command exits 2", async () => {
    const result = await runRaccache("run", "--json");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("raccache run --help");
  });

  test("filters prints the generated rules for a target", async () => {
    const configDir = join(home, ".config/raccache");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "targets.toml"), `[[target]]\ndest = "dev"\nsrc = "${home}"\n`);
    writeFileSync(join(configDir, "destinations.toml"), `[[destination]]\nname = "stub"\nremote = "stub:laptop"\n`);
    const result = await runRaccache("filters");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--- dev");
    expect(result.stdout).toContain("+ AGENTS.local.md");
    expect(existsSync(join(configDir, "filter.dev"))).toBe(true);
  });

  test("status prints a snapshot and rejects unknown devices", async () => {
    const ok = await runRaccache("status", "--json");
    expect(ok.code).toBe(0);
    const parsed = JSON.parse(ok.stdout) as { devices: Array<{ local: boolean }> };
    expect(parsed.devices.some((entry) => entry.local)).toBe(true);
    const missing = await runRaccache("status", "--device", "ghost");
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("unknown device 'ghost'");
  });

  test("pause and resume control the local device", async () => {
    const configDir = join(home, ".config/raccache");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "devices.toml"), `[[device]]\nname = "laptop"\nlocal = true\n`);
    const paused = await runRaccache("pause", "--device", "laptop");
    expect(paused.code).toBe(0);
    expect(existsSync(join(configDir, "pause"))).toBe(true);
    const resumed = await runRaccache("resume", "--device", "laptop");
    expect(resumed.code).toBe(0);
    expect(existsSync(join(configDir, "pause"))).toBe(false);
    const missing = await runRaccache("pause", "--device", "ghost");
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("unknown device 'ghost'");
  });

  test("the run command reaches runBackup with runtime deps", async () => {
    const configDir = join(home, ".config/raccache");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config"), "RCLONE=/nonexistent/rclone\nPOWER_GUARD=0\n");
    const result = await runRaccache("run");
    expect(result.code).toBe(1);
    expect(readFileSync(join(home, "raccache.log"), "utf8")).toContain("ERROR: rclone not runnable");
  });
});

describe("runtime adapters", () => {
  test("wire paths, devices and timing without touching live services", () => {
    const control = realControlDeps();
    expect(typeof control.paths).toBe("function");
    expect(typeof control.ssh).toBe("function");
    expect(typeof control.exec).toBe("function");
    expect(control.paths().dir).toBe(process.env.RACCACHE_CONFIG_DIR ?? "");

    const filter = realFilterDeps();
    expect(typeof filter.loadMachine).toBe("function");
    expect(typeof filter.generateFilter).toBe("function");
    expect(typeof filter.log).toBe("function");
    expect(typeof filter.error).toBe("function");
    expect(filter.paths().dir).toBe(process.env.RACCACHE_CONFIG_DIR ?? "");

    const runtime = realStatusDeps();
    expect(typeof runtime.collect).toBe("function");
    expect(typeof runtime.write).toBe("function");
    expect(typeof runtime.installSignals).toBe("function");
    expect(typeof runtime.exit).toBe("function");
    expect(typeof runtime.sleep).toBe("function");
    expect(runtime.isTTY).toBe(Boolean(process.stdout.isTTY));
    expect(runtime.now()).toBeGreaterThan(0);
    expect(runtime.loadMachine(runtime.paths()).errors.length).toBeGreaterThan(0);
  });
});

describe("selectDevices", () => {
  const devices = [device("laptop", true), device("server"), device("nas")];

  test("no names selects everything", () => {
    expect(selectDevices(devices, []).devices).toHaveLength(3);
  });

  test("names select a subset and report unknown ones", () => {
    const { devices: selected, unknown } = selectDevices(devices, ["server", "ghost"]);
    expect(selected.map((entry) => entry.name)).toEqual(["server"]);
    expect(unknown).toEqual(["ghost"]);
  });
});

const scratch: string[] = [];
const scratchDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "raccache-cli-"));
  scratch.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const systemdDevice = (): Device => ({
  name: "server",
  local: false,
  ssh: "server.example",
  units: [
    { unit: "backup-a", log: "a" },
    { unit: "backup-b", log: "b" },
  ],
});

const agentDevice = (): Device => ({ name: "nas", local: false, ssh: "nas.example", units: [] });

const controlDeps = (p: Paths, overrides: Partial<ControlDeps> = {}): ControlDeps => ({
  paths: () => p,
  ssh: () => ({ ok: true, out: "" }),
  exec: () => undefined,
  ...overrides,
});

describe("control", () => {
  test("local pause, resume and status notes", () => {
    const p = paths({ dir: join(scratchDir(), "config") });
    const deps = controlDeps(p);
    expect(control("pause", [device("laptop", true)], deps)).toEqual([`local: paused (${p.pause})`]);
    expect(existsSync(p.pause)).toBe(true);
    expect(control("resume", [device("laptop", true)], deps)).toEqual(["local: resumed"]);
    expect(existsSync(p.pause)).toBe(false);
    expect(control("resume", [device("laptop", true)], deps)).toEqual(["local: was not paused"]);
    expect(control("unknown", [device("laptop", true)], deps)).toEqual([]);
  });

  test("local stop reports whether pkill matched", () => {
    const p = paths({ dir: join(scratchDir(), "config") });
    const patterns: string[] = [];
    const none = control(
      "stop",
      [device("laptop", true)],
      controlDeps(p, {
        exec: (_cmd, args) => {
          patterns.push(args[1] ?? "");
          throw new Error("no process");
        },
      }),
    );
    expect(none).toEqual(["local: nothing was running"]);
    expect(patterns).toEqual(["raccache(\\.ts)? run", "rclone sync"]);
    const matched = control("stop", [device("laptop", true)], controlDeps(p));
    expect(matched).toEqual(["local: stopped in-flight job(s)"]);
  });

  test("systemd device commands and failure attribution", () => {
    const p = paths({ dir: join(scratchDir(), "config") });
    const calls: Array<{ host: string; command: string }> = [];
    const ok = (host: string, command: string) => {
      calls.push({ host, command });
      return { ok: true, out: "" };
    };
    expect(control("pause", [systemdDevice()], controlDeps(p, { ssh: ok }))).toEqual(["server: paused"]);
    expect(calls.at(-1)?.command).toContain('touch "$HOME/.config/raccache/pause"');
    expect(control("resume", [systemdDevice()], controlDeps(p, { ssh: ok }))).toEqual(["server: resumed"]);
    expect(calls.at(-1)?.command).toBe('rm -f "$HOME/.config/raccache/pause"');
    expect(control("stop", [systemdDevice()], controlDeps(p, { ssh: ok }))).toEqual([
      "server: stopped in-flight job(s)",
    ]);
    expect(calls.at(-1)?.command).toBe("systemctl --user stop backup-a.service backup-b.service");
    expect(control("unknown", [systemdDevice()], controlDeps(p, { ssh: ok }))).toEqual([]);
    expect(
      control("pause", [systemdDevice()], controlDeps(p, { ssh: () => ({ ok: false, out: "", reason: "command" }) })),
    ).toEqual(["server: pause failed"]);
    expect(
      control("pause", [systemdDevice()], controlDeps(p, { ssh: () => ({ ok: false, out: "", reason: "ssh" }) })),
    ).toEqual(["server: ssh failed"]);
  });

  test("agent device delegates and reports failures", () => {
    const p = paths({ dir: join(scratchDir(), "config") });
    const result = (response: { ok: boolean; out: string; reason?: "ssh" | "command" }) => {
      return () => response;
    };
    expect(control("resume", [agentDevice()], controlDeps(p, { ssh: result({ ok: true, out: "" }) }))).toEqual([
      "nas: resume ok",
    ]);
    expect(control("stop", [agentDevice()], controlDeps(p, { ssh: result({ ok: true, out: "stopped" }) }))).toEqual([
      "nas: stopped",
    ]);
    expect(
      control("stop", [agentDevice()], controlDeps(p, { ssh: result({ ok: false, out: "", reason: "command" }) })),
    ).toEqual(["nas: stop failed"]);
    expect(
      control("pause", [agentDevice()], controlDeps(p, { ssh: result({ ok: false, out: "", reason: "ssh" }) })),
    ).toEqual(["nas: ssh failed"]);
  });
});

describe("printFilters", () => {
  const machine = (errors: string[] = []): Machine => {
    const p = paths({ dir: "/tmp/example" });
    return {
      paths: p,
      settings: {
        powerGuard: true,
        bwLimit: "63M",
        rclone: "rclone",
        git: "git",
        brctl: "brctl",
        include: [],
        exclude: [],
      },
      targets: [{ dest: "dev", src: "/home/example/dev", gitignore: false }],
      destinations: [],
      devices: [],
      env: {},
      warnings: [],
      errors,
    };
  };
  const stats = { include: 1, exclude: 2, gitignore: 3, user: 4, slice: 0, repos: 1 };
  const filterDeps = (overrides: Partial<FilterDeps> = {}): FilterDeps => ({
    paths: () => paths({ dir: "/tmp/example" }),
    loadMachine: () => machine(),
    generateFilter: () => {
      throw new Error("unused");
    },
    log: () => undefined,
    error: () => undefined,
    ...overrides,
  });

  test("reports config errors and unknown targets", () => {
    const errors: string[] = [];
    const failed = printFilters(
      parseCli(["filters"]),
      filterDeps({ loadMachine: () => machine(["bad config"]), error: (line) => errors.push(line) }),
    );
    expect(failed).toBe(1);
    expect(errors).toEqual(["error: bad config"]);
    const unknown = printFilters(parseCli(["filters", "ghost"]), filterDeps({ error: (line) => errors.push(line) }));
    expect(unknown).toBe(1);
    expect(errors.at(-1)).toBe("error: no target named 'ghost'");
  });

  test("prints header, stats, warnings, rules and fails on rule errors", () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const ok = printFilters(
      parseCli(["filters"]),
      filterDeps({
        generateFilter: () => ({
          file: "/tmp/filter.dev",
          rules: { lines: ["+ a", "- b"], errors: [], stats },
          repoErrors: ["bad repo"],
        }),
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
      }),
    );
    expect(ok).toBe(0);
    expect(errors).toEqual(["warn: bad repo"]);
    expect(logs).toEqual([
      "--- dev  (/home/example/dev) → /tmp/filter.dev",
      "3 from 1 repos, 4 from ignore, 1 includes, 2 excludes",
      "+ a",
      "- b",
    ]);

    logs.length = 0;
    errors.length = 0;
    const bad = printFilters(
      parseCli(["filters", "dev", "--path", "x"]),
      filterDeps({
        generateFilter: () => ({
          file: "/tmp/filter.dev.slice",
          rules: { lines: [], errors: ["bad path"], stats: { ...stats, slice: 1 } },
          repoErrors: [],
        }),
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
      }),
    );
    expect(bad).toBe(1);
    expect(errors).toEqual(["error: bad path"]);
    expect(logs[1]).toBe("3 from 1 repos, 4 from ignore, 1 includes, 2 excludes, 1 slice");
  });
});

describe("status", () => {
  const side = (label: string) => ({
    label,
    paused: false,
    targets: [{ path: "photos", bytes: 1024, objects: 1 }],
    info: [],
    at: 1_000,
  });
  const machine = (devices: Device[]): Machine => ({
    paths: paths({ dir: "/tmp/example" }),
    settings: {
      powerGuard: true,
      bwLimit: "63M",
      rclone: "rclone",
      git: "git",
      brctl: "brctl",
      include: [],
      exclude: [],
    },
    targets: [],
    destinations: [],
    devices,
    env: {},
    warnings: [],
    errors: [],
  });

  const statusDeps = (overrides: Partial<StatusDeps> = {}): StatusDeps => ({
    paths: () => paths({ dir: "/tmp/example" }),
    loadMachine: () => machine([device("laptop", true)]),
    collect: () => side("this machine (laptop)"),
    log: () => undefined,
    error: () => undefined,
    write: () => undefined,
    isTTY: false,
    installSignals: () => undefined,
    exit: () => undefined,
    sleep: async () => undefined,
    now: () => 0,
    ...overrides,
  });

  test("json snapshot and unknown device handling", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const rc = await status(
      parseCli(["status", "--json", "--device", "laptop", "--device", "ghost"]),
      statusDeps({
        loadMachine: () => machine([device("laptop", true), device("server")]),
        collect: (entry) => side(entry.name),
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
        now: () => 1234,
      }),
    );
    expect(rc).toBe(0);
    expect(errors).toEqual(["error: unknown device 'ghost'"]);
    const parsed = JSON.parse(logs[0] ?? "{}") as { at: number; devices: Array<{ name: string }> };
    expect(parsed.at).toBe(1234);
    expect(parsed.devices.map((entry) => entry.name)).toEqual(["laptop"]);

    const missing = await status(
      parseCli(["status", "--device", "ghost"]),
      statusDeps({ error: (line) => errors.push(line) }),
    );
    expect(missing).toBe(1);
  });

  test("text snapshot renders each device block", async () => {
    const logs: string[] = [];
    const rc = await status(
      parseCli(["status"]),
      statusDeps({ collect: () => side("this machine (laptop)"), log: (line) => logs.push(line), now: () => 2_000 }),
    );
    expect(rc).toBe(0);
    expect(logs[0]).toContain("this machine (laptop)");
    expect(logs[0]).toContain("1.0 KiB");
  });

  test("watch mode loops on the interval and restores the terminal", async () => {
    const writes: string[] = [];
    const logs: string[] = [];
    const exits: number[] = [];
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const sleeps: number[] = [];
    const cli = parseCli(["status", "--watch", "--interval", "2"]);
    const deps = statusDeps({
      collect: () => side("this machine (laptop)"),
      log: (line) => logs.push(line),
      write: (text) => writes.push(text),
      isTTY: true,
      installSignals: (installed) => {
        handler = installed;
      },
      exit: (code) => exits.push(code),
      sleep: async (ms) => {
        sleeps.push(ms);
        throw new Error("stop-loop");
      },
      now: () => 3_000,
    });
    await expect(status(cli, deps)).rejects.toThrow("stop-loop");
    expect(sleeps).toEqual([2000]);
    expect(writes).toEqual(["\u001b[?1049h", "\u001b[H\u001b[2J", "\u001b[?1049l"]);
    expect(logs[0]).toContain("this machine (laptop)");
    handler?.("SIGINT");
    handler?.("SIGTERM");
    handler?.("SIGHUP");
    expect(exits).toEqual([130, 143, 129]);
  });

  test("non-tty watch skips the terminal takeover", async () => {
    const writes: string[] = [];
    const cli = parseCli(["status", "--watch", "--interval", "1"]);
    await expect(
      status(
        cli,
        statusDeps({
          collect: () => side("this machine (laptop)"),
          write: (text) => writes.push(text),
          sleep: async () => {
            throw new Error("stop-loop");
          },
        }),
      ),
    ).rejects.toThrow("stop-loop");
    expect(writes).toEqual([]);
  });
});
