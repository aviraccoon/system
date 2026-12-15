import { describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authSetupMessage, backupPath, type HarvestCache, isFresh, resolveAuth, saveBackup } from "./config";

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
  test("env wins", () => {
    const auth = resolveAuth({ HARVEST_TOKEN: "t", HARVEST_ACCOUNT_ID: "a" });
    expect(auth).toEqual({ token: "t", accountId: "a" });
  });

  test("setup message lists all sources", () => {
    // Pure builder — resolveAuth itself probes platform binaries, which
    // tests must not do (would trigger real keychain/1Password access).
    const msg = authSetupMessage();
    expect(msg).toContain("no Harvest credentials");
    expect(msg).toContain("1Password");
    expect(msg).toContain("/run/secrets/harvest-token");
    expect(msg).toContain("HARVEST_TOKEN");
    expect(msg).toContain("id.getharvest.com/developers");
  });

  test("setup message includes op diagnostics when provided", () => {
    const msg = authSetupMessage("account is not signed in");
    expect(msg).toContain("(1Password lookup failed: account is not signed in)");
  });
});
