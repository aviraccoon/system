#!/usr/bin/env bun

// raccache — offsite backup for this machine: the scheduled run, the filter
// files it mirrors with, and a status/control view over every device in
// devices.toml.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import {
  type CliSpec,
  type CommandSpec,
  type FlagSpec,
  type ParsedCli,
  runCli,
  parseCli as sharedParseCli,
  stringList,
  stringValue,
  UsageError,
} from "../../shared/cli";
import { collectDevice, RUNNER_PATTERN, realCollectDeps } from "./collect";
import { type Device, loadMachine, type Machine, type Paths, paths, type Settings, type Target } from "./config";
import type { FilterStats } from "./filters";
import { computeRates, renderSide, type SideState } from "./format";
import { realObserveDeps } from "./guards";
import { type GeneratedFilter, generateFilter, runBackup } from "./run";

const FLAGS: FlagSpec[] = [
  {
    key: "dry-run",
    type: "boolean",
    synopsis: "--dry-run",
    usage: "--dry-run",
    help: "run: pass --dry-run to rclone, upload nothing",
  },
  {
    key: "only",
    type: "string",
    synopsis: "--only <t>",
    usage: "--only <target>",
    help: "run: restrict to one target",
  },
  {
    key: "destination",
    type: "string",
    synopsis: "--destination <d>",
    usage: "--destination <name>",
    help: "run: restrict to one destination",
  },
  {
    key: "path",
    type: "string",
    multiple: true,
    synopsis: "--path <p>",
    usage: "--path <pattern>",
    help: "run, filters: only these paths (relative to the target's root); repeatable; a trailing slash means the whole subtree",
  },
  {
    key: "device",
    type: "string",
    multiple: true,
    synopsis: "--device <d>",
    usage: "--device <name>",
    help: "status, pause, resume, stop: restrict to one device (repeatable)",
  },
  {
    key: "watch",
    type: "boolean",
    short: "w",
    synopsis: "--watch",
    usage: "-w, --watch",
    help: "status: refresh continuously and show rates",
  },
  {
    key: "interval",
    type: "string",
    synopsis: "--interval <s>",
    usage: "--interval <s>",
    help: "status: refresh interval in seconds (default 30)",
  },
  { key: "json", type: "boolean", synopsis: "--json", usage: "--json", help: "status: one snapshot as JSON" },
  { key: "help", type: "boolean", short: "h", global: true, usage: "-h, --help", help: "this help" },
];

const COMMANDS: CommandSpec<void, number, Cli>[] = [
  {
    name: "run",
    args: "run",
    summary: "mirror every target to every destination; the scheduled job",
    flags: ["dry-run", "only", "destination", "path"],
    handler: {
      min: 0,
      max: 0,
      run: async (_ctx, _args, cli) =>
        runBackup(
          { dryRun: cli.dryRun, only: cli.only, destination: cli.destination, path: cli.path },
          { observeDeps: realObserveDeps(), fetch },
        ),
    },
  },
  {
    name: "status",
    args: "status",
    summary: "progress, timers and the last log line, per device",
    flags: ["watch", "interval", "json", "device"],
    handler: { min: 0, max: 0, run: async (_ctx, _args, cli) => status(cli, realStatusDeps()) },
  },
  {
    name: "pause",
    args: "pause",
    summary: "create the pause file so future runs skip",
    flags: ["device"],
    handler: { min: 0, max: 0, run: (_ctx, _args, cli) => controlAll("pause", cli) },
  },
  {
    name: "resume",
    args: "resume",
    summary: "remove the pause file",
    flags: ["device"],
    handler: { min: 0, max: 0, run: (_ctx, _args, cli) => controlAll("resume", cli) },
  },
  {
    name: "stop",
    args: "stop",
    summary: "stop in-flight jobs",
    flags: ["device"],
    handler: { min: 0, max: 0, run: (_ctx, _args, cli) => controlAll("stop", cli) },
  },
  {
    name: "filters",
    args: "filters [<target>]",
    summary: "print the generated rclone filters for a target",
    flags: ["path"],
    handler: { min: 0, max: 1, run: async (_ctx, _args, cli) => printFilters(cli, realFilterDeps()) },
  },
];

const SPEC: CliSpec<void, number, Cli> = {
  name: "raccache",
  summary: "offsite backup",
  intro: `mirrors the targets in ~/.config/raccache/targets.toml to every destination in
destinations.toml, and shows what this machine and the other devices in
devices.toml are doing right now.

config (~/.config/raccache/): config, targets.toml, destinations.toml,
devices.toml, ignore, env, pause, ntfy-url. \`raccache filters\` shows the rules
a run would use.`,
  flags: FLAGS,
  commands: COMMANDS,
  default: "status",
};

/** Typed view the handlers consume; `--interval` is validated here. */
export interface Cli {
  command: string;
  target?: string;
  watch: boolean;
  interval: number;
  devices: string[];
  json: boolean;
  dryRun: boolean;
  only?: string;
  destination?: string;
  path: string[];
}

/** Build the typed view; throws `UsageError` on a bad value. */
function toCli(parsed: ParsedCli): Cli {
  const interval = Number(parsed.values.interval ?? "30");
  if (!Number.isFinite(interval) || interval <= 0) {
    throw new UsageError("--interval must be a positive number of seconds");
  }
  return {
    command: parsed.commandPath.at(-1) ?? "status",
    target: parsed.args[0],
    watch: parsed.values.watch === true,
    interval,
    devices: stringList(parsed.values.device),
    json: parsed.values.json === true,
    dryRun: parsed.values["dry-run"] === true,
    only: stringValue(parsed.values.only),
    destination: stringValue(parsed.values.destination),
    path: stringList(parsed.values.path),
  };
}

/** Strict parse; throws on an unknown command or a flag the command does not take. */
export function parseCli(argv: string[]): Cli {
  const parsed = sharedParseCli(SPEC, argv);
  if (parsed.unknown !== undefined) throw new UsageError(`unknown command "${parsed.unknown}"`);
  return toCli(parsed);
}

/** Device rows to act on: everything, or the ones named with --device. */
export function selectDevices(devices: Device[], names: string[]): { devices: Device[]; unknown: string[] } {
  if (names.length === 0) return { devices, unknown: [] };
  const wanted = new Set(names);
  const selected = devices.filter((device) => wanted.has(device.name));
  const unknown = names.filter((name) => !devices.some((device) => device.name === name));
  return { devices: selected, unknown };
}

function unitArgs(device: Device): string[] {
  return device.units.map((entry) => entry.unit);
}

export type SshFn = (host: string, command: string) => SshResult;

export interface SshResult {
  ok: boolean;
  out: string;
  reason?: "ssh" | "command";
}

export interface ControlDeps {
  paths: () => Paths;
  ssh: SshFn;
  exec: (command: string, args: string[]) => void;
}

function ssh(host: string, command: string): SshResult {
  try {
    const out = execFileSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, command], {
      encoding: "utf8",
      timeout: 60_000,
    });
    return { ok: true, out: out.trim() };
  } catch (error) {
    // ssh exits 255 on its own failures; any other status came from the remote command.
    const status = (error as { status?: number | null }).status;
    return { ok: false, out: "", reason: typeof status === "number" && status !== 255 ? "command" : "ssh" };
  }
}

function note(device: Device, result: SshResult, okText: string, failVerb: string): string {
  if (result.ok) return `${device.name}: ${okText}`;
  return result.reason === "command" ? `${device.name}: ${failVerb} failed` : `${device.name}: ssh failed`;
}

function localStop(deps: ControlDeps): string {
  let matched = false;
  for (const pattern of [RUNNER_PATTERN, "rclone sync"]) {
    try {
      deps.exec("pkill", ["-f", pattern]);
      matched = true;
    } catch {
      // nothing matched
    }
  }
  return matched ? "local: stopped in-flight job(s)" : "local: nothing was running";
}

function controlLocal(command: string, p: Paths, deps: ControlDeps): string | undefined {
  switch (command) {
    case "pause":
      mkdirSync(p.dir, { recursive: true });
      writeFileSync(p.pause, "");
      return `local: paused (${p.pause})`;
    case "resume":
      if (!existsSync(p.pause)) return "local: was not paused";
      rmSync(p.pause);
      return "local: resumed";
    case "stop":
      return localStop(deps);
    default:
      return undefined;
  }
}

function controlSystemd(device: Device, command: string, runSsh: SshFn): string | undefined {
  const host = device.ssh ?? "";
  const units = unitArgs(device);
  if (command === "pause") {
    const result = runSsh(host, 'mkdir -p "$HOME/.config/raccache" && touch "$HOME/.config/raccache/pause"');
    return note(device, result, "paused", "pause");
  }
  if (command === "resume") {
    return note(device, runSsh(host, 'rm -f "$HOME/.config/raccache/pause"'), "resumed", "resume");
  }
  if (command === "stop") {
    const result = runSsh(host, `systemctl --user stop ${units.map((u) => `${u}.service`).join(" ")}`);
    return note(device, result, "stopped in-flight job(s)", "stop");
  }
  return undefined;
}

function controlAgent(device: Device, command: string, runSsh: SshFn): string {
  const host = device.ssh ?? "";
  const result = runSsh(host, `raccache ${command}`);
  return note(device, result, result.out || `${command} ok`, command);
}

export function control(command: string, devices: Device[], deps: ControlDeps): string[] {
  const p = deps.paths();
  const runSsh = deps.ssh;
  const notes: string[] = [];
  for (const device of devices) {
    const line = device.local
      ? controlLocal(command, p, deps)
      : device.units.length > 0
        ? controlSystemd(device, command, runSsh)
        : controlAgent(device, command, runSsh);
    if (line !== undefined) notes.push(line);
  }
  return notes;
}

export function realControlDeps(): ControlDeps {
  return {
    paths: () => paths(),
    ssh,
    exec: (command, args) => {
      execFileSync(command, args);
    },
  };
}

export interface FilterDeps {
  paths: () => Paths;
  loadMachine: (p: Paths) => Machine;
  generateFilter: (target: Target, settings: Settings, p: Paths, slice?: string[]) => GeneratedFilter;
  log: (line: string) => void;
  error: (line: string) => void;
}

function filterStatsLine(stats: FilterStats): string {
  return (
    `${stats.gitignore} from ${stats.repos} repos, ${stats.user} from ignore, ` +
    `${stats.include} includes, ${stats.exclude} excludes` +
    `${stats.slice > 0 ? `, ${stats.slice} slice` : ""}`
  );
}

function printTargetFilter(
  target: Target,
  machine: Machine,
  p: Paths,
  slice: string[],
  makeFilter: FilterDeps["generateFilter"],
  log: (line: string) => void,
  error: (line: string) => void,
): boolean {
  const { file, rules, repoErrors } = makeFilter(target, machine.settings, p, slice);
  log(`--- ${target.dest}  (${target.src}) → ${file}`);
  for (const warning of repoErrors) error(`warn: ${warning}`);
  for (const problem of rules.errors) error(`error: ${problem}`);
  log(filterStatsLine(rules.stats));
  for (const line of rules.lines) log(line);
  return rules.errors.length > 0;
}

export function printFilters(cli: Cli, deps: FilterDeps): number {
  const p = deps.paths();
  const machine = deps.loadMachine(p);
  const log = deps.log;
  const error = deps.error;
  if (machine.errors.length > 0) {
    for (const message of machine.errors) error(`error: ${message}`);
    return 1;
  }
  const selected = cli.target ? machine.targets.filter((entry) => entry.dest === cli.target) : machine.targets;
  if (selected.length === 0) {
    error(`error: no target named '${cli.target}'`);
    return 1;
  }
  const makeFilter = deps.generateFilter;
  let rc = 0;
  for (const target of selected) {
    if (printTargetFilter(target, machine, p, cli.path, makeFilter, log, error)) rc = 1;
  }
  return rc;
}

export function realFilterDeps(): FilterDeps {
  return {
    paths: () => paths(),
    loadMachine: (p) => loadMachine(p),
    generateFilter: (target, settings, p, slice) => generateFilter(target, settings, p, slice),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  };
}

export interface StatusDeps {
  paths: () => Paths;
  loadMachine: (p: Paths) => Machine;
  collect: (device: Device) => SideState;
  log: (line: string) => void;
  error: (line: string) => void;
  write: (text: string) => void;
  isTTY: boolean;
  installSignals: (handler: (signal: NodeJS.Signals) => void) => void;
  exit: (code: number) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

function snapshot(
  devices: Device[],
  collect: (device: Device) => SideState,
): Array<{ name: string; local: boolean; state: SideState }> {
  return devices.map((device) => ({ name: device.name, local: device.local, state: collect(device) }));
}

function installExitSignals(write: (text: string) => void, deps: StatusDeps): void {
  const exit = deps.exit;
  const handle = (signal: NodeJS.Signals) => {
    write("\u001b[?1049l");
    exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 1));
  };
  deps.installSignals(handle);
}

function selectedStatusDevices(
  devices: Device[],
  names: string[],
  error: (line: string) => void,
): Device[] | undefined {
  const selected = selectDevices(devices, names);
  for (const name of selected.unknown) error(`error: unknown device '${name}'`);
  return selected.devices.length > 0 ? selected.devices : undefined;
}

function takeOverTerminal(cli: Cli, deps: StatusDeps, write: (text: string) => void): boolean {
  const tty = cli.watch && !cli.json && deps.isTTY;
  if (!tty) return false;
  // Live dashboard: take over the terminal (alternate screen) so frames never
  // pollute scrollback, and restore it on exit.
  write("\u001b[?1049h");
  installExitSignals(write, deps);
  return true;
}

function renderFrame(current: ReturnType<typeof snapshot>, previous: Map<string, SideState>, now: number): string {
  const date = new Date(now);
  return current
    .map((entry) => renderSide(entry.state, computeRates(previous.get(entry.name), entry.state), date))
    .join("\n\n");
}

export async function status(cli: Cli, deps: StatusDeps): Promise<number> {
  const p = deps.paths();
  const machine = deps.loadMachine(p);
  const error = deps.error;
  const devices = selectedStatusDevices(machine.devices, cli.devices, error);
  if (!devices) return 1;

  const write = deps.write;
  const log = deps.log;
  const tty = takeOverTerminal(cli, deps, write);
  const collect = deps.collect;
  const sleep = deps.sleep;
  const now = deps.now;
  if (cli.json) {
    log(JSON.stringify({ at: now(), devices: snapshot(devices, collect) }, null, 2));
    return 0;
  }

  let previous = new Map<string, SideState>();
  const renderPass = () => {
    const current = snapshot(devices, collect);
    if (tty) write("\u001b[H\u001b[2J");
    log(renderFrame(current, previous, now()));
    previous = new Map(current.map((entry) => [entry.name, entry.state]));
  };
  try {
    renderPass();
    while (cli.watch) {
      await sleep(cli.interval * 1000);
      renderPass();
    }
    return 0;
  } finally {
    if (tty) write("\u001b[?1049l");
  }
}

export function realStatusDeps(): StatusDeps {
  return {
    paths: () => paths(),
    loadMachine: (p) => loadMachine(p),
    collect: (device) => collectDevice(device, realCollectDeps()),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
    write: (text) => {
      process.stdout.write(text);
    },
    isTTY: Boolean(process.stdout.isTTY),
    installSignals: (handler) => {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => handler(signal));
    },
    exit: (code) => process.exit(code),
    sleep: (ms) => Bun.sleep(ms),
    now: Date.now,
  };
}

/** Apply a control command to the selected devices; 1 when a name is unknown. */
function controlAll(command: string, cli: Cli): number {
  const { devices, unknown } = selectDevices(loadMachine(paths()).devices, cli.devices);
  for (const name of unknown) console.error(`error: unknown device '${name}'`);
  for (const line of control(command, devices, realControlDeps())) console.log(line);
  return unknown.length > 0 ? 1 : 0;
}

async function main(): Promise<number> {
  return runCli<void, number, Cli>({ spec: SPEC, argv: process.argv.slice(2), adapt: toCli });
}

if (import.meta.main) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    });
}
