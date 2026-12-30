import { describe, expect, test } from "bun:test";
import type { JournalContext, JournalHost, WatchPromise } from "../mods/journal/store.js";
import { JournalStore } from "../mods/journal/store.js";

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function watchDeferred() {
  const d = deferred<string[]>();
  let cancelled = false;
  const promise = d.promise as WatchPromise;
  promise.cancel = () => {
    cancelled = true;
    d.resolve([]);
  };
  return { resolve: d.resolve, reject: d.reject, promise, wasCancelled: () => cancelled };
}

function failedWatch(): WatchPromise {
  const promise = Promise.reject(new Error("watch failed")) as WatchPromise;
  void promise.catch(() => {});
  promise.cancel = () => {};
  return promise;
}

function host() {
  const timers: { ms: number; fn: (cx: JournalHost) => void }[] = [];
  const notifications = { count: 0 };
  const cx: JournalHost = {
    spawn(fn) {
      return Promise.resolve(fn(cx));
    },
    notify() {
      notifications.count += 1;
    },
    sleep() {
      return Promise.resolve();
    },
    timer: {
      after(ms, fn) {
        timers.push({ ms, fn });
      },
    },
  };
  return { cx, timers, notifications };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

interface StoreIO {
  readdir: (dir: string) => Promise<string[]>;
  readText: (path: string) => Promise<string | null>;
  watchFolder?: (root: string) => WatchPromise;
}

interface StoreOptions {
  notesLoaded?: boolean;
  projects?: string[];
  targets?: Array<{ name: string; path: string }>;
}

function makeStore({ readdir, readText, watchFolder }: StoreIO, options: StoreOptions = {}) {
  const store = new JournalStore({
    notes: "/notes",
    homeDir: "/home/user",
    readdir,
    readText,
    watchFolder: watchFolder ?? (() => watchDeferred().promise),
  });
  if (options.notesLoaded !== false) {
    store.notesLoaded = true;
    store.projects = new Set(options.projects ?? ["acme"]);
    store.targets = options.targets ?? [];
  }
  return store;
}

function texts(map: Record<string, string | null>) {
  return async (path: string) => (path in map ? map[path] : null);
}

function ctxOf(store: JournalStore): JournalContext {
  if (!store.context) throw new Error("store has no context");
  return store.context;
}

describe("JournalStore loading", () => {
  test("ensure loads the project under the notes dir and parses meta, TODO and entries", async () => {
    const { cx } = host();
    const store = makeStore({
      readdir: async () => ["2024-01-01-01-old.md", "TODO.md", "meta.json", "2024-01-02-01-new.md"],
      readText: texts({
        "/notes/acme/meta.json": '{"description":"acme"}',
        "/notes/acme/TODO.md": "# TODO\n- item",
      }),
    });
    store.ensure("/work/acme", cx);
    await flush();
    expect(store.exists).toBe(true);
    expect(store.entries).toEqual(["2024-01-02-01-new.md", "2024-01-01-01-old.md"]);
    expect(store.meta.meta.description).toBe("acme");
    expect(store.todoText).toBe("# TODO\n- item");
    expect(store.loading).toBe(false);
  });

  test("ensure before notes load does nothing and shows loading state", async () => {
    const { cx } = host();
    const store = makeStore({ readdir: async () => [], readText: texts({}) }, { notesLoaded: false });
    store.ensure("/work/acme", cx);
    expect(store.context).toBeNull();
    expect(store.notesLoaded).toBe(false);
  });

  test("switchProject before the notes scan reads the folder instead of treating it as missing", async () => {
    const { cx } = host();
    let reads = 0;
    const store = makeStore(
      {
        readdir: async () => {
          reads += 1;
          return ["2024-01-02-01-new.md"];
        },
        readText: texts({}),
      },
      { notesLoaded: false },
    );
    store.switchProject("acme", "/notes/acme", cx);
    await flush();
    expect(reads).toBe(1);
    expect(store.exists).toBe(true);
  });

  test("ensure without a cwd leaves the panel with no active folder", async () => {
    const { cx } = host();
    const store = makeStore({ readdir: async () => [], readText: texts({}) });
    store.ensure(null, cx);
    expect(store.context?.dir).toBeNull();
    expect(store.exists).toBe(false);
    expect(store.loading).toBe(false);
  });

  test("a missing-project load started during render never notifies synchronously", async () => {
    let rendering = false;
    const errors: unknown[] = [];
    const cx: JournalHost = {
      spawn(fn) {
        const result = fn(cx);
        result.catch((error) => errors.push(error));
        return result;
      },
      notify() {
        if (rendering) throw new Error("notify during render");
      },
      sleep() {
        return Promise.resolve();
      },
      timer: { after() {} },
    };
    const store = makeStore({
      readdir: async () => {
        throw new Error("unexpected readdir");
      },
      readText: texts({}),
    });
    rendering = true;
    try {
      store.ensure("/work/other", cx);
    } finally {
      rendering = false;
    }
    await flush();
    expect(errors).toEqual([]);
    expect(store.exists).toBe(false);
  });

  test("a later non-ENOENT reload error clears stale content and records the clean message", async () => {
    const { cx } = host();
    let fail = false;
    const store = makeStore({
      readdir: async () => {
        if (fail) throw new Error("cannot list /notes/acme: Permission denied (os error 13)");
        return ["2024-01-02-01-new.md"];
      },
      readText: texts({ "/notes/acme/TODO.md": "- item" }),
    });
    store.ensure("/work/acme", cx);
    await flush();
    expect(store.exists).toBe(true);
    fail = true;
    store.reload(ctxOf(store), cx);
    await flush();
    expect(store.exists).toBe(false);
    expect(store.entries).toEqual([]);
    expect(store.todoText).toBeNull();
    expect(store.error).toBe("cannot list /notes/acme: Permission denied (os error 13)");
  });

  test("a rejected meta or TODO read surfaces the error and arms a watch", async () => {
    for (const failing of ["meta.json", "TODO.md"]) {
      const { cx } = host();
      const roots: string[] = [];
      const store = makeStore({
        readdir: async () => ["2024-01-02-01-new.md"],
        readText: (path) => {
          if (path.endsWith(failing)) return Promise.reject(new Error(`cannot read ${failing}: Permission denied`));
          return Promise.resolve(null);
        },
        watchFolder: (root) => {
          roots.push(root);
          return watchDeferred().promise;
        },
      });
      store.ensure("/work/acme", cx);
      await flush();
      expect(store.exists).toBe(false);
      expect(store.error).toBe(`cannot read ${failing}: Permission denied`);
      expect(roots).toEqual(["/notes/acme"]);
    }
  });

  test("a cancelled notes watch does not rescan the notes dir", async () => {
    const { cx } = host();
    let notesListCalls = 0;
    const watches: { root: string; watch: ReturnType<typeof watchDeferred> }[] = [];
    const store = makeStore({
      readdir: async (dir) => {
        if (dir === "/notes") {
          notesListCalls += 1;
          return ["acme"];
        }
        if (dir === "/notes/acme") return [];
        throw new Error(`unexpected readdir ${dir}`);
      },
      readText: texts({}),
      watchFolder: (root) => {
        const watch = watchDeferred();
        watches.push({ root, watch });
        return watch.promise;
      },
    });
    store.ensure("/work/other", cx);
    await flush();
    expect(watches.length).toBe(1);
    expect(watches[0].root).toBe("/notes");
    store.ensure("/work/acme", cx);
    await flush();
    expect(watches[0].watch.wasCancelled()).toBe(true);
    await flush();
    expect(notesListCalls).toBe(0);
  });

  test("a project folder deleted after load clears content and watches the notes dir", async () => {
    const { cx } = host();
    const roots: string[] = [];
    let deleted = false;
    const store = makeStore({
      readdir: async () => {
        if (deleted) throw new Error("cannot list /notes/acme: No such file or directory (os error 2)");
        return ["2024-01-02-01-new.md"];
      },
      readText: texts({}),
      watchFolder: (root) => {
        roots.push(root);
        return watchDeferred().promise;
      },
    });
    store.ensure("/work/acme", cx);
    await flush();
    expect(roots).toEqual(["/notes/acme"]);
    deleted = true;
    store.reload(ctxOf(store), cx);
    await flush();
    expect(store.exists).toBe(false);
    expect(store.entries).toEqual([]);
    expect(store.error).toBeNull();
    expect(store.projects.has("acme")).toBe(false);
    expect(roots).toEqual(["/notes/acme", "/notes"]);
  });

  test("a cwd without a notes project shows the missing state without reading its folder", async () => {
    const { cx } = host();
    const roots: string[] = [];
    let projectReads = 0;
    const store = makeStore({
      readdir: async (dir) => {
        projectReads += 1;
        throw new Error(`unexpected readdir ${dir}`);
      },
      readText: texts({}),
      watchFolder: (root) => {
        roots.push(root);
        return watchDeferred().promise;
      },
    });
    store.ensure("/work/other", cx);
    await flush();
    expect(projectReads).toBe(0);
    expect(store.context?.dir).toBe("/notes/other");
    expect(store.exists).toBe(false);
    expect(store.error).toBeNull();
    expect(store.loading).toBe(false);
    expect(roots).toEqual(["/notes"]);
  });
});

describe("JournalStore notes scanning", () => {
  test("scanNotes reads meta.json path targets and a nested cwd resolves the target project", async () => {
    const { cx } = host();
    const store = makeStore(
      {
        readdir: async (dir) => {
          if (dir === "/notes") return ["alpha", "gamma", "beta", "broken", "empty"];
          if (dir === "/notes/alpha") return ["2024-01-02-01-new.md"];
          throw new Error(`unexpected readdir ${dir}`);
        },
        readText: texts({
          "/notes/alpha/meta.json": '{"description":"alpha","path":"~/alpha"}',
          "/notes/alpha/TODO.md": "- alpha item",
          "/notes/beta/meta.json": '{"path":"/home/user/dev/beta"}',
          "/notes/gamma/meta.json": '{"description":"no path"}',
          "/notes/broken/meta.json": "{oops",
          "/notes/empty/meta.json": '{"path":""}',
        }),
      },
      { notesLoaded: false },
    );
    await store.scanNotes();
    expect(store.notesLoaded).toBe(true);
    expect(store.projects.has("alpha")).toBe(true);
    expect(store.targets).toEqual([
      { name: "alpha", path: "/home/user/alpha" },
      { name: "beta", path: "/home/user/dev/beta" },
    ]);
    store.ensure("/home/user/alpha/config/app", cx);
    await flush();
    expect(store.context?.dir).toBe("/notes/alpha");
    expect(store.exists).toBe(true);
    expect(store.meta.meta.description).toBe("alpha");
    expect(store.todoText).toBe("- alpha item");
  });

  test("scanNotes failure marks notes loaded with no projects and records notesError", async () => {
    const store = makeStore(
      {
        readdir: async () => {
          throw new Error("cannot list /notes: Permission denied");
        },
        readText: texts({}),
      },
      { notesLoaded: false },
    );
    await store.scanNotes();
    expect(store.notesLoaded).toBe(true);
    expect(store.projects.size).toBe(0);
    expect(store.targets).toEqual([]);
    expect(store.notesError).toBe("cannot list /notes: Permission denied");
  });

  test("notes-dir files like .keep or stray files are skipped as non-directories without notesError", async () => {
    const store = makeStore(
      {
        readdir: async () => [".keep", "stray.txt", "alpha"],
        readText: async (path) => {
          if (path === "/notes/alpha/meta.json") return '{"path":"~/alpha"}';
          if (path.includes("stray.txt") || path.includes(".keep"))
            throw new Error("herdr.readTextFile: Not a directory");
          return null;
        },
      },
      { notesLoaded: false },
    );
    await store.scanNotes();
    expect(store.notesError).toBeNull();
    expect(store.projects.has(".keep")).toBe(false);
    expect(store.projects.has("stray.txt")).toBe(false);
    expect(store.projects.has("alpha")).toBe(true);
    expect(store.targets).toEqual([{ name: "alpha", path: "/home/user/alpha" }]);
  });

  test("a later scan failure keeps existing projects and targets and records notesError", async () => {
    let failMeta = false;
    const store = makeStore(
      {
        readdir: async () => ["alpha"],
        readText: async (path) => {
          if (path !== "/notes/alpha/meta.json") return null;
          if (failMeta) throw new Error("cannot read meta.json: Permission denied");
          return '{"path":"~/alpha"}';
        },
      },
      { notesLoaded: false },
    );
    await store.scanNotes();
    expect(store.notesError).toBeNull();
    failMeta = true;
    await store.scanNotes();
    expect(store.notesError).toBe("cannot read meta.json: Permission denied");
    expect(store.projects.has("alpha")).toBe(true);
    expect(store.targets).toEqual([{ name: "alpha", path: "/home/user/alpha" }]);
  });

  test("a successful scan after a failure clears notesError", async () => {
    let fail = true;
    const store = makeStore(
      {
        readdir: async () => {
          if (fail) throw new Error("cannot list /notes: Permission denied");
          return ["alpha"];
        },
        readText: async () => null,
      },
      { notesLoaded: false },
    );
    await store.scanNotes();
    expect(store.notesError).toBe("cannot list /notes: Permission denied");
    fail = false;
    await store.scanNotes();
    expect(store.notesError).toBeNull();
    expect(store.projects.has("alpha")).toBe(true);
  });

  test("overlapping notes scans apply only the newest", async () => {
    const reads = [deferred<string[]>(), deferred<string[]>()];
    let call = 0;
    const store = makeStore(
      { readdir: () => reads[call++].promise, readText: async () => null },
      { notesLoaded: false },
    );
    const first = store.scanNotes();
    const second = store.scanNotes();
    reads[1].resolve(["newproj"]);
    await second;
    expect(store.projects.has("newproj")).toBe(true);
    reads[0].resolve(["oldproj"]);
    await first;
    expect(store.projects.has("newproj")).toBe(true);
    expect(store.projects.has("oldproj")).toBe(false);
  });

  test("a project target match also works for a nested cwd under a target path", async () => {
    const { cx } = host();
    const store = makeStore(
      {
        readdir: async (dir) => {
          if (dir === "/notes") return ["gamma"];
          if (dir === "/notes/gamma") return [];
          throw new Error(`unexpected readdir ${dir}`);
        },
        readText: texts({ "/notes/gamma/meta.json": '{"path":"~/dev/gamma"}' }),
      },
      { notesLoaded: false },
    );
    await store.scanNotes();
    store.ensure("/home/user/dev/gamma/src/lib", cx);
    await flush();
    expect(store.context?.dir).toBe("/notes/gamma");
    expect(store.exists).toBe(true);
  });

  test("a notes-dir watch rescans projects and loads a newly created project", async () => {
    const { cx } = host();
    let notesNames = ["acme"];
    const watches: { root: string; watch: ReturnType<typeof watchDeferred> }[] = [];
    const store = makeStore({
      readdir: async (dir) => {
        if (dir === "/notes") return notesNames;
        if (dir === "/notes/other") return ["TODO.md"];
        throw new Error(`unexpected readdir ${dir}`);
      },
      readText: texts({ "/notes/other/TODO.md": "- new" }),
      watchFolder: (root) => {
        const watch = watchDeferred();
        watches.push({ root, watch });
        return watch.promise;
      },
    });
    store.ensure("/work/other", cx);
    await flush();
    expect(store.exists).toBe(false);
    expect(watches[0].root).toBe("/notes");
    notesNames = ["acme", "other"];
    watches[0].watch.resolve(["/notes/other"]);
    await flush();
    expect(store.exists).toBe(true);
    expect(store.todoText).toBe("- new");
  });
});

describe("JournalStore reload sequencing", () => {
  test("an older reload resolving after a newer one does not overwrite newer content", async () => {
    const { cx } = host();
    const reads = [deferred<string[]>(), deferred<string[]>()];
    let call = 0;
    const store = makeStore({
      readdir: () => reads[call++].promise,
      readText: texts({}),
    });
    store.ensure("/work/acme", cx);
    await flush();
    store.reload(ctxOf(store), cx);
    await flush();
    reads[1].resolve(["2024-01-02-01-new.md"]);
    await flush();
    expect(store.entries).toEqual(["2024-01-02-01-new.md"]);
    reads[0].resolve(["2024-01-01-01-old.md"]);
    await flush();
    expect(store.entries).toEqual(["2024-01-02-01-new.md"]);
  });

  test("an older reload finishing does not clear loading while a newer reload is in flight", async () => {
    const { cx } = host();
    const reads = [deferred<string[]>(), deferred<string[]>()];
    let call = 0;
    const store = makeStore({
      readdir: () => reads[call++].promise,
      readText: texts({}),
    });
    store.ensure("/work/acme", cx);
    await flush();
    expect(store.loading).toBe(true);
    store.reload(ctxOf(store), cx);
    await flush();
    reads[0].resolve([]);
    await flush();
    expect(store.loading).toBe(true);
    reads[1].resolve([]);
    await flush();
    expect(store.loading).toBe(false);
  });

  test("an older reload error after a newer success does not clear the project", async () => {
    const { cx } = host();
    const reads = [deferred<string[]>(), deferred<string[]>()];
    let call = 0;
    const store = makeStore({
      readdir: () => reads[call++].promise,
      readText: texts({}),
    });
    store.ensure("/work/acme", cx);
    await flush();
    store.reload(ctxOf(store), cx);
    await flush();
    reads[1].resolve(["2024-01-02-01-new.md"]);
    await flush();
    reads[0].reject(new Error("EACCES: stale failure"));
    await flush();
    expect(store.exists).toBe(true);
    expect(store.error).toBeNull();
    expect(store.entries).toEqual(["2024-01-02-01-new.md"]);
  });
});

describe("JournalStore entry reads", () => {
  test("an older entry read resolving last does not replace newer entry text", async () => {
    const { cx } = host();
    const entryReads = [deferred<string | null>(), deferred<string | null>()];
    let call = 0;
    const store = makeStore({
      readdir: async () => ["2024-01-02-01-new.md"],
      readText: (path) => {
        if (path.endsWith("TODO.md") || path.endsWith("meta.json")) return Promise.resolve(null);
        return entryReads[call++].promise;
      },
    });
    store.ensure("/work/acme", cx);
    await flush();
    store.openEntry("2024-01-02-01-new.md", cx);
    store.loadEntry("2024-01-02-01-new.md", ctxOf(store), cx);
    entryReads[1].resolve("new text");
    await flush();
    expect(store.entryText).toBe("new text");
    entryReads[0].resolve("old text");
    await flush();
    expect(store.entryText).toBe("new text");
  });

  test("closing an entry discards a read that finishes afterwards", async () => {
    const { cx } = host();
    const read = deferred<string | null>();
    const store = makeStore({
      readdir: async () => ["2024-01-02-01-new.md"],
      readText: (path) =>
        path.endsWith("TODO.md") || path.endsWith("meta.json") ? Promise.resolve(null) : read.promise,
    });
    store.ensure("/work/acme", cx);
    await flush();
    store.openEntry("2024-01-02-01-new.md", cx);
    store.closeEntry(cx);
    read.resolve("late text");
    await flush();
    expect(store.entry).toBeNull();
    expect(store.entryText).toBeNull();
    expect(store.entryError).toBeNull();
  });

  test("a failed entry read shows the read error", async () => {
    const { cx } = host();
    const store = makeStore({
      readdir: async () => ["2024-01-02-01-new.md"],
      readText: (path) => {
        if (path.endsWith("TODO.md") || path.endsWith("meta.json")) return Promise.resolve(null);
        return Promise.reject(new Error("EACCES"));
      },
    });
    store.ensure("/work/acme", cx);
    await flush();
    store.openEntry("2024-01-02-01-new.md", cx);
    await flush();
    expect(store.entryError).toBe("Cannot read this entry.");
    expect(store.entryText).toBeNull();
  });
});

describe("JournalStore watching", () => {
  test("an empty watch resolution (reclaimed watch) reloads the project", async () => {
    const { cx } = host();
    let reads = 0;
    const watches: ReturnType<typeof watchDeferred>[] = [];
    const store = makeStore({
      readdir: async () => {
        reads += 1;
        return ["2024-01-02-01-new.md"];
      },
      readText: texts({}),
      watchFolder: () => {
        const watch = watchDeferred();
        watches.push(watch);
        return watch.promise;
      },
    });
    store.ensure("/work/acme", cx);
    await flush();
    expect(reads).toBe(1);
    watches[0].resolve([]);
    await flush();
    expect(reads).toBe(2);
  });

  test("a watch failure retries after the retry delay and re-arms the watch", async () => {
    const { cx, timers } = host();
    let reads = 0;
    let watchCalls = 0;
    let failWatch = true;
    const store = makeStore({
      readdir: async () => {
        reads += 1;
        return [];
      },
      readText: texts({}),
      watchFolder: () => {
        watchCalls += 1;
        return failWatch ? failedWatch() : watchDeferred().promise;
      },
    });
    store.ensure("/work/acme", cx);
    await flush();
    expect(reads).toBe(1);
    expect(watchCalls).toBe(1);
    expect(timers.map((t) => t.ms)).toEqual([10000]);
    failWatch = false;
    timers[0].fn(cx);
    await flush();
    expect(reads).toBe(2);
    expect(watchCalls).toBe(2);
  });

  test("a cancelled watch from a previous project does not reload", async () => {
    const { cx } = host();
    let reads = 0;
    const watches: ReturnType<typeof watchDeferred>[] = [];
    const store = makeStore(
      {
        readdir: async () => {
          reads += 1;
          return [];
        },
        readText: texts({}),
        watchFolder: () => {
          const watch = watchDeferred();
          watches.push(watch);
          return watch.promise;
        },
      },
      { projects: ["acme", "other"] },
    );
    store.ensure("/work/acme", cx);
    await flush();
    expect(reads).toBe(1);
    store.ensure("/work/other", cx);
    await flush();
    expect(reads).toBe(2);
    expect(watches[0].wasCancelled()).toBe(true);
    expect(watches[1].wasCancelled()).toBe(false);
    await flush();
    expect(reads).toBe(2);
  });

  test("a missing-project reload does not clear a newer context's loading state", async () => {
    const sleeps = [deferred<void>(), deferred<void>()];
    let sleepCall = 0;
    const projectRead = deferred<string[]>();
    const cx: JournalHost = {
      spawn(fn) {
        const result = fn(cx);
        void result.catch(() => {});
        return result;
      },
      notify() {},
      sleep() {
        return sleeps[sleepCall++].promise;
      },
      timer: { after() {} },
    };
    const store = makeStore({
      readdir: (dir) => {
        if (dir === "/notes/acme") return projectRead.promise;
        return Promise.reject(new Error(`unexpected readdir ${dir}`));
      },
      readText: texts({}),
    });
    store.ensure("/work/other", cx);
    store.ensure("/work/acme", cx);
    expect(store.loading).toBe(true);
    sleeps[0].resolve();
    await flush();
    expect(store.loading).toBe(true);
    sleeps[1].resolve();
    await flush();
    projectRead.resolve(["2024-01-02-01-new.md"]);
    await flush();
    expect(store.exists).toBe(true);
    expect(store.loading).toBe(false);
  });

  test("a watch retry after the project dir disappears arms the notes watch without looping", async () => {
    const { cx, timers } = host();
    const roots: string[] = [];
    let deleted = false;
    const store = makeStore({
      readdir: async () => {
        if (deleted) throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
        return [];
      },
      readText: texts({}),
      watchFolder: (root) => {
        roots.push(root);
        return root === "/notes/acme" ? failedWatch() : watchDeferred().promise;
      },
    });
    store.ensure("/work/acme", cx);
    await flush();
    expect(roots).toEqual(["/notes/acme"]);
    expect(timers.length).toBe(1);
    deleted = true;
    timers[0].fn(cx);
    await flush();
    expect(roots).toEqual(["/notes/acme", "/notes"]);
    expect(timers.length).toBe(1);
    expect(store.context?.watch?.root).toBe("/notes");
    expect(store.exists).toBe(false);
  });

  test("a retry timer does nothing when a new watch is already armed", async () => {
    const { cx, timers } = host();
    let reads = 0;
    let watchCalls = 0;
    const store = makeStore({
      readdir: async () => {
        reads += 1;
        return [];
      },
      readText: texts({}),
      watchFolder: () => {
        watchCalls += 1;
        return watchCalls === 1 ? failedWatch() : watchDeferred().promise;
      },
    });
    store.ensure("/work/acme", cx);
    await flush();
    expect(timers.length).toBe(1);
    expect(reads).toBe(1);
    store.reload(ctxOf(store), cx);
    await flush();
    expect(reads).toBe(2);
    expect(watchCalls).toBe(2);
    timers[0].fn(cx);
    await flush();
    expect(reads).toBe(2);
  });

  test("a stale watch failure after switching projects does not schedule a retry", async () => {
    const { cx, timers } = host();
    const watches: ReturnType<typeof watchDeferred>[] = [];
    const store = makeStore(
      {
        readdir: async () => [],
        readText: texts({}),
        watchFolder: () => {
          const watch = watchDeferred();
          const promise = watch.promise as WatchPromise;
          promise.cancel = () => {};
          watches.push(watch);
          return promise;
        },
      },
      { projects: ["acme", "other"] },
    );
    store.ensure("/work/acme", cx);
    await flush();
    store.ensure("/work/other", cx);
    await flush();
    watches[0].reject(new Error("late failure"));
    await flush();
    expect(timers).toEqual([]);
  });

  test("a stale retry timer for a previous project does nothing", async () => {
    const { cx, timers } = host();
    let reads = 0;
    const store = makeStore(
      {
        readdir: async () => {
          reads += 1;
          return [];
        },
        readText: texts({}),
        watchFolder: () => failedWatch(),
      },
      { projects: ["acme", "other"] },
    );
    store.ensure("/work/acme", cx);
    await flush();
    expect(timers.length).toBe(1);
    const oldContext = ctxOf(store);
    store.ensure("/work/other", cx);
    await flush();
    expect(reads).toBe(2);
    timers[0].fn(cx);
    await flush();
    expect(reads).toBe(2);
    expect(oldContext.reloadSeq).toBe(1);
  });
});
