// Config (~/.config/harvest) and cache (~/.cache/harvest) files, and auth
// resolution (env vars, then macOS keychain). Paths injectable for tests.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HarvestAuth } from "./api";

export interface Alias {
  projectId: number;
  projectName: string;
  taskId: number | null;
  taskName: string | null;
}

export interface OpConfig {
  /** 1Password account shorthand or account id (op --account). */
  account?: string;
  /** Vault name (op --vault); omitted searches all vaults of the signed-in account. */
  vault?: string;
  /** Item name, e.g. "Harvest API". */
  item?: string;
  tokenField?: string;
  accountField?: string;
}

export interface HarvestConfig {
  aliases: Record<string, Alias>;
  userAgent?: string;
  op?: OpConfig;
  /** Fallback hourly rate for money views when entries carry no rate (Member roles see none). */
  hourlyRate?: number;
  /** Warn when a created/updated entry's note has no http(s) link (account policy). */
  requireNoteLinks?: boolean;
}

export interface CachedProject {
  id: number;
  name: string;
  code: string | null;
  client: string | null;
}

export interface HarvestCache {
  me?: { id: number; first_name: string; last_name: string; email: string };
  timestampTimers?: boolean;
  currencyCode?: string | null;
  projects?: CachedProject[];
  tasksByProject?: Record<string, { id: number; name: string }[]>;
  fetchedAt?: Record<string, number>;
}

export const DEFAULT_USER_AGENT = "harvest-cli/1.0 (personal script)";

const DEFAULT_OP_ITEM = "Harvest API";
const SOPS_TOKEN_PATH = "/run/secrets/harvest-token";
const SOPS_ACCOUNT_PATH = "/run/secrets/harvest-account-id";

export const CONFIG_DIR = join(homedir(), ".config", "harvest");
export const CACHE_DIR = join(homedir(), ".cache", "harvest");
export const BACKUP_DIR = join(homedir(), ".local", "share", "harvest", "backups");

/** Timestamped default backup path in UTC. */
export function backupPath(now: Date, dir: string): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}-${String(now.getUTCMilliseconds()).padStart(3, "0")}Z`;
  return join(dir, `harvest-${stamp}.json`);
}

/** Write a backup file atomically, creating its directory and keeping it private. */
export function saveBackup(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // best-effort cleanup; report the original error
    }
    throw error;
  }
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (e) {
    throw new Error(`could not parse ${path}: ${(e as Error).message}`);
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function loadConfig(dir: string): HarvestConfig {
  const cfg = readJson<HarvestConfig>(join(dir, "config.json"));
  return { aliases: {}, ...cfg };
}

export function saveConfig(cfg: HarvestConfig, dir: string): void {
  writeJson(join(dir, "config.json"), cfg);
}

export function loadCache(dir: string): HarvestCache {
  return readJson<HarvestCache>(join(dir, "cache.json")) ?? {};
}

export function saveCache(cache: HarvestCache, dir: string): void {
  writeJson(join(dir, "cache.json"), cache);
}

/** A cache section is fresh if fetched within ttlMs. */
export function isFresh(cache: HarvestCache, key: string, ttlMs: number, nowMs: number): boolean {
  const at = cache.fetchedAt?.[key];
  return at !== undefined && nowMs - at < ttlMs;
}

export type ExecFn = (command: string, args: string[]) => { toString(): string };

function defaultReadText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readTrimmed(path: string, readText: (path: string) => string | null): string | null {
  const value = readText(path)?.trim() ?? "";
  return value === "" ? null : value;
}

/** 1Password CLI. Reads are audited by the 1Password app (the point of using it). */
function opFields(op: OpConfig, exec: ExecFn): { token: string; accountId: string } | { error: string } | null {
  const args = [
    "item",
    "get",
    op.item ?? DEFAULT_OP_ITEM,
    "--fields",
    `label=${op.tokenField ?? "token"}`,
    "--fields",
    `label=${op.accountField ?? "account-id"}`,
    "--format",
    "json",
  ];
  if (op.vault) args.push("--vault", op.vault);
  if (op.account) args.push("--account", op.account);
  try {
    const out = exec("op", args);
    const fields = JSON.parse(out.toString()) as Array<{ label: string; value: string }>;
    const token = fields.find((f) => f.label === (op.tokenField ?? "token"))?.value.trim();
    const accountId = fields.find((f) => f.label === (op.accountField ?? "account-id"))?.value.trim();
    if (token && accountId) return { token, accountId };
    return {
      error: `item found but fields missing (need labels "${op.tokenField ?? "token"}" and "${op.accountField ?? "account-id"}")`,
    };
  } catch (e) {
    const stderr = ((e as { stderr?: Buffer }).stderr ?? "").toString().trim();
    return { error: stderr.split("\n")[0] || "op command failed" };
  }
}

function secretValue(account: string, platform: NodeJS.Platform, exec: ExecFn): string | null {
  const attempts: Array<{ bin: string; args: string[] }> = [];
  if (platform === "darwin") {
    attempts.push({ bin: "security", args: ["find-generic-password", "-s", "harvest", "-a", account, "-w"] });
  }
  if (platform === "linux") {
    attempts.push({ bin: "secret-tool", args: ["lookup", "service", "harvest", "account", account] });
  }
  for (const { bin, args } of attempts) {
    try {
      const out = exec(bin, args);
      const value = out.toString().trim();
      if (value !== "") return value;
    } catch {
      // tool missing or entry absent; try next
    }
  }
  return null;
}

export interface AuthDeps {
  opExec: ExecFn;
  secretExec: ExecFn;
  platform: NodeJS.Platform;
  readText: (path: string) => string | null;
}

export function realAuthDeps(): AuthDeps {
  return {
    opExec: (command, args) => execFileSync(command, args, { stdio: ["ignore", "pipe", "pipe"] }),
    secretExec: (command, args) => execFileSync(command, args, { stdio: ["ignore", "pipe", "ignore"] }),
    platform: process.platform,
    readText: defaultReadText,
  };
}

/**
 * Auth order — first source yielding both token and account id wins:
 * 1. HARVEST_TOKEN + HARVEST_ACCOUNT_ID env vars
 * 2. 1Password via `op item get` (config.op; default item "Harvest API")
 * 3. Secret files: HARVEST_TOKEN_FILE / HARVEST_ACCOUNT_ID_FILE, else
 *    /run/secrets/harvest-token + /run/secrets/harvest-account-id (sops-nix)
 * 4. Platform secret store: macOS keychain / Linux secret-tool (libsecret);
 *    Windows relies on the other sources
 */
export function resolveAuth(
  env: NodeJS.ProcessEnv = process.env,
  cfg: Partial<HarvestConfig> = {},
  deps: AuthDeps,
): HarvestAuth {
  if (env.HARVEST_TOKEN && env.HARVEST_ACCOUNT_ID) {
    return { token: env.HARVEST_TOKEN, accountId: env.HARVEST_ACCOUNT_ID };
  }
  const fromOp = opFields(cfg.op ?? {}, deps.opExec);
  if (fromOp && "token" in fromOp) return fromOp;
  const opError = fromOp && "error" in fromOp ? fromOp.error : null;
  const readFile = (envPath: string | undefined, fallback: string): string | null =>
    readTrimmed(envPath ? envPath : fallback, deps.readText);
  const fileToken = readFile(env.HARVEST_TOKEN_FILE, SOPS_TOKEN_PATH);
  const fileAccount = readFile(env.HARVEST_ACCOUNT_FILE, SOPS_ACCOUNT_PATH);
  if (fileToken && fileAccount) return { token: fileToken, accountId: fileAccount };
  const token = secretValue("token", deps.platform, deps.secretExec);
  const accountId = secretValue("account-id", deps.platform, deps.secretExec);
  if (token && accountId) return { token, accountId };
  throw new Error(authSetupMessage(opError, deps.platform));
}

/** Pure: the setup instructions thrown when no auth source yields credentials. */
export function authSetupMessage(opError: string | null = null, platform: NodeJS.Platform = process.platform): string {
  const darwinSetup =
    "  macOS keychain:\n" +
    "  security add-generic-password -s harvest -a token -w <personal-access-token>\n" +
    "  security add-generic-password -s harvest -a account-id -w <account-id>\n";
  const linuxSetup =
    "  Linux libsecret:\n" +
    "  echo -n <personal-access-token> | secret-tool store --label=harvest-token service harvest account token\n" +
    "  echo -n <account-id> | secret-tool store --label=harvest-account-id service harvest account account-id\n";
  const win32Setup = "  Windows: no system-store fallback — use 1Password or env vars (above).\n";
  const platformSetup = platform === "linux" ? linuxSetup : platform === "win32" ? win32Setup : darwinSetup;
  const opNote = opError === null ? "" : `\n(1Password lookup failed: ${opError})`;
  return (
    "no Harvest credentials found.\n" +
    "Set them up once (any one of these):\n" +
    `  1Password: create an item with fields token + account-id (default item: ${DEFAULT_OP_ITEM})\n` +
    opNote +
    "  sops: add harvest-token and harvest-account-id to secrets and deploy via nix\n" +
    "    files: /run/secrets/harvest-token, /run/secrets/harvest-account-id\n" +
    platformSetup +
    "  env: export HARVEST_TOKEN and HARVEST_ACCOUNT_ID\n" +
    "Create a token at https://id.getharvest.com/developers (Developers section)."
  );
}
