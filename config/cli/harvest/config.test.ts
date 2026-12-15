import { describe, expect, test } from "bun:test";
import { authSetupMessage, type HarvestCache, isFresh, resolveAuth } from "./config";

describe("isFresh", () => {
  test("fresh within ttl, stale after", () => {
    const cache: HarvestCache = { fetchedAt: { projects: 1000 } };
    expect(isFresh(cache, "projects", 5000, 4000)).toBe(true);
    expect(isFresh(cache, "projects", 5000, 6001)).toBe(false);
    expect(isFresh(cache, "missing", 5000, 1000)).toBe(false);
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
