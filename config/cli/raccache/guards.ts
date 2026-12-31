// Pre-run checks. A laptop on battery, or off the home network, should not
// push a whole tree: the run stops at the start and again before every target,
// because a multi-hour job can outlive the conditions it started under.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

export interface GuardObservation {
  /** true on mains, false on battery, undefined when the machine has no battery. */
  acPower?: boolean;
  gateway?: string;
}

export interface GuardSettings {
  powerGuard: boolean;
  homeGateway?: string;
}

export function parsePmsetAc(text: string): boolean | undefined {
  if (text.includes("AC Power")) return true;
  if (text.includes("Battery Power")) return false;
  return undefined;
}

export function parseDarwinGateway(text: string): string | undefined {
  return /gateway:\s*(\S+)/.exec(text)?.[1];
}

export function parseLinuxGateway(text: string): string | undefined {
  return /^default via (\S+)/m.exec(text)?.[1];
}

/** Linux sysfs: a supply is on mains when any `online` file reads 1. */
export function parseSysfsPower(texts: string[]): boolean | undefined {
  if (texts.length === 0) return undefined;
  return texts.some((text) => text.trim() === "1");
}

export type GuardRunFn = (command: string, args: string[]) => string | null;

export interface ObserveDeps {
  run: GuardRunFn;
  readPowerSupply: () => string[];
}

function defaultRun(command: string, args: string[]): string | null {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
  } catch {
    return null;
  }
}

function readSysfsPower(): string[] {
  try {
    const supplies = readdirSync("/sys/class/power_supply");
    return supplies.flatMap((name) => {
      try {
        return [readFileSync(`/sys/class/power_supply/${name}/online`, "utf8")];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

function darwinObservation(run: GuardRunFn): GuardObservation {
  const batt = run("pmset", ["-g", "batt"]);
  const route = run("route", ["-n", "get", "default"]);
  return {
    acPower: batt === null ? undefined : parsePmsetAc(batt),
    gateway: route === null ? undefined : parseDarwinGateway(route),
  };
}

function linuxObservation(run: GuardRunFn, readPowerSupply: () => string[]): GuardObservation {
  const route = run("ip", ["route", "show", "default"]);
  return {
    acPower: parseSysfsPower(readPowerSupply()),
    gateway: route === null ? undefined : parseLinuxGateway(route),
  };
}

export function observe(platform: NodeJS.Platform, deps: ObserveDeps): GuardObservation {
  if (platform === "darwin") return darwinObservation(deps.run);
  if (platform === "linux") return linuxObservation(deps.run, deps.readPowerSupply);
  return {};
}

export function realObserveDeps(): ObserveDeps {
  return { run: defaultRun, readPowerSupply: readSysfsPower };
}

export function guardVerdict(observation: GuardObservation, settings: GuardSettings): { ok: boolean; reason?: string } {
  if (settings.powerGuard && observation.acPower === false) return { ok: false, reason: "on battery power" };
  if (settings.homeGateway && observation.gateway !== settings.homeGateway) {
    return { ok: false, reason: `not on home network (gateway=${observation.gateway ?? "none"})` };
  }
  return { ok: true };
}
