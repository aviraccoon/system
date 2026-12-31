/**
 * Throwaway-repository fixtures for the review-gate hook tests: the hook
 * layout Nix deploys, one HOME and state directory per fixture, and git
 * helpers that run against it.
 *
 * The scripts are the ones Nix deploys (the wrapper only prepends PATH), so
 * tests exercise the same shell that a commit runs.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const HOOKS_DIR = import.meta.dir;

/**
 * Git commands that trigger hooks run the deployed hook shell. Under a busy
 * machine a test can outlast Bun's default timeout before any assertion fails.
 */
export const HOOK_TEST_TIMEOUT_MS = 20_000;

function nixSource(): string {
  return readFileSync(join(HOOKS_DIR, "default.nix"), "utf-8");
}

export function nixList(name: string): string[] {
  const block = nixSource().match(new RegExp(`${name} = \\[([\\s\\S]*?)\\];`));
  if (!block) throw new Error(`default.nix has no ${name} list`);
  return [...block[1].matchAll(/"([a-z0-9-]+)"/g)].map((match) => match[1]);
}

export interface Fixture {
  root: string;
  repo: string;
  home: string;
  state: string;
  env: NodeJS.ProcessEnv;
}

const fixtures: Fixture[] = [];

export function cleanupFixtures(): void {
  for (const fx of fixtures.splice(0)) rmSync(fx.root, { recursive: true, force: true });
}

export function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv) {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf-8" });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

export function git(fx: Fixture, args: string[], env: NodeJS.ProcessEnv = fx.env) {
  return runGit(fx.repo, args, env);
}

export function setup(objectFormat?: "sha256"): Fixture {
  const root = mkdtempSync(join(tmpdir(), "review-gate-hooks-"));
  const repo = join(root, "repo");
  const home = join(root, "home");
  const state = join(home, ".pi", "agent", "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(state, { recursive: true });
  const config = join(root, "gitconfig");
  writeFileSync(config, "");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    PI_SESSION_ID: "test-session",
    GIT_AUTHOR_NAME: "Probe",
    GIT_AUTHOR_EMAIL: "probe@example.com",
    GIT_COMMITTER_NAME: "Probe",
    GIT_COMMITTER_EMAIL: "probe@example.com",
  };
  // The session marker comes from this fixture. Without this delete, a terminal
  // test that removes only the session marker would still be gated by the inherited one.
  delete env.PI_CODING_AGENT;
  const fx: Fixture = { root, repo: realpathSync(repo), home, state, env };
  fixtures.push(fx);
  // The deployed layout: one directory holding the lib next to symlinks that
  // carry the hook names. `$0` is that name, so pass-through resolves it.
  const hooksDir = join(root, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  symlinkSync(join(HOOKS_DIR, "_lib.sh"), join(hooksDir, "_lib.sh"));
  for (const name of nixList("gateHooks")) symlinkSync(join(HOOKS_DIR, name), join(hooksDir, name));
  for (const name of nixList("passThroughHooks")) symlinkSync(join(HOOKS_DIR, "pass-through"), join(hooksDir, name));
  git(fx, ["init", "-q", "-b", "main", ...(objectFormat ? [`--object-format=${objectFormat}`] : []), "."]);
  git(fx, ["config", "user.name", "Probe"]);
  git(fx, ["config", "user.email", "probe@example.com"]);
  git(fx, ["config", "commit.gpgsign", "false"]);
  git(fx, ["config", "core.hooksPath", hooksDir]);
  return fx;
}

/** The physical path, which is what the hooks derive with `pwd -P`. */
export function repoOf(fx: Fixture): string {
  return realpathSync(fx.repo);
}

export function stage(fx: Fixture, name: string, content: string): void {
  writeFileSync(join(fx.repo, name), content);
  git(fx, ["add", name]);
}

export function tree(fx: Fixture): string {
  return git(fx, ["write-tree"]).stdout.trim();
}

export function head(fx: Fixture): string {
  const result = git(fx, ["rev-parse", "HEAD"]);
  return result.status === 0 ? result.stdout.trim() : "";
}

interface LedgerOverride {
  blocking?: boolean;
  reasons?: string[];
  override?: { reason: string; at: string };
}

export function record(fx: Fixture, entryTree: string, message: string, options: LedgerOverride = {}): void {
  const entry = {
    repo: repoOf(fx),
    tree: entryTree,
    message,
    reviewedAt: new Date().toISOString(),
    verdict: {
      blocking: options.blocking ?? false,
      reasons: options.reasons ?? [],
      probabilities: {},
    },
    ...(options.override ? { override: options.override } : {}),
  };
  writeFileSync(
    join(fx.state, "review-ledger.json"),
    JSON.stringify({ version: 1, entries: { [`${entry.repo}\u0000${entry.tree}`]: entry } }, null, 2),
  );
}

export function trustRepoHook(fx: Fixture, name: string): void {
  const path = join(fx.repo, ".git", "hooks", name);
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  writeFileSync(
    join(fx.state, "review-hooks-trust.json"),
    JSON.stringify({
      version: 1,
      hooks: [{ repo: repoOf(fx), hook: name, sha256, at: new Date().toISOString() }],
    }),
  );
}

export function writeHook(hooksDir: string, name: string, body: string): string {
  mkdirSync(hooksDir, { recursive: true });
  const path = join(hooksDir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

export function installRepoHook(fx: Fixture, name: string, body: string): string {
  return writeHook(join(fx.repo, ".git", "hooks"), name, body);
}

/** What each package in the deployed hookPath provides. */
const PACKAGE_BINARIES: Record<string, string[]> = {
  git: ["git"],
  jq: ["jq"],
  coreutils: ["basename", "cat", "cut", "date", "dirname", "mkdir", "mktemp", "mv", "rm", "sha256sum", "wc"],
  gnugrep: ["grep"],
  gnused: ["sed"],
};

/**
 * A PATH holding only the packages default.nix puts in front of the hooks, so
 * a command the wrapper would not find fails here first.
 */
export function deployedPath(root: string): string {
  const block = nixSource().match(/hookPath = lib\.makeBinPath \[([\s\S]*?)\];/);
  if (!block) throw new Error("default.nix has no hookPath block");
  const packages = [...block[1].matchAll(/pkgs\.(\w+)/g)].map((match) => match[1]);
  const bin = join(root, "deployed-bin");
  mkdirSync(bin, { recursive: true });
  for (const name of packages) {
    const binaries = PACKAGE_BINARIES[name];
    if (!binaries) throw new Error(`add ${name} to PACKAGE_BINARIES`);
    for (const binary of binaries) {
      const found = spawnSync("sh", ["-c", `command -v ${binary}`], { encoding: "utf-8" }).stdout.trim();
      if (!found) throw new Error(`${binary} is not on the developer PATH`);
      symlinkSync(found, join(bin, binary));
    }
  }
  return bin;
}

export function decisionLines(fx: Fixture): string[] {
  const path = join(fx.state, "review-gate.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter((line) => line !== "");
}
