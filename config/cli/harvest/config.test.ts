import "./test-env";
import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthDeps,
  authSetupMessage,
  backupPath,
  type ExecFn,
  type HarvestCache,
  isFresh,
  loadCache,
  loadConfig,
  realAuthDeps,
  resolveAuth,
  saveBackup,
  saveCache,
  saveConfig,
} from "./config";

describe("isFresh", () => {
  test("fresh within ttl, stale after", () => {
    const cache: HarvestCache = { fetchedAt: { projects: 1000 } };
    expect(isFresh(cache, "projects", 5000, 4000)).toBe(true);
    expect(isFresh(cache, "projects", 5000, 6001)).toBe(false);
    expect(isFresh(cache, "missing", 5000, 1000)).toBe(false);
  });
});

describe("backup files", () => {
  test("backupPath uses UTC timestamp, milliseconds, and directory", () => {
    expect(backupPath(new Date(Date.UTC(2026, 8, 5, 9, 7, 3, 45)), "/tmp/b")).toBe(
      "/tmp/b/harvest-2026-09-05-090703-045Z.json",
    );
  });

  test("saveBackup creates parent dirs, writes content atomically, and keeps mode private", () => {
    const root = mkdtempSync(join(tmpdir(), "harvest-backup-test-"));
    const path = join(root, "nested", "backup.json");
    saveBackup(path, "hello\n");
    expect(readFileSync(path, "utf8")).toBe("hello\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(root, "nested"))).toEqual(["backup.json"]);

    const link = join(root, "nested", "old-link");
    linkSync(path, link);
    saveBackup(path, "replaced\n");
    expect(readFileSync(path, "utf8")).toBe("replaced\n");
    expect(readFileSync(link, "utf8")).toBe("hello\n");
    expect(readdirSync(join(root, "nested")).sort()).toEqual(["backup.json", "old-link"]);
  });

  test("saveBackup cleans up the temp file when the final rename fails", () => {
    const root = mkdtempSync(join(tmpdir(), "harvest-backup-test-"));
    const path = join(root, "target");
    mkdirSync(path);
    expect(() => saveBackup(path, "nope\n")).toThrow();
    expect(readdirSync(root)).toEqual(["target"]);
  });

  test("saveBackup reports the write error when the temp file cannot be written", () => {
    const root = mkdtempSync(join(tmpdir(), "harvest-backup-test-"));
    const path = join(root, "backup.json");
    mkdirSync(`${path}.${process.pid}.tmp`);
    let caught: unknown;
    try {
      saveBackup(path, "nope\n");
    } catch (error) {
      caught = error;
    }
    expect((caught as NodeJS.ErrnoException).code).toBe("EISDIR");
    expect((caught as NodeJS.ErrnoException).syscall).toBe("open");
  });
});

describe("resolveAuth", () => {
  const authDeps = (overrides: Partial<AuthDeps> = {}): AuthDeps => ({
    opExec: () => {
      throw new Error("op should not run");
    },
    secretExec: () => {
      throw new Error("secret store should not run");
    },
    platform: "darwin",
    readText: () => null,
    ...overrides,
  });

  test("env wins", () => {
    const auth = resolveAuth({ HARVEST_TOKEN: "t", HARVEST_ACCOUNT_ID: "a" }, {}, authDeps());
    expect(auth).toEqual({ token: "t", accountId: "a" });
  });

  test("1Password succeeds with default and custom field options", () => {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const opExec: ExecFn = (bin, args) => {
      calls.push({ bin, args });
      return Buffer.from(
        JSON.stringify([
          { label: "token", value: " t1 " },
          { label: "account-id", value: " a1 " },
        ]),
      );
    };
    expect(resolveAuth({}, {}, authDeps({ opExec }))).toEqual({ token: "t1", accountId: "a1" });
    expect(calls[0]).toEqual({
      bin: "op",
      args: [
        "item",
        "get",
        "Harvest API",
        "--fields",
        "label=token",
        "--fields",
        "label=account-id",
        "--format",
        "json",
      ],
    });

    const custom: ExecFn = (_bin, args) => {
      calls.push({ bin: "op", args });
      return Buffer.from(
        JSON.stringify([
          { label: "tok", value: "t2" },
          { label: "acct", value: "a2" },
        ]),
      );
    };
    expect(
      resolveAuth(
        {},
        { op: { item: "Custom", vault: "Vault", account: "acct.sh", tokenField: "tok", accountField: "acct" } },
        authDeps({ opExec: custom }),
      ),
    ).toEqual({ token: "t2", accountId: "a2" });
    expect(calls[1]?.args).toEqual([
      "item",
      "get",
      "Custom",
      "--fields",
      "label=tok",
      "--fields",
      "label=acct",
      "--format",
      "json",
      "--vault",
      "Vault",
      "--account",
      "acct.sh",
    ]);
  });

  test("1Password missing fields and command errors fall through to the setup message", () => {
    const noFields: ExecFn = () => Buffer.from(JSON.stringify([{ label: "token", value: "t" }]));
    expect(() => resolveAuth({}, {}, authDeps({ opExec: noFields }))).toThrow(
      /fields missing \(need labels "token" and "account-id"\)/,
    );
    const stderr: ExecFn = () => {
      throw Object.assign(new Error("op failed"), { stderr: Buffer.from("first line\nsecond line") });
    };
    expect(() => resolveAuth({}, {}, authDeps({ opExec: stderr }))).toThrow(/1Password lookup failed: first line/);
    const plain: ExecFn = () => {
      throw new Error("op failed");
    };
    expect(() => resolveAuth({}, {}, authDeps({ opExec: plain }))).toThrow(
      /1Password lookup failed: op command failed/,
    );
  });

  test("secret files override the sops paths and trim values", () => {
    const readText = (path: string): string | null => ({ "/tmp/t": " tok \n", "/tmp/a": "acc\n" })[path] ?? null;
    const opExec: ExecFn = () => {
      throw new Error("no op");
    };
    expect(
      resolveAuth(
        { HARVEST_TOKEN_FILE: "/tmp/t", HARVEST_ACCOUNT_FILE: "/tmp/a" },
        {},
        authDeps({ opExec, readText, platform: "win32" }),
      ),
    ).toEqual({ token: "tok", accountId: "acc" });
    const sops: ExecFn = () => {
      throw new Error("no op");
    };
    expect(
      resolveAuth(
        {},
        {},
        authDeps({
          opExec: sops,
          platform: "win32",
          readText: (path) =>
            ({ "/run/secrets/harvest-token": "t2", "/run/secrets/harvest-account-id": "a2" })[path] ?? null,
        }),
      ),
    ).toEqual({ token: "t2", accountId: "a2" });
  });

  test("platform secret store is the last fallback", () => {
    const opExec: ExecFn = () => {
      throw new Error("no op");
    };
    const darwinCalls: string[][] = [];
    const darwinExec: ExecFn = (bin, args) => {
      darwinCalls.push([bin, ...args]);
      return Buffer.from(args.includes("token") ? " key-token \n" : "key-account\n");
    };
    expect(resolveAuth({}, {}, authDeps({ opExec, secretExec: darwinExec }))).toEqual({
      token: "key-token",
      accountId: "key-account",
    });
    expect(darwinCalls[0]).toEqual(["security", "find-generic-password", "-s", "harvest", "-a", "token", "-w"]);

    const linuxCalls: string[] = [];
    const linuxExec: ExecFn = (bin, args) => {
      linuxCalls.push(`${bin}:${args.join(" ")}`);
      return Buffer.from(args.includes("token") ? "lt" : "la");
    };
    expect(resolveAuth({}, {}, authDeps({ opExec, platform: "linux", secretExec: linuxExec }))).toEqual({
      token: "lt",
      accountId: "la",
    });
    expect(linuxCalls[0]).toBe("secret-tool:lookup service harvest account token");

    let called = 0;
    expect(() =>
      resolveAuth(
        {},
        {},
        authDeps({
          opExec,
          platform: "win32",
          secretExec: () => {
            called++;
            return Buffer.from("never");
          },
        }),
      ),
    ).toThrow(/Windows: no system-store fallback/);
    expect(called).toBe(0);

    const partialExec: ExecFn = (_bin, args) => Buffer.from(args.includes("token") ? "t" : "");
    expect(() => resolveAuth({}, {}, authDeps({ opExec, secretExec: partialExec }))).toThrow(/macOS keychain/);
  });

  test("setup message lists all sources", () => {
    const msg = authSetupMessage();
    expect(msg).toContain("no Harvest credentials");
    expect(msg).toContain("1Password");
    expect(msg).toContain("/run/secrets/harvest-token");
    expect(msg).toContain("HARVEST_TOKEN");
    expect(msg).toContain("id.getharvest.com/developers");
  });

  test("setup message includes op diagnostics and platform-specific steps", () => {
    expect(authSetupMessage("account is not signed in")).toContain(
      "(1Password lookup failed: account is not signed in)",
    );
    expect(authSetupMessage(null, "linux")).toContain("Linux libsecret");
    expect(authSetupMessage(null, "win32")).toContain("Windows: no system-store fallback");
    expect(authSetupMessage(null, "darwin")).toContain("macOS keychain");
  });
});

const scratch: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "harvest-config-test-"));
  scratch.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("config and cache files", () => {
  test("loadConfig returns empty aliases when missing and round-trips saved config", () => {
    const dir = tempDir();
    expect(loadConfig(dir)).toEqual({ aliases: {} });
    const cfg = {
      aliases: { acme: { projectId: 1, projectName: "Acme", taskId: 2, taskName: "Dev" } },
      hourlyRate: 100,
    };
    saveConfig(cfg, dir);
    expect(loadConfig(dir)).toEqual(cfg);
  });

  test("loadCache returns empty when missing and round-trips saved cache", () => {
    const dir = tempDir();
    expect(loadCache(dir)).toEqual({});
    const cache: HarvestCache = { currencyCode: "CZK", projects: [{ id: 1, name: "Acme", code: null, client: null }] };
    saveCache(cache, dir);
    expect(loadCache(dir)).toEqual(cache);
  });

  test("real auth deps wire the platform and missing files read null", () => {
    const deps = realAuthDeps();
    expect(deps.platform).toBe(process.platform);
    expect(typeof deps.opExec).toBe("function");
    expect(typeof deps.secretExec).toBe("function");
    expect(deps.readText(join(tmpdir(), "missing-harvest-config-file"))).toBeNull();
  });

  test("a malformed json file reports the path and parse error", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "config.json"), "not json");
    expect(() => loadConfig(dir)).toThrow(`could not parse ${join(dir, "config.json")}`);
  });
});
