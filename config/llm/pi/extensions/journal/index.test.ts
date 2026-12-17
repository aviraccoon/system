/**
 * What the journal extension hands a session after a compaction: the context, rebuilt from disk.
 * The reasoning for the rebuild is in the README's Compaction section.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createHarness, type Harness } from "../shared/testing/session-harness";
import journalExtension from "./index";

/** The harness's default cwd is `<root>/cwd`, so the project resolves as `cwd`. */
const PROJECT = "cwd";

const restores: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const restore of restores.splice(0).reverse()) await restore();
});

interface Fixture {
  harness: Harness;
  /** The project's journal directory. */
  projectDir: string;
}

/** A session whose journal config and notes tree are both temp directories. */
async function start(
  options: {
    vanilla?: boolean;
    vanillaMessage?: string;
    onLoad?: () => void;
    extensions?: ExtensionFactory[];
    /** How much of the tail a compaction keeps, in estimated tokens. */
    recentTokens?: number;
  } = {},
): Promise<Fixture> {
  const scratch = mkdtempSync(join(tmpdir(), "journal-compaction-"));
  const configDir = join(scratch, "config");
  const notesDir = join(scratch, "notes");
  const projectDir = join(notesDir, PROJECT);
  mkdirSync(join(configDir, "llm"), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  restores.push(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  writeFileSync(
    join(configDir, "llm", "journal.json"),
    JSON.stringify({
      notesDir,
      noNotesReminder: "",
      journalReminder: "",
      compactionReminder: "",
      journalSkipMessage: "",
      vanillaMessage: options.vanillaMessage ?? "",
      globalInstructions: "GLOBAL-INSTRUCTIONS",
    }),
  );
  writeFileSync(join(projectDir, "meta.json"), JSON.stringify({ description: "a project", path: "~/example" }));
  writeFileSync(join(projectDir, "2026-01-01-01-before.md"), "BEFORE-THE-SESSION");

  // Both are read while the harness builds the session, so they are restored even if it throws.
  const previousConfigHome = process.env.XDG_CONFIG_HOME;
  const previousVanilla = process.env.LLM_VANILLA;
  restores.push(() => {
    if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousConfigHome;
    if (previousVanilla === undefined) delete process.env.LLM_VANILLA;
    else process.env.LLM_VANILLA = previousVanilla;
  });
  process.env.XDG_CONFIG_HOME = configDir;
  if (options.vanilla) process.env.LLM_VANILLA = "1";

  // A tiny recent window, so a two-turn session has something to summarize.
  const watcher: ExtensionFactory = (pi) => {
    if (options.onLoad) pi.events.on("journal:loaded", options.onLoad);
  };
  const harness = await createHarness({
    extensions: [watcher, journalExtension, ...(options.extensions ?? [])],
    settings: { compaction: { keepRecentTokens: options.recentTokens ?? 1 } },
  });
  restores.push(() => harness.cleanup());
  return { harness, projectDir };
}

const contextAt = (harness: Harness, index: number) => JSON.stringify(harness.modelContexts.at(index));

test("a compaction re-reads the notes, so entries written during the session come back", async () => {
  const { harness, projectDir } = await start();
  await harness.run("first turn");
  expect(contextAt(harness, 0)).toContain("BEFORE-THE-SESSION");

  // Written mid-session: this is the knowledge the compaction summary replaces.
  writeFileSync(join(projectDir, "2026-01-02-01-during.md"), "WRITTEN-DURING-THE-SESSION");
  await harness.session.compact();
  await harness.run("second turn");

  expect(contextAt(harness, -1)).toContain("WRITTEN-DURING-THE-SESSION");
});

test("a compaction with no note written in between still injects the context again", async () => {
  let loaded = 0;
  const { harness } = await start({ onLoad: () => loaded++ });
  await harness.run("first turn");
  await harness.session.compact();
  await harness.run("second turn");

  expect(contextAt(harness, -1)).toContain("GLOBAL-INSTRUCTIONS");
  // The documented consumer contract: the rebuild announces itself the way session start does.
  expect(loaded).toBe(2);
});

test("a rebuild that cannot read the notes reports it and injects nothing", async () => {
  const { harness, projectDir } = await start();
  await harness.run("first turn");

  // The project directory becomes unreadable as a directory, which is where the rebuild reads.
  rmSync(projectDir, { recursive: true, force: true });
  writeFileSync(projectDir, "not a directory");
  // The context a compaction cannot read is reported once rather than on every prompt.
  await harness.session.compact();
  await harness.run("second turn");
  await harness.run("third turn");

  expect(contextAt(harness, -1)).not.toContain("GLOBAL-INSTRUCTIONS");
  const errors = harness.ui?.notifications.filter((note) => note.type === "error") ?? [];
  expect(errors).toHaveLength(1);
});

test("a cancelled compaction does not inject the context a second time", async () => {
  const cancellations: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", async () => ({ cancel: true }));
  };
  const { harness } = await start({ extensions: [cancellations] });
  await harness.run("first turn");
  await expect(harness.session.compact()).rejects.toThrow("Compaction cancelled");
  await harness.run("second turn");

  // The first run's context is still on the branch, so injecting again would duplicate it.
  const occurrences = contextAt(harness, -1).split("GLOBAL-INSTRUCTIONS").length - 1;
  expect(occurrences).toBe(1);
});

test("a compaction that keeps the injected context does not inject a second copy", async () => {
  // Large enough to keep the context message as the first retained entry: pi cuts at a
  // `custom` message like any other turn start, so the summary starts after it.
  const { harness } = await start({ recentTokens: 20 });
  await harness.run("first turn");
  await harness.session.compact();
  await harness.run("second turn");

  const occurrences = contextAt(harness, -1).split("GLOBAL-INSTRUCTIONS").length - 1;
  expect(occurrences).toBe(1);
});

test("a vanilla session injects no context after a compaction", async () => {
  const { harness } = await start({ vanilla: true, vanillaMessage: "VANILLA-MARKER" });
  await harness.run("first turn");
  await harness.session.compact();
  await harness.run("second turn");

  // The summary dropped the startup message, and vanilla mode does not rebuild it.
  expect(contextAt(harness, -1)).not.toContain("VANILLA-MARKER");
});

test("a vanilla session with no message text injects nothing", async () => {
  const { harness } = await start({ vanilla: true });
  await harness.run("first turn");

  // Only the user's own turn: no empty `journal-context` message rides along.
  const messages = harness.modelContexts[0].messages.filter((message) => message.role !== "system");
  expect(messages).toHaveLength(1);
});
