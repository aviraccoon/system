/**
 * Runtime and dependency version helpers for the deps gate and update task.
 * No side effects on import; package roots and lockfiles come from the caller.
 */

import { execFile, execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Type packages shipped by npm that mirror an installed runtime. */
export const TYPE_PACKAGES = ["@types/bun", "bun-types", "@types/node"] as const;
export type TypePackage = (typeof TYPE_PACKAGES)[number];

export interface NodeRuntime {
  path: string;
  version: string;
  major: number;
  source: "pi";
}

export interface NodeRuntimeLookup {
  /** Resolved node runtime; null when pi is absent or its node cannot be read. */
  runtime: NodeRuntime | null;
  /** Resolved interpreter path when pi was found on PATH; null when pi is absent. */
  piNodePath: string | null;
}

export interface PackageTypeState {
  /** "." for the repo root, else the package directory relative to it. */
  root: string;
  declared: TypePackage[];
  locked: Partial<Record<TypePackage, string>>;
}

export interface DepIssue {
  dep: string;
  message: string;
}

export function isTypePackage(name: string): name is TypePackage {
  return (TYPE_PACKAGES as readonly string[]).includes(name);
}

/** Numeric major from a `v26.15.0` or `26.15.0` version string. */
export function majorOf(version: string): number | null {
  const match = version.trim().match(/^v?(\d+)(?:\.|$)/);
  return match ? Number(match[1]) : null;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** First executable named `name` in `pathEnv`. */
export function findOnPath(name: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Node executable that pi runs. Follows symlinks and simple `exec "<path>"`
 * wrapper scripts to the interpreter shebang; null when pi is absent or its
 * interpreter is not node.
 */
export function resolvePiNode(pathEnv: string): string | null {
  let current = findOnPath("pi", pathEnv);
  if (!current) return null;
  for (let hops = 0; hops < 4; hops++) {
    try {
      current = realpathSync(current);
    } catch {
      return null;
    }
    let text: string;
    try {
      text = readFileSync(current, "utf8");
    } catch {
      return null;
    }
    const firstLine = text.split("\n", 1)[0] ?? "";
    if (firstLine.startsWith("#!")) {
      const parts = firstLine.slice(2).trim().split(/\s+/);
      const cmd = parts[0] ?? "";
      if (basename(cmd) === "node") return cmd;
      if (basename(cmd) === "env" && parts[1]) return findOnPath(parts[1], pathEnv);
    }
    const target = text.match(/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*exec\s+"([^"]+)"/m)?.[1];
    if (!target) return null;
    current = target;
  }
  return null;
}

async function readNodeVersion(nodePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(nodePath, ["--version"], { timeout: 5000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Node runtime that executes pi extensions, resolved from pi's interpreter. */
export async function resolveNodeRuntime(pathEnv: string = process.env.PATH ?? ""): Promise<NodeRuntimeLookup> {
  const piNodePath = resolvePiNode(pathEnv);
  if (!piNodePath) return { runtime: null, piNodePath: null };
  const version = await readNodeVersion(piNodePath);
  const major = version ? majorOf(version) : null;
  if (!version || major === null) return { runtime: null, piNodePath };
  return { runtime: { path: piNodePath, version, major, source: "pi" }, piNodePath };
}

/** Package directories with a tracked package.json, root first. */
export function parsePackageRoots(output: string): string[] {
  const roots = new Set<string>();
  for (const file of output.split("\0")) {
    if (!file) continue;
    roots.add(dirname(file));
  }
  return [...roots].sort((a, b) => (a === "." ? -1 : b === "." ? 1 : a.localeCompare(b)));
}

export function discoverPackageRoots(root: string): string[] {
  const output = execFileSync("git", ["ls-files", "-z", "--", "package.json", ":(glob)**/package.json"], {
    cwd: root,
    encoding: "utf8",
  });
  return parsePackageRoots(output);
}

/** Resolved versions from a bun.lock text file. */
export function parseLockVersions(lockText: string): Record<string, string> {
  const parsed = Bun.JSONC.parse(lockText) as { packages?: Record<string, unknown> };
  const versions: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed.packages ?? {})) {
    if (!Array.isArray(value) || typeof value[0] !== "string") continue;
    const id = value[0];
    const prefix = `${name}@`;
    versions[name] = id.startsWith(prefix) ? id.slice(prefix.length) : id;
  }
  return versions;
}

/** Declared type packages and their lockfile versions for one package root. */
export function readPackageTypeState(repoRoot: string, relDir: string): PackageTypeState {
  const dir = join(repoRoot, relDir);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
  };
  const declared = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})].filter(
    isTypePackage,
  );
  const locked: Partial<Record<TypePackage, string>> = {};
  const lockPath = join(dir, "bun.lock");
  if (existsSync(lockPath)) {
    const versions = parseLockVersions(readFileSync(lockPath, "utf8"));
    for (const name of TYPE_PACKAGES) {
      const version = versions[name];
      if (version !== undefined) locked[name] = version;
    }
  }
  return { root: relDir, declared, locked };
}

/** Issues where tracked type packages do not match the running tools. */
export function checkPackageTypeDeps(
  states: PackageTypeState[],
  runtimes: { bun: string | null; node: NodeRuntime | null; piNodePath?: string | null },
): DepIssue[] {
  const issues: DepIssue[] = [];
  if (!runtimes.bun) {
    issues.push({ dep: "bun", message: "cannot determine the bun runtime version" });
  }
  if (!runtimes.node && runtimes.piNodePath) {
    issues.push({
      dep: "@types/node",
      message: `cannot read a node version from pi's interpreter ${runtimes.piNodePath}`,
    });
  }
  for (const state of states) {
    const label = state.root === "." ? "" : `${state.root}: `;
    for (const name of state.declared) {
      if (!(name in state.locked)) {
        issues.push({ dep: name, message: `${label}${name} is not in bun.lock (run bun install)` });
      }
    }
    for (const name of TYPE_PACKAGES) {
      const version = state.locked[name];
      if (version === undefined) continue;
      if (name === "@types/node") {
        if (!runtimes.node) continue;
        const major = majorOf(version);
        if (major !== runtimes.node.major) {
          issues.push({
            dep: name,
            message: `${label}@types/node ${version} targets Node ${major ?? "?"}, but pi runs Node ${runtimes.node.version} (run mise deps-update)`,
          });
        }
      } else if (runtimes.bun && version !== runtimes.bun) {
        issues.push({
          dep: name,
          message: `${label}${name} ${version} does not match bun ${runtimes.bun} (run mise deps-update)`,
        });
      }
    }
  }
  return issues;
}

/** Package specs that align declared type packages with the installed runtimes. */
export function depUpdateSpecs(
  declared: readonly string[],
  runtimes: { bun: string | null; nodeMajor: number | null },
): string[] {
  const specs: string[] = [];
  for (const name of TYPE_PACKAGES) {
    if (!declared.includes(name)) continue;
    if (name === "@types/node") {
      if (runtimes.nodeMajor !== null) specs.push(`@types/node@^${runtimes.nodeMajor}`);
    } else if (runtimes.bun) {
      specs.push(`${name}@${runtimes.bun}`);
    }
  }
  return specs;
}
