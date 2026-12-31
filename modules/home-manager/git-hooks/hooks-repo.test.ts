import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupFixtures,
  decisionLines,
  deployedPath,
  git,
  HOOK_TEST_TIMEOUT_MS,
  HOOKS_DIR,
  installRepoHook,
  nixList,
  record,
  runGit,
  setup,
  stage,
  tree,
  trustRepoHook,
  writeHook,
} from "./hooks-fixture";

setDefaultTimeout(HOOK_TEST_TIMEOUT_MS);

/** Every hook name git defines except fsmonitor-watchman (protocol output). */
const STANDARD_HOOKS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "post-index-change",
  "reference-transaction",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
];

afterEach(cleanupFixtures);

describe("review gate repository hooks", () => {
  test("a repository hook runs before the tree check and its restaging is what the gate sees", () => {
    const fx = setup();
    installRepoHook(fx, "pre-commit", "git add extra.txt");
    trustRepoHook(fx, "pre-commit");
    writeFileSync(join(fx.repo, "extra.txt"), "extra\n");
    stage(fx, "a.txt", "a\n");

    // The tree after the repository hook adds its file; an entry only for the
    // pre-hook tree would pass if the gate ran first.
    git(fx, ["add", "extra.txt"]);
    record(fx, tree(fx), "feat: add a");
    git(fx, ["rm", "-q", "--cached", "extra.txt"]);

    expect(git(fx, ["commit", "-m", "feat: add a"]).status).toBe(0);
    expect(git(fx, ["show", "--name-only", "--format=", "HEAD"]).stdout).toContain("extra.txt");
  });

  test("an untrusted repository hook blocks an agent commit before it runs", () => {
    const fx = setup();
    const marker = join(fx.root, "hook-ran");
    installRepoHook(fx, "pre-commit", `touch ${marker}`);
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a");
    const commit = git(fx, ["commit", "-m", "feat: add a"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("is not trusted");
    expect(commit.out).toContain("/review-gate trust-hooks");
    expect(() => readFileSync(marker)).toThrow();
  });

  test("an untrusted repository hook blocks a human commit too", () => {
    const fx = setup();
    const marker = join(fx.root, "hook-ran");
    installRepoHook(fx, "pre-commit", `touch ${marker}`);
    stage(fx, "a.txt", "a\n");
    const env = { ...fx.env };
    delete env.PI_SESSION_ID;
    const commit = git(fx, ["commit", "-m", "feat: add a"], env);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("is not trusted");
    expect(() => readFileSync(marker)).toThrow();
  });

  test("a trusted commit-msg hook's trailer is part of the compared message", () => {
    const fx = setup();
    installRepoHook(fx, "commit-msg", 'printf "\\nReviewed-by: probe\\n" >> "$1"');
    trustRepoHook(fx, "commit-msg");
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a\n\nReviewed-by: probe");
    expect(git(fx, ["commit", "-m", "feat: add a"]).status).toBe(0);
    expect(git(fx, ["log", "-1", "--format=%B"]).stdout).toContain("Reviewed-by: probe");

    // The same round without the trailer must not cover the message the hook adds.
    const other = setup();
    installRepoHook(other, "commit-msg", 'printf "\\nReviewed-by: probe\\n" >> "$1"');
    trustRepoHook(other, "commit-msg");
    stage(other, "a.txt", "a\n");
    record(other, tree(other), "feat: add a");
    const blocked = git(other, ["commit", "-m", "feat: add a"]);
    expect(blocked.status).not.toBe(0);
    expect(blocked.out).toContain("does not match the reviewed message");
  });

  test("a repository's own post-commit hook still runs through the pass-through", () => {
    const fx = setup();
    const marker = join(fx.root, "post-commit-ran");
    installRepoHook(fx, "post-commit", `touch ${marker}`);
    trustRepoHook(fx, "post-commit");
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a");
    expect(git(fx, ["commit", "-m", "feat: add a"]).status).toBe(0);
    expect(readFileSync(marker, "utf-8")).toBe("");
  });

  test("the off switch does not trust a repository hook", () => {
    const fx = setup();
    const marker = join(fx.root, "hook-ran");
    installRepoHook(fx, "pre-commit", `touch ${marker}`);
    stage(fx, "a.txt", "a\n");
    writeFileSync(join(fx.state, "review-gate-off"), "{}\n");
    const commit = git(fx, ["commit", "-m", "feat: add a"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("is not trusted");
    expect(() => readFileSync(marker)).toThrow();
  });

  test("every standard hook name is deployed", () => {
    const deployed = new Set([...nixList("gateHooks"), ...nixList("passThroughHooks")]);
    expect(STANDARD_HOOKS.filter((name) => !deployed.has(name))).toEqual([]);
    for (const name of nixList("gateHooks")) {
      expect(existsSync(join(HOOKS_DIR, name))).toBe(true);
    }
    expect(existsSync(join(HOOKS_DIR, "pass-through"))).toBe(true);
  });

  test("a repository reference-transaction hook receives git's ref lines", () => {
    const fx = setup();
    const log = join(fx.root, "ref-tx.log");
    writeHook(join(fx.repo, ".git", "hooks"), "reference-transaction", `cat >> ${log}`);
    trustRepoHook(fx, "reference-transaction");
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a");
    expect(git(fx, ["commit", "-m", "feat: add a"]).status).toBe(0);
    expect(readFileSync(log, "utf-8")).toContain("refs/heads/main");
  });

  test("an untrusted hook that does not decide the commit is skipped, not fatal", () => {
    const fx = setup();
    const marker = join(fx.root, "checkout-ran");
    installRepoHook(fx, "post-checkout", `touch ${marker}`);
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a");
    expect(git(fx, ["commit", "-m", "feat: add a"]).status).toBe(0);

    const env = { ...fx.env };
    delete env.PI_SESSION_ID;
    const checkout = git(fx, ["switch", "-q", "-c", "side"], env);
    expect(checkout.status).toBe(0);
    expect(checkout.out).toContain("skipping");
    expect(() => readFileSync(marker)).toThrow();
  });

  test("a bare repository with a server-side hook still accepts a push", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a");
    expect(git(fx, ["commit", "-m", "feat: add a"]).status).toBe(0);

    const bare = join(fx.root, "server.git");
    expect(runGit(fx.root, ["init", "-q", "--bare", bare], fx.env).status).toBe(0);
    expect(runGit(bare, ["config", "core.hooksPath", join(fx.root, "hooks")], fx.env).status).toBe(0);
    writeHook(join(bare, "hooks"), "pre-receive", "cat >/dev/null");

    expect(git(fx, ["remote", "add", "server", bare]).status).toBe(0);
    const push = git(fx, ["push", "server", "main"]);
    expect(push.status).toBe(0);
    expect(push.out).toContain("no worktree to key trust on");
  });

  test("the hooks run with only the packages the deployed PATH provides", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a");
    const commit = git(fx, ["commit", "-m", "feat: add a"], { ...fx.env, PATH: deployedPath(fx.root) });
    expect(commit.out).not.toContain("not found");
    expect(commit.status).toBe(0);
    // The decision line is written too, so `date` and `wc` have to be in that PATH.
    expect(decisionLines(fx)[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\t/);

    // A refusal prints the delta through the same tools.
    const other = setup();
    stage(other, "a.txt", "one\n");
    record(other, tree(other), "feat: one");
    stage(other, "a.txt", "two\n");
    const blocked = git(other, ["commit", "-m", "feat: one"], { ...other.env, PATH: deployedPath(other.root) });
    expect(blocked.out).not.toContain("not found");
    expect(blocked.status).not.toBe(0);
    expect(blocked.out).toContain("unreviewed delta");
  });
});
