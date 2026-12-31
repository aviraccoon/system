import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupFixtures, git, HOOK_TEST_TIMEOUT_MS, head, record, repoOf, setup, stage, tree } from "./hooks-fixture";

setDefaultTimeout(HOOK_TEST_TIMEOUT_MS);
afterEach(cleanupFixtures);

describe("review gate hooks", () => {
  test("a clean entry lets the commit through", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a");
    const commit = git(fx, ["commit", "-m", "feat: add a"]);
    expect(commit.out).not.toContain("review gate");
    expect(commit.status).toBe(0);
  });

  test("no entry blocks and names the staged tree", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    const staged = tree(fx);
    const commit = git(fx, ["commit", "-m", "feat: add a"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("no clean review");
    expect(commit.out).toContain(staged.slice(0, 8));
    expect(commit.out).toContain("no review is recorded for this repository");
    expect(head(fx)).toBe("");
  });

  test("an entry for a different tree blocks and shows the delta", () => {
    const fx = setup();
    stage(fx, "a.txt", "one\n");
    const reviewed = tree(fx);
    record(fx, reviewed, "feat: add a");
    stage(fx, "a.txt", "two\n");
    const commit = git(fx, ["commit", "-m", "feat: add a"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain(`last reviewed tree: ${reviewed.slice(0, 8)}`);
    expect(commit.out).toContain("a.txt");
    // An unborn HEAD has no tree, so the refusal cannot name it as the baseline.
    expect(commit.out).not.toContain("the last review covered HEAD's tree");
  });

  test("a refusal names HEAD as the last review's baseline", () => {
    const fx = setup();
    stage(fx, "a.txt", "one\n");
    record(fx, tree(fx), "chore: one");
    expect(git(fx, ["commit", "-m", "chore: one"]).status).toBe(0);
    const headTree = git(fx, ["rev-parse", "HEAD^{tree}"]).stdout.trim();
    // What the review tool records when the working tree is dirty and the index
    // is HEAD's tree.
    record(fx, headTree, "chore: two");
    stage(fx, "a.txt", "two\n");
    const commit = git(fx, ["commit", "-m", "chore: two"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain(`last reviewed tree: ${headTree.slice(0, 8)}`);
    expect(commit.out).toContain(`the last review covered HEAD's tree (${headTree.slice(0, 8)})`);
    expect(commit.out).toContain("so the delta above is everything since that commit");
  });

  test("a refusal whose last review covered another tree leaves HEAD out of it", () => {
    const fx = setup();
    stage(fx, "a.txt", "one\n");
    record(fx, tree(fx), "chore: one");
    expect(git(fx, ["commit", "-m", "chore: one"]).status).toBe(0);
    stage(fx, "a.txt", "two\n");
    const reviewed = tree(fx);
    record(fx, reviewed, "chore: two");
    stage(fx, "a.txt", "three\n");
    const commit = git(fx, ["commit", "-m", "chore: three"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain(`last reviewed tree: ${reviewed.slice(0, 8)}`);
    expect(commit.out).not.toContain("the last review covered HEAD's tree");
  });

  test("a changed message blocks even when the tree is reviewed", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: the reviewed subject");
    const commit = git(fx, ["commit", "-m", "feat: a different subject"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("does not match the reviewed message");
    expect(commit.out).toContain("reviewed subject: feat: the reviewed subject");
    expect(commit.out).toContain("commit subject:   feat: a different subject");
    // The refusal comes from the backstop, the only hook that sees the message
    // git will record.
    expect(commit.out).toContain("preparing");
  });

  test("a comment line is compared as written, not stripped", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    const message = "feat: add a\n\n# a line the reviewer saw";
    record(fx, tree(fx), message);
    expect(git(fx, ["commit", "-m", message]).status).toBe(0);
    expect(git(fx, ["log", "-1", "--format=%B"]).stdout).toContain("# a line the reviewer saw");

    // The reviewed message does not carry that line, so the commit must not either.
    const other = setup();
    stage(other, "a.txt", "a\n");
    record(other, tree(other), "feat: add a");
    const blocked = git(other, ["commit", "-m", "feat: add a\n\n# a line the reviewer did not see"]);
    expect(blocked.status).not.toBe(0);
    expect(blocked.out).toContain("does not match the reviewed message");
  });

  test("a message cleanup that strips git's own comments still matches", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a");
    const file = join(fx.root, "COMMIT_EDITMSG");
    writeFileSync(file, "feat: add a\n\n# Please enter the commit message\n");
    const commit = git(fx, ["commit", "--cleanup=strip", "-F", file]);
    expect(commit.status).toBe(0);
    expect(git(fx, ["log", "-1", "--format=%B"]).stdout).not.toContain("Please enter");
  });

  test("--no-verify still hits the reference-transaction backstop", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    const commit = git(fx, ["commit", "--no-verify", "-m", "feat: add a"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("this commit's tree has no clean review");
    expect(head(fx)).toBe("");
  });

  test("--no-verify passes when the tree and message are reviewed", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a");
    expect(git(fx, ["commit", "--no-verify", "-m", "feat: add a"]).status).toBe(0);
  });

  test("a human commit is not gated", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    const env = { ...fx.env };
    delete env.PI_SESSION_ID;
    expect(git(fx, ["commit", "-m", "feat: add a"], env).status).toBe(0);
  });

  test("the process marker alone gates a commit whose shell lost the session marker", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    const env = { ...fx.env };
    delete env.PI_SESSION_ID;
    env.PI_CODING_AGENT = "true";
    const commit = git(fx, ["commit", "-m", "feat: add a"], env);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("no clean review");
  });

  test("the off switch and a repository exemption each let the commit through", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    writeFileSync(join(fx.state, "review-gate-off"), "{}\n");
    expect(git(fx, ["commit", "-m", "feat: add a"]).status).toBe(0);

    const other = setup();
    stage(other, "a.txt", "a\n");
    writeFileSync(
      join(other.state, "review-gate-exempt.json"),
      JSON.stringify({ version: 1, repos: [{ repo: repoOf(other), at: new Date().toISOString() }] }),
    );
    expect(git(other, ["commit", "-m", "feat: add a"]).status).toBe(0);
  });

  test("a blocking verdict refuses with its reasons", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a", { blocking: true, reasons: ["behavior (behavior 0.96 ≥ 0.85)"] });
    const commit = git(fx, ["commit", "-m", "feat: add a"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("behavior 0.96");
    expect(commit.out).toContain("/review-gate override");
  });

  test("a user override lets a blocking tree commit", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: add a", {
      blocking: true,
      reasons: ["severity"],
      override: { reason: "the finding quoted a resolved issue", at: new Date().toISOString() },
    });
    expect(git(fx, ["commit", "-m", "feat: add a"]).status).toBe(0);
  });

  test("--no-verify with a changed message is refused by the backstop", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "feat: the reviewed subject");
    const commit = git(fx, ["commit", "--no-verify", "-m", "feat: another subject"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("does not match the reviewed message");
  });

  test("a sha256 repository still hits the backstop", () => {
    const fx = setup("sha256");
    stage(fx, "a.txt", "a\n");
    const commit = git(fx, ["commit", "--no-verify", "-m", "feat: add a"]);
    expect(commit.status).not.toBe(0);
    expect(commit.out).toContain("no clean review");
  });

  test("an override with no recorded message authorizes the tree", () => {
    const fx = setup();
    stage(fx, "a.txt", "a\n");
    record(fx, tree(fx), "", {
      blocking: true,
      reasons: ["no reviewer verdict was recorded for this tree"],
      override: { reason: "the reviewer never ran", at: new Date().toISOString() },
    });
    expect(git(fx, ["commit", "-m", "feat: add a"]).status).toBe(0);
  });
});
