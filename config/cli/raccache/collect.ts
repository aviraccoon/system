// One collector per kind of device. A device that runs raccache is asked for its
// own status as JSON; a device that runs its own scripts is read through
// remote.sh with the unit=log pairs from the controller's devices.toml. What to
// report on a device stays machine-local there:
//   ~/.config/raccache/status-targets  remote paths to size
//   ~/.config/raccache/pause           pause marker

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Device, loadMachine, type Paths, paths } from "./config";
import {
  fmtIn,
  type ParsedCollector,
  parseCollector,
  parseRunProgress,
  parseTransferLine,
  type SideState,
} from "./format";
import { pairLabels } from "./run";

export type RunFn = (command: string, args: string[], options?: { input?: string; timeout?: number }) => string | null;

function run(command: string, args: string[], options: { input?: string; timeout?: number } = {}): string | null {
  try {
    const out = execFileSync(command, args, {
      encoding: "utf8",
      timeout: options.timeout ?? 30_000,
      input: options.input,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return out.trim();
  } catch {
    return null;
  }
}

function remoteScript(): string {
  return readFileSync(join(dirname(realpathSync(import.meta.path)), "remote.sh"), "utf8");
}

function sshArgs(host: string, command: string): string[] {
  return ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, command];
}

function shellQuote(value: string): string {
  return `'${value.split("'").join(`'\\''`)}'`;
}

/** A device whose jobs are systemd units, read through remote.sh. */
function collectorInfo(parsed: ParsedCollector, at: number): { info: string[]; lastLog?: string } {
  const info: string[] = [];
  const unitStates = Object.entries(parsed.units)
    .map(([name, state]) => `${name}=${state || "unknown"}`)
    .join("  ");
  if (unitStates) info.push(`units  ${unitStates}`);
  const timers = Object.entries(parsed.timers)
    .map(([name, epoch]) => (epoch === undefined ? `${name} —` : `${name} in ${fmtIn(epoch, at)}`))
    .join("  ");
  if (timers) info.push(`next   ${timers}`);
  const unitsActive = Object.values(parsed.units).some((state) => state === "activating" || state === "active");
  if (unitsActive) {
    for (const [name, line] of Object.entries(parsed.progress)) {
      const live = parseTransferLine(line);
      if (live) info.push(`live   ${name}: ${live}`);
    }
  }
  for (const note of parsed.notes) info.push(`note   ${note}`);
  const logs = Object.entries(parsed.logs)
    .filter(([, line]) => line && line !== "-")
    .map(([name, line]) => `${name}: ${line}`)
    .join(" | ");
  return { info, lastLog: logs || undefined };
}

export function collectSystemd(device: Device, deps: SystemdDeps): SideState {
  const at = deps.now();
  const runFn = deps.run;
  const label = `${device.name} (systemd)`;
  const unitSpec = device.units.map((entry) => `${entry.unit}=${entry.log}`).join(",");
  const out = runFn("ssh", sshArgs(device.ssh ?? "", `RACCACHE_UNITS=${shellQuote(unitSpec)} bash -s`), {
    input: deps.script(),
    timeout: 120_000,
  });
  if (out === null) return { label, paused: false, targets: [], info: [], error: "ssh failed", at };

  const parsed = parseCollector(out);
  const { info, lastLog } = collectorInfo(parsed, at);
  return {
    label,
    paused: parsed.paused,
    targets: parsed.sizes,
    info,
    lastLog,
    at,
    sampled: parsed.sampled === undefined ? undefined : parsed.sampled * 1000,
  };
}

/** A device that runs raccache itself: ask it for its own local status. */
export function collectRemote(device: Device, deps: RemoteDeps): SideState {
  const at = deps.now();
  const label = `${device.name} (remote)`;
  const out = deps.run("ssh", sshArgs(device.ssh ?? "", "raccache status --json"), { timeout: 60_000 });
  if (out === null) return { label, paused: false, targets: [], info: [], error: "ssh failed", at };
  try {
    const parsed = JSON.parse(out) as { devices?: Array<{ local?: boolean; state?: SideState }> };
    const entry = (parsed.devices ?? []).find((candidate) => candidate.local) ?? parsed.devices?.[0];
    if (!entry?.state) return { label, paused: false, targets: [], info: [], error: "no local status reported", at };
    return { ...entry.state, label, at };
  } catch {
    return { label, paused: false, targets: [], info: [], error: "unreadable status json", at };
  }
}

/** Matches the runner however it was started (`raccache.ts run` or the `~/.local/bin/raccache` symlink). */
export const RUNNER_PATTERN = "raccache(\\.ts)? run";

export interface DeviceCollectDeps {
  local: LocalDeps;
  systemd: SystemdDeps;
  remote: RemoteDeps;
}

/** Dispatch on what the device row says it is. */
export function collectDevice(device: Device, deps: DeviceCollectDeps): SideState {
  if (device.local) return collectLocal(deps.local);
  if (device.units.length > 0) return collectSystemd(device, deps.systemd);
  return collectRemote(device, deps.remote);
}

/** The pass line belongs in `status` only while a runner is alive. */
export function showRunProgress(runnerPid: string | null, plan: string[]): boolean {
  return Boolean(runnerPid) && plan.length > 0;
}

export interface SystemdDeps {
  run: RunFn;
  now: () => number;
  script: () => string;
}

export interface RemoteDeps {
  run: RunFn;
  now: () => number;
}

export interface LocalDeps {
  run: RunFn;
  platform: NodeJS.Platform;
  now: () => number;
  paths: () => Paths;
  exists: (file: string) => boolean;
  readText: (file: string) => string | undefined;
  plan: (p: Paths) => string[];
}

function launchdInfo(runFn: RunFn): string[] {
  const launchdList = runFn("launchctl", ["list", "org.nixos.raccache"]);
  if (!launchdList) return ["launchd  not loaded (nix switch pending?)"];
  const lastExit = /"LastExitStatus"\s*=\s*(\d+)/.exec(launchdList)?.[1];
  const pid = /"PID"\s*=\s*(\d+)/.exec(launchdList)?.[1];
  const state = pid ? `running (pid ${pid})` : "idle";
  return [`launchd  ${state}${lastExit === undefined ? "" : ` · last exit ${lastExit}`}`];
}

function platformInfo(platform: NodeJS.Platform, runFn: RunFn): string[] {
  if (platform === "darwin") return launchdInfo(runFn);
  if (platform !== "linux") return [];
  const active = runFn("systemctl", ["--user", "is-active", "raccache.service"]);
  return active ? [`systemd  ${active}`] : [];
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function runProgress(text: string | undefined, plan: string[], now: number): string | undefined {
  if (text === undefined) return undefined;
  const progress = parseRunProgress(text, plan, now);
  return progress ? `run     ${progress}` : undefined;
}

function liveProgress(runFn: RunFn, log: string): string | undefined {
  // Read a bounded tail: the full log can exceed execFileSync's capture limit.
  const lines = runFn("tail", ["-n", "200", log])?.split("\n") ?? [];
  const transfers = lines.filter((line) => line.startsWith("Transferred:"));
  const live = parseTransferLine(transfers.findLast((line) => line.includes("ETA")) ?? transfers.at(-1));
  return live ? `live   ${live}` : undefined;
}

function machinePlan(p: Paths): string[] {
  const machine = loadMachine(p);
  return pairLabels(machine.targets, machine.destinations);
}

function activeRunInfo(
  runFn: RunFn,
  log: string,
  plan: string[],
  at: number,
  read: (file: string) => string | undefined,
): string[] {
  const info: string[] = [];
  const runnerPid = runFn("pgrep", ["-f", RUNNER_PATTERN]);
  const rclonePid = runFn("pgrep", ["-f", "rclone sync"]);
  // Only while a runner is alive: a killed pass leaves no `raccache done` line, so
  // an elapsed pair with nothing running would read as a hung backup.
  if (showRunProgress(runnerPid, plan)) {
    const progress = runProgress(read(log), plan, at);
    if (progress) info.push(progress);
  }
  if (!runnerPid && !rclonePid) return info;
  info.push(`running  run=${runnerPid ?? "-"} rclone=${rclonePid ?? "-"}`);
  const live = liveProgress(runFn, log);
  if (live) info.push(live);
  return info;
}

export function collectLocal(deps: LocalDeps): SideState {
  const runFn = deps.run;
  const at = deps.now();
  const p = deps.paths();
  const host = runFn("hostname", ["-s"]) ?? "unknown";
  const label = `this machine (${host})`;
  const paused = deps.exists(p.pause);
  const info = [...platformInfo(deps.platform, runFn), ...activeRunInfo(runFn, p.log, deps.plan(p), at, deps.readText)];
  const lastLog = runFn("tail", ["-n1", p.log]);
  return { label, paused, targets: [], info, lastLog: lastLog ?? undefined, at };
}

function realLocalDeps(): LocalDeps {
  return {
    run,
    platform: process.platform,
    now: Date.now,
    paths: () => paths(),
    exists: existsSync,
    readText,
    plan: machinePlan,
  };
}

function realSystemdDeps(): SystemdDeps {
  return { run, now: Date.now, script: remoteScript };
}

function realRemoteDeps(): RemoteDeps {
  return { run, now: Date.now };
}

export function realCollectDeps(): DeviceCollectDeps {
  return { local: realLocalDeps(), systemd: realSystemdDeps(), remote: realRemoteDeps() };
}
