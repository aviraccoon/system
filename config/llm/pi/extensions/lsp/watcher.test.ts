import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createFileWatcher, type FileChange, type FileWatcher, WatchChangeType } from "./watcher";

// Covers macOS FSEvents delivery, which can lag seconds under load.
const EVENT_TIMEOUT_MS = 30_000;
setDefaultTimeout(EVENT_TIMEOUT_MS + 5_000);

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + EVENT_TIMEOUT_MS;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for a watcher event");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Start a watcher and wait until it reports a probe write. fs.watch
 * registration is asynchronous on macOS, so an event emitted right after
 * createFileWatcher can be lost.
 */
async function watchReady(dir: string, handler: (changes: FileChange[]) => void): Promise<FileWatcher> {
  const raw: FileChange[] = [];
  const watcher = createFileWatcher(dir, handler, (batch) => {
    raw.push(...batch);
  });
  const probe = path.join(dir, "watch-probe");
  try {
    const deadline = Date.now() + EVENT_TIMEOUT_MS;
    while (!raw.some((change) => change.absolutePath === probe)) {
      if (Date.now() >= deadline) throw new Error("timed out waiting for the watcher to start");
      fs.writeFileSync(probe, `${Date.now()}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  } catch (err) {
    watcher.close();
    throw err;
  }
  return watcher;
}

describe("createFileWatcher", () => {
  test("detects new file creation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-watcher-"));
    const changes: FileChange[] = [];
    const filePath = path.join(dir, "test.ts");
    let watcher: FileWatcher | undefined;

    try {
      watcher = await watchReady(dir, (batch) => {
        changes.push(...batch);
      });

      fs.writeFileSync(filePath, "export const x = 1;");
      await waitFor(() => changes.some((c) => c.absolutePath === filePath));

      const created = changes.find((c) => c.absolutePath === filePath);
      expect(created).toBeDefined();
      // fs.watch "rename" for new file should classify as Created
      expect(created?.type).toBe(WatchChangeType.Created);
    } finally {
      watcher?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects file deletion", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-watcher-"));
    const filePath = path.join(dir, "test.ts");
    fs.writeFileSync(filePath, "export const x = 1;");
    const changes: FileChange[] = [];
    let watcher: FileWatcher | undefined;

    try {
      watcher = await watchReady(dir, (batch) => {
        changes.push(...batch);
      });

      fs.unlinkSync(filePath);
      await waitFor(() => changes.some((c) => c.absolutePath === filePath && c.type === WatchChangeType.Deleted));

      const deleted = changes.find((c) => c.absolutePath === filePath && c.type === WatchChangeType.Deleted);
      expect(deleted).toBeDefined();
    } finally {
      watcher?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ignores .git directory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-watcher-"));
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir);
    const changes: FileChange[] = [];
    let watcher: FileWatcher | undefined;

    try {
      watcher = await watchReady(dir, (batch) => {
        changes.push(...batch);
      });

      fs.writeFileSync(path.join(gitDir, "index"), "data");

      await new Promise((r) => setTimeout(r, 600));

      const gitChange = changes.find((c) => c.absolutePath.includes(".git"));
      expect(gitChange).toBeUndefined();
    } finally {
      watcher?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ignores node_modules via .gitignore", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-watcher-"));
    // Init a git repo with .gitignore so git check-ignore works
    execSync("git init && echo 'node_modules/' > .gitignore", { cwd: dir });
    const nmDir = path.join(dir, "node_modules", "pkg");
    fs.mkdirSync(nmDir, { recursive: true });
    const changes: FileChange[] = [];
    let watcher: FileWatcher | undefined;

    try {
      watcher = await watchReady(dir, (batch) => {
        changes.push(...batch);
      });

      fs.writeFileSync(path.join(nmDir, "index.js"), "module.exports = {}");

      await new Promise((r) => setTimeout(r, 600));

      const nmChange = changes.find((c) => c.absolutePath.includes("node_modules"));
      expect(nmChange).toBeUndefined();
    } finally {
      watcher?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("debounces rapid events", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-watcher-"));
    let batchCount = 0;
    let watcher: FileWatcher | undefined;

    try {
      watcher = await watchReady(dir, () => {
        batchCount++;
      });
      // Let the probe event flush before counting the rapid writes.
      await waitFor(() => batchCount > 0);
      batchCount = 0;

      // Create multiple files rapidly
      for (let i = 0; i < 5; i++) {
        fs.writeFileSync(path.join(dir, `file${i}.ts`), `export const x${i} = ${i};`);
      }
      await waitFor(() => batchCount > 0);
      await new Promise((r) => setTimeout(r, 600));

      // Should have been batched into 1-2 calls, not 5
      expect(batchCount).toBeLessThanOrEqual(2);
    } finally {
      watcher?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("close stops further events", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-watcher-"));
    const changes: FileChange[] = [];
    let watcher: FileWatcher | undefined;

    try {
      watcher = await watchReady(dir, (batch) => {
        changes.push(...batch);
      });
      watcher.close();
      watcher = undefined;
      changes.length = 0;

      fs.writeFileSync(path.join(dir, "test.ts"), "export const x = 1;");
      await new Promise((r) => setTimeout(r, 600));

      expect(changes.length).toBe(0);
    } finally {
      watcher?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
