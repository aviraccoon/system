import "./test-env";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectDevice,
  collectLocal,
  collectRemote,
  collectSystemd,
  type DeviceCollectDeps,
  type LocalDeps,
  type RemoteDeps,
  type RunFn,
  realCollectDeps,
  type SystemdDeps,
} from "./collect";
import { type Device, paths } from "./config";
import type { SideState } from "./format";

const at = 1_800_000_000_000;
const scratch: string[] = [];
const tempRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "raccache-collect-"));
  scratch.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const fakeRun = (
  handler: (command: string, args: string[], options?: { input?: string; timeout?: number }) => string | null,
): RunFn => handler;

const systemdDeps = (overrides: Partial<SystemdDeps> = {}): SystemdDeps => ({
  run: fakeRun(() => null),
  now: () => at,
  script: () => "",
  ...overrides,
});

const remoteDeps = (overrides: Partial<RemoteDeps> = {}): RemoteDeps => ({
  run: fakeRun(() => null),
  now: () => at,
  ...overrides,
});

const localDeps = (overrides: Partial<LocalDeps> = {}): LocalDeps => ({
  run: fakeRun(() => null),
  platform: "freebsd",
  now: () => at,
  paths: () => paths({ home: "/home/example", platform: "linux", dir: "/home/example/.config/raccache" }),
  exists: () => false,
  readText: () => undefined,
  plan: () => [],
  ...overrides,
});

const deviceDeps = (overrides: Partial<DeviceCollectDeps> = {}): DeviceCollectDeps => ({
  local: localDeps(),
  systemd: systemdDeps(),
  remote: remoteDeps(),
  ...overrides,
});

describe("collectSystemd", () => {
  const device: Device = {
    name: "server",
    local: false,
    ssh: "server.example",
    units: [
      { unit: "backup-a", log: "/tmp/a.log" },
      { unit: "backup-b", log: "/tmp/b.log" },
    ],
  };

  test("asks the remote script and renders units, timers, progress, notes and logs", () => {
    let seen: { command: string; args: string[]; options?: { input?: string; timeout?: number } } | undefined;
    const output = [
      "PAUSED 1",
      "UNIT backup-a active",
      "UNIT backup-b activating",
      "UNIT backup-c",
      "TIMER backup-a @1800000060",
      "TIMER backup-b -",
      "PROGRESS backup-a Transferred: 1.0 GiB / 2.0 GiB, 50%, ETA 1m",
      "NOTE nothing configured",
      "LOG backup-a /tmp/line.txt: Copied (new)",
      "LOG backup-b -",
      'SIZE photos/albums {"count":3,"bytes":4096}',
      "SAMPLED 1700000000",
    ].join("\n");
    const run = fakeRun((command, args, options) => {
      seen = { command, args, options };
      return output;
    });
    const state = collectSystemd(device, systemdDeps({ run, now: () => at, script: () => "echo remote" }));

    expect(seen?.command).toBe("ssh");
    expect(seen?.args).toEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      "server.example",
      "RACCACHE_UNITS='backup-a=/tmp/a.log,backup-b=/tmp/b.log' bash -s",
    ]);
    expect(seen?.options).toEqual({ input: "echo remote", timeout: 120_000 });
    expect(state).toEqual({
      label: "server (systemd)",
      paused: true,
      targets: [{ path: "photos/albums", bytes: 4096, objects: 3 }],
      info: [
        "units  backup-a=active  backup-b=activating  backup-c=unknown",
        "next   backup-a in 1m  backup-b —",
        "live   backup-a: 1.0 GiB / 2.0 GiB, 50%, ETA 1m",
        "note   nothing configured",
      ],
      lastLog: "backup-a: /tmp/line.txt: Copied (new)",
      at,
      sampled: 1700000000 * 1000,
    });
  });

  test("quotes a log path with an apostrophe in the unit spec", () => {
    let args: string[] = [];
    const run = fakeRun((_command, seenArgs) => {
      args = seenArgs;
      return "";
    });
    collectSystemd(
      { ...device, units: [{ unit: "backup-a", log: "/tmp/it's.log" }] },
      systemdDeps({ run, now: () => at }),
    );
    expect(args[5]).toContain(`RACCACHE_UNITS='backup-a=/tmp/it'\\''s.log'`);
  });

  test("an inactive unit has no live progress and an ssh failure is reported", () => {
    const inactive = collectSystemd(
      device,
      systemdDeps({
        run: fakeRun(() => "UNIT backup-a inactive\nPROGRESS backup-a Transferred: 1 B / 2 B, ETA 1s"),
      }),
    );
    expect(inactive.info).toEqual(["units  backup-a=inactive"]);
    const failed = collectSystemd(device, systemdDeps({ run: fakeRun(() => null) }));
    expect(failed).toEqual({
      label: "server (systemd)",
      paused: false,
      targets: [],
      info: [],
      error: "ssh failed",
      at,
    });
  });

  test("the real adapter supplies remote.sh as the script", () => {
    expect(realCollectDeps().systemd.script()).toContain("RACCACHE_UNITS");
  });
});

describe("collectRemote", () => {
  const device: Device = { name: "nas", local: false, ssh: "nas.example", units: [] };
  const state: SideState = {
    label: "this machine (nas)",
    paused: false,
    targets: [],
    info: ["note"],
    at: 1,
  };

  test("prefers the device's local entry and re-labels it", () => {
    let args: string[] = [];
    const run = fakeRun((_command, seenArgs) => {
      args = seenArgs;
      return JSON.stringify({
        devices: [
          { local: false, state: { ...state, label: "other" } },
          { local: true, state },
        ],
      });
    });
    const result = collectRemote(device, remoteDeps({ run, now: () => at }));
    expect(args).toEqual(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "nas.example", "raccache status --json"]);
    expect(result).toEqual({ ...state, label: "nas (remote)", at });
  });

  test("falls back to the first device when none is marked local", () => {
    const run = fakeRun(() => JSON.stringify({ devices: [{ state: { ...state, label: "first" } }] }));
    expect(collectRemote(device, remoteDeps({ run, now: () => at })).label).toBe("nas (remote)");
  });

  test("reports missing status, unreadable json and ssh failure", () => {
    expect(collectRemote(device, remoteDeps({ run: fakeRun(() => "{}") })).error).toBe("no local status reported");
    expect(collectRemote(device, remoteDeps({ run: fakeRun(() => "not json") })).error).toBe("unreadable status json");
    expect(collectRemote(device, remoteDeps({ run: fakeRun(() => null) })).error).toBe("ssh failed");
  });
});

describe("collectDevice", () => {
  test("dispatches local, systemd and remote devices", () => {
    const p = paths({ home: "/home/example", platform: "linux", dir: "/home/example/.config/raccache" });
    const local = collectDevice(
      { name: "laptop", local: true, units: [] },
      deviceDeps({
        local: localDeps({
          run: fakeRun((command) => (command === "hostname" ? "laptop" : null)),
          platform: "freebsd",
          now: () => at,
          paths: () => p,
          exists: () => false,
          plan: () => [],
        }),
      }),
    );
    expect(local.label).toBe("this machine (laptop)");
    const systemd = collectDevice(
      { name: "server", local: false, ssh: "server.example", units: [{ unit: "backup", log: "a" }] },
      deviceDeps({ systemd: systemdDeps({ run: fakeRun(() => "UNIT backup active") }) }),
    );
    expect(systemd.label).toBe("server (systemd)");
    const remote = collectDevice(
      { name: "nas", local: false, ssh: "nas.example", units: [] },
      deviceDeps({ remote: remoteDeps({ run: fakeRun(() => "not json") }) }),
    );
    expect(remote.error).toBe("unreadable status json");
  });
});

describe("collectLocal", () => {
  const p = paths({ home: "/home/example", platform: "linux", dir: "/home/example/.config/raccache" });
  const startLog = "2026-10-17T05:00:00.000Z raccache start (1 pair: stub/dev)\n";

  test("renders launchd status, run progress, live transfer and last log", () => {
    const tail = [
      "Transferred: 1 B / 2 B, 1%, 1 B/s, ETA 1s",
      "Transferred: 1.0 GiB / 2.0 GiB, 50%, 12 MiB/s, ETA 1m2s",
      "Transferred: 1.5 GiB / 2.0 GiB, 75%, 12 MiB/s",
    ].join("\n");
    const answers: Record<string, string> = {
      hostname: "laptop",
      launchctl: `{"PID" = 123; "LastExitStatus" = 0;}`,
    };
    const run = fakeRun((command, args) => {
      if (command === "pgrep") return args[1]?.includes("raccache") ? "4242" : null;
      if (command === "tail") return args[1] === "200" ? tail : "last line";
      return answers[command] ?? null;
    });
    const state = collectLocal(
      localDeps({
        run,
        platform: "darwin",
        now: () => Date.parse("2026-10-17T05:03:00.000Z"),
        paths: () => p,
        exists: () => true,
        readText: () => startLog,
        plan: () => ["stub/dev"],
      }),
    );

    expect(state.label).toBe("this machine (laptop)");
    expect(state.paused).toBe(true);
    expect(state.info).toEqual([
      "launchd  running (pid 123) · last exit 0",
      "run     1 of 1 (stub/dev) · 3m elapsed",
      "running  run=4242 rclone=-",
      "live   1.0 GiB / 2.0 GiB, 50%, 12 MiB/s, ETA 1m2s",
    ]);
    expect(state.lastLog).toBe("last line");
  });

  test("renders idle launchd, linux systemd and no runner", () => {
    const darwin = collectLocal(
      localDeps({
        run: fakeRun((command) => {
          if (command === "hostname") return "laptop";
          if (command === "launchctl") return `{"LastExitStatus" = 3;}`;
          return null;
        }),
        platform: "darwin",
        now: () => at,
        paths: () => p,
        exists: () => false,
        readText: () => undefined,
        plan: () => ["stub/dev"],
      }),
    );
    expect(darwin.info).toEqual(["launchd  idle · last exit 3"]);
    expect(darwin.paused).toBe(false);
    expect(darwin.lastLog).toBeUndefined();

    const notLoaded = collectLocal(
      localDeps({
        run: fakeRun((command) => (command === "hostname" ? null : null)),
        platform: "darwin",
        now: () => at,
        paths: () => p,
        exists: () => false,
        readText: () => undefined,
        plan: () => ["stub/dev"],
      }),
    );
    expect(notLoaded.label).toBe("this machine (unknown)");
    expect(notLoaded.info).toEqual(["launchd  not loaded (nix switch pending?)"]);

    const linux = collectLocal(
      localDeps({
        run: fakeRun((command) => (command === "systemctl" ? "active" : null)),
        platform: "linux",
        now: () => at,
        paths: () => p,
        exists: () => false,
        readText: () => undefined,
        plan: () => [],
      }),
    );
    expect(linux.info).toEqual(["systemd  active"]);

    const other = collectLocal(
      localDeps({
        run: fakeRun(() => null),
        platform: "freebsd",
        now: () => at,
        paths: () => p,
        exists: () => false,
        readText: () => undefined,
        plan: () => [],
      }),
    );
    expect(other.info).toEqual([]);
  });

  test("reads the log and config manifests by default", () => {
    const root = tempRoot();
    const configDir = join(root, "config");
    const logFile = join(root, "raccache.log");
    const base = paths({ home: root, platform: "linux", dir: configDir });
    const p = { ...base, log: logFile };
    writeFileSync(logFile, "2026-10-17T05:00:00.000Z raccache start (1 pair: stub/dev)\n");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "targets.toml"), `[[target]]\ndest = "dev"\nsrc = "${root}"\n`);
    writeFileSync(join(configDir, "destinations.toml"), `[[destination]]\nname = "stub"\nremote = "stub:laptop"\n`);
    const run = fakeRun((command, args) => {
      if (command === "hostname") return "laptop";
      if (command === "pgrep" && args[1]?.includes("raccache")) return "4242";
      return null;
    });
    const state = collectLocal({
      ...realCollectDeps().local,
      run,
      platform: "freebsd",
      now: () => Date.parse("2026-10-17T05:03:00.000Z"),
      paths: () => p,
      exists: () => false,
    });
    expect(state.info).toEqual(["run     1 of 1 (stub/dev) · 3m elapsed", "running  run=4242 rclone=-"]);

    const missingLog = collectLocal(
      localDeps({
        run,
        platform: "freebsd",
        now: () => at,
        paths: () => ({ ...p, log: join(root, "missing.log") }),
        exists: () => false,
        plan: () => ["stub/dev"],
      }),
    );
    expect(missingLog.info).toEqual(["running  run=4242 rclone=-"]);
  });

  test("shows running state without a log or start line and falls back to the last transfer line", () => {
    const run = fakeRun((command, args) => {
      if (command === "hostname") return "laptop";
      if (command === "pgrep" && args[1]?.includes("raccache")) return null;
      if (command === "pgrep") return "777";
      if (command === "tail" && args[1] === "200") return "Transferred: 1 B / 2 B, 1%";
      return null;
    });
    const missingLog = collectLocal(
      localDeps({
        run,
        platform: "freebsd",
        now: () => at,
        paths: () => p,
        exists: () => false,
        readText: () => undefined,
        plan: () => ["stub/dev"],
      }),
    );
    expect(missingLog.info).toEqual(["running  run=- rclone=777", "live   1 B / 2 B, 1%"]);

    const noStart = collectLocal(
      localDeps({
        run: fakeRun((command, args) => {
          if (command === "hostname") return "laptop";
          if (command === "pgrep" && args[1]?.includes("raccache")) return "4242";
          if (command === "pgrep") return null;
          if (command === "tail" && args[1] === "200") return "Transferred: -";
          return null;
        }),
        platform: "freebsd",
        now: () => at,
        paths: () => p,
        exists: () => false,
        readText: () => "nothing to report\n",
        plan: () => ["stub/dev"],
      }),
    );
    expect(noStart.info).toEqual(["running  run=4242 rclone=-"]);
  });
});
