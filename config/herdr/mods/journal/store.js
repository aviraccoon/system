// Journal state and IO for the Herdr journal panel; no GPUI imports so tests can drive it with fake IO.
import {
  emptyParsedMeta,
  entryError,
  errorMessage,
  expandHome,
  isMissingError,
  isNotDirectoryError,
  joinPath,
  journalDirFor,
  listJournalEntries,
  parseMetaText,
} from "./core.js";

const WATCH_RETRY_MS = 10000;

function cancelWatch(watch) {
  if (watch) watch.pending?.cancel();
}

function isWatching(context, root) {
  return Boolean(context.watch) && context.watch.root === root;
}

function projectDir(notes, cwd, targets) {
  return cwd ? journalDirFor(notes, cwd, targets) : null;
}

function contextKeyOf(dir) {
  return dir || "";
}

function sameProject(context, key) {
  return Boolean(context) && context.key === key;
}

function dirNameOf(dir) {
  return dir.split("/").pop() || "";
}

export class JournalStore {
  constructor(io) {
    this.io = io;
    this.notes = io.notes;
    this.homeDir = io.homeDir;
    this.notesLoaded = false;
    this.notesError = null;
    this.projects = new Set();
    this.targets = [];
    this.scanSeq = 0;
    this.context = null;
    this.resetContent(false);
  }

  async scanNotes() {
    const seq = ++this.scanSeq;
    try {
      const entries = await this.io.readdir(this.notes);
      const scanned = await this.scanEntries(entries);
      if (seq !== this.scanSeq) return;
      this.projects = new Set(scanned.projects);
      this.targets = scanned.targets;
      this.notesError = null;
      this.notesLoaded = true;
    } catch (e) {
      if (seq !== this.scanSeq) return;
      this.notesError = errorMessage(e);
      this.notesLoaded = true;
    }
  }

  async scanEntries(names) {
    const projects = [];
    const targets = [];
    for (const name of names) {
      const entry = await this.readTarget(name);
      if (!entry) continue;
      projects.push(name);
      if (entry.target) targets.push(entry.target);
    }
    return { projects, targets };
  }

  async readTarget(name) {
    const metaPath = joinPath(this.notes, name, "meta.json");
    let text;
    try {
      text = await this.io.readText(metaPath);
    } catch (error) {
      if (isNotDirectoryError(error)) return null;
      throw error;
    }
    if (text === null) return { target: null };
    const path = parseMetaText(text, metaPath).meta.path;
    if (typeof path !== "string" || path === "") return { target: null };
    return { target: { name, path: expandHome(path, this.homeDir) } };
  }

  resetContent(loading) {
    this.loading = loading;
    this.exists = false;
    this.error = null;
    this.meta = emptyParsedMeta();
    this.todoText = null;
    this.entries = [];
    this.entry = null;
    this.entryText = null;
    this.entryError = null;
  }

  ensure(cwd, cx) {
    if (!this.notesLoaded) return;
    const dir = projectDir(this.notes, cwd, this.targets);
    const key = contextKeyOf(dir);
    if (sameProject(this.context, key)) return;
    this.switchProject(key, dir, cx);
  }

  switchProject(key, dir, cx) {
    cancelWatch(this.context?.watch);
    const context = { key, dir, watch: null, reloadSeq: 0, entrySeq: 0 };
    this.context = context;
    this.resetContent(Boolean(dir));
    if (dir) this.reload(context, cx);
  }

  reload(context, cx) {
    const seq = ++context.reloadSeq;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      try {
        await this.resolveLoad(context, seq, cx);
      } catch (e) {
        this.handleReloadError(e, context, seq, cx);
      } finally {
        if (this.latest(context, seq)) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  async resolveLoad(context, seq, cx) {
    if (!this.latest(context, seq)) return;
    if (this.projectMissing(context.dir)) this.markMissing(context, cx);
    else await this.loadProject(context, seq, cx);
  }

  async loadProject(context, seq, cx) {
    const data = await this.readProject(context);
    if (this.latest(context, seq)) this.applyProject(context, data, cx);
  }

  projectMissing(dir) {
    if (!this.notesLoaded) return false;
    return !this.projects.has(dirNameOf(dir));
  }

  markMissing(context, cx) {
    this.resetContent(false);
    this.watchRoot(this.notes, context, cx);
  }

  latest(context, seq) {
    return this.context === context && context.reloadSeq === seq;
  }

  async readProject(context) {
    const names = await this.io.readdir(context.dir);
    const [metaText, todoText] = await Promise.all([
      this.io.readText(joinPath(context.dir, "meta.json")),
      this.io.readText(joinPath(context.dir, "TODO.md")),
    ]);
    return { names, metaText, todoText };
  }

  applyProject(context, data, cx) {
    const metaPath = joinPath(context.dir, "meta.json");
    this.exists = true;
    this.error = null;
    this.entries = listJournalEntries(data.names);
    this.meta = data.metaText === null ? emptyParsedMeta() : parseMetaText(data.metaText, metaPath);
    this.todoText = data.todoText;
    this.watchRoot(context.dir, context, cx);
    if (this.entry) this.loadEntry(this.entry, context, cx);
  }

  handleReloadError(error, context, seq, cx) {
    if (!this.latest(context, seq)) return;
    this.resetContent(false);
    if (isMissingError(error)) {
      this.projects.delete(dirNameOf(context.dir));
      this.watchRoot(this.notes, context, cx);
      return;
    }
    this.error = errorMessage(error);
    this.watchRoot(context.dir, context, cx);
  }

  watchRoot(root, context, cx) {
    if (isWatching(context, root)) return;
    cancelWatch(context.watch);
    const watch = { root, pending: null };
    context.watch = watch;
    cx.spawn((cx) => this.watchLoop(root, watch, context, cx));
  }

  watches(watch, context) {
    return this.context === context && context.watch === watch;
  }

  async watchLoop(root, watch, context, cx) {
    try {
      while (this.watches(watch, context)) await this.waitForChange(root, watch, context, cx);
    } catch {
      this.watchFailed(watch, context, cx);
    }
  }

  async waitForChange(root, watch, context, cx) {
    watch.pending = this.io.watchFolder(root);
    await watch.pending;
    if (!this.watches(watch, context)) return;
    if (root === this.notes) await this.scanNotes();
    if (this.watches(watch, context)) this.reload(context, cx);
  }

  watchFailed(watch, context, cx) {
    if (!this.watches(watch, context)) return;
    context.watch = null;
    cx.timer.after(WATCH_RETRY_MS, (cx) => this.retryWatch(context, cx));
  }

  retryWatch(context, cx) {
    if (this.context !== context || context.watch) return;
    this.reload(context, cx);
  }

  openEntry(name, cx) {
    if (!this.context) return;
    this.entry = name;
    this.entryText = null;
    this.entryError = null;
    this.loadEntry(name, this.context, cx);
    cx.notify();
  }

  closeEntry(cx) {
    this.entry = null;
    this.entryText = null;
    this.entryError = null;
    cx.notify();
  }

  loadEntry(name, context, cx) {
    const seq = ++context.entrySeq;
    cx.spawn(async (cx) => {
      const result = await this.readEntry(name, context);
      if (!this.entryLatest(context, name, seq)) return;
      this.applyEntryText(result);
      cx.notify();
    });
  }

  entryLatest(context, name, seq) {
    return this.context === context && this.entry === name && context.entrySeq === seq;
  }

  async readEntry(name, context) {
    try {
      return { text: await this.io.readText(joinPath(context.dir, name)), failed: false };
    } catch {
      return { text: null, failed: true };
    }
  }

  applyEntryText(result) {
    const error = entryError(result);
    if (error) {
      this.entryError = error;
      return;
    }
    this.entryText = result.text;
    this.entryError = null;
  }
}
