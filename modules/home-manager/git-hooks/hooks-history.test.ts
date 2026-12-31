import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupFixtures,
  decisionLines,
  git,
  HOOK_TEST_TIMEOUT_MS,
  record,
  runGit,
  setup,
  stage,
  tree,
} from "./hooks-fixture";

setDefaultTimeout(HOOK_TEST_TIMEOUT_MS);
afterEach(cleanupFixtures);

describe("review gate history", () => {
  test("a revert left staged by -n cannot commit an unreviewed tree", () => {
    const fx = setup();
    stage(fx, "a.txt", "one\n");
    record(fx, tree(fx), "feat: one");
    expect(git(fx, ["commit", "-m", "feat: one"]).status).toBe(0);
    stage(fx, "a.txt", "two\n");
    record(fx, tree(fx), "feat: two");
    expect(git(fx, ["commit", "-m", "feat: two"]).status).toBe(0);

    expect(git(fx, ["revert", "-n", "HEAD"]).status).toBe(0);
    const commit = git(fx, ["commit", "-m", 'Revert "feat: two"']);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("no clean review");
  });

  test("a rewind and a branch creation are not gated", () => {
    const fx = setup();
    stage(fx, "a.txt", "one\n");
    record(fx, tree(fx), "feat: one");
    expect(git(fx, ["commit", "-m", "feat: one"]).status).toBe(0);
    stage(fx, "a.txt", "two\n");
    record(fx, tree(fx), "feat: two");
    expect(git(fx, ["commit", "-m", "feat: two"]).status).toBe(0);

    // reset --hard writes ORIG_HEAD and moves HEAD backwards through the same
    // hook; neither is a new commit being made.
    expect(git(fx, ["reset", "--hard", "HEAD~1"]).status).toBe(0);
    expect(git(fx, ["checkout", "-q", "-b", "side"]).status).toBe(0);
    expect(git(fx, ["tag", "v1"]).status).toBe(0);
    // A notes commit is new history on a ref that is not a branch; without the
    // ref-name filter it would look like an unreviewed commit.
    expect(git(fx, ["notes", "add", "-m", "note", "HEAD"]).status).toBe(0);
  });

  test("a reset back to a reflog entry and an explicit fetch are not gated", () => {
    const fx = setup();
    stage(fx, "a.txt", "one\n");
    record(fx, tree(fx), "feat: one");
    expect(git(fx, ["commit", "-m", "feat: one"]).status).toBe(0);
    // The second commit is made outside the gate, so its tree has no review:
    // only the reflog can say the forward reset lands on known history.
    const human = { ...fx.env };
    delete human.PI_SESSION_ID;
    stage(fx, "a.txt", "two\n");
    expect(git(fx, ["commit", "-m", "feat: two"], human).status).toBe(0);

    expect(git(fx, ["reset", "--hard", "HEAD~1"]).status).toBe(0);
    expect(git(fx, ["reset", "--hard", "HEAD@{1}"]).status).toBe(0);

    const origin = join(fx.root, "origin");
    mkdirSync(origin, { recursive: true });
    const originEnv = { ...fx.env, HOME: join(fx.root, "origin-home") };
    expect(runGit(origin, ["init", "-q", "-b", "main", "."], originEnv).status).toBe(0);
    writeFileSync(join(origin, "remote.txt"), "remote\n");
    runGit(origin, ["add", "remote.txt"], originEnv);
    const committed = runGit(
      origin,
      ["-c", "user.name=Probe", "-c", "user.email=probe@example.com", "commit", "-qm", "feat: remote"],
      originEnv,
    );
    expect(committed.status).toBe(0);

    expect(git(fx, ["remote", "add", "origin", origin]).status).toBe(0);
    expect(git(fx, ["fetch", "origin", "main:other"]).status).toBe(0);
  });

  test("a cherry-pick is not gated", () => {
    const fx = setup();
    stage(fx, "a.txt", "base\n");
    record(fx, tree(fx), "feat: base");
    expect(git(fx, ["commit", "-m", "feat: base"]).status).toBe(0);
    expect(git(fx, ["checkout", "-q", "-b", "feature"]).status).toBe(0);
    stage(fx, "b.txt", "feature\n");
    record(fx, tree(fx), "feat: feature");
    expect(git(fx, ["commit", "-m", "feat: feature"]).status).toBe(0);
    expect(git(fx, ["checkout", "-q", "main"]).status).toBe(0);
    stage(fx, "c.txt", "main\n");
    record(fx, tree(fx), "feat: main");
    expect(git(fx, ["commit", "-m", "feat: main"]).status).toBe(0);

    // The picked tree combines both branches and was never reviewed.
    expect(git(fx, ["cherry-pick", "feature"]).status).toBe(0);
  });

  test("a merge commit is not gated", () => {
    const fx = setup();
    stage(fx, "a.txt", "base\n");
    record(fx, tree(fx), "feat: base");
    expect(git(fx, ["commit", "-m", "feat: base"]).status).toBe(0);
    expect(git(fx, ["checkout", "-q", "-b", "topic"]).status).toBe(0);
    stage(fx, "b.txt", "topic\n");
    record(fx, tree(fx), "feat: topic");
    expect(git(fx, ["commit", "-m", "feat: topic"]).status).toBe(0);
    expect(git(fx, ["checkout", "-q", "main"]).status).toBe(0);
    stage(fx, "c.txt", "main\n");
    record(fx, tree(fx), "feat: main");
    expect(git(fx, ["commit", "-m", "feat: main"]).status).toBe(0);

    expect(git(fx, ["merge", "--no-ff", "-m", "merge topic", "topic"]).status).toBe(0);

    // Three commits, then the merge: a merge in progress is logged as history, not as a pass.
    const lines = decisionLines(fx);
    expect(lines).toHaveLength(4);
    expect(lines.at(-1)).toContain("\thistory");
  });
});
