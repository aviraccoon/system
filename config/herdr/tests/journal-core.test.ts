import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadProjectMeta,
  JOURNAL_FILE_RE as OWNER_JOURNAL_FILE_RE,
  journalDirFor as ownerJournalDirFor,
} from "../../llm/pi/extensions/shared/journal-context";
import { emptyProjectMeta, parseProjectMeta } from "../../llm/pi/extensions/shared/project-meta";
import {
  emptyParsedMeta,
  entryError,
  errorMessage,
  errorNotice,
  expandHome,
  folderOpener,
  isMissingError,
  isNotDirectoryError,
  joinPath,
  journalDirFor,
  listJournalEntries,
  parseMetaText,
  parseNotesDir,
  projectNotice,
  showsNotesErrorLine,
} from "../mods/journal/core.js";

const META_PATH = "/notes/acme/meta.json";

describe("journalDirFor", () => {
  const notes = "/notes";

  test("plain cwd resolves to its basename", () => {
    expect(journalDirFor(notes, "/work/foo")).toBe("/notes/foo");
  });

  test("a nested folder resolves to that folder's basename", () => {
    expect(journalDirFor(notes, "/work/foo/src/lib")).toBe("/notes/lib");
  });

  test("a worktree under <repo>.worktrees journals as the repo", () => {
    expect(journalDirFor(notes, "/work/foo.worktrees/feat/thing")).toBe("/notes/foo");
  });

  test("a bare .worktrees container journals as the repo dir's name", () => {
    expect(journalDirFor(notes, "/work/foo/.worktrees/feat")).toBe("/notes/foo");
  });

  test("inside a worktree subtree still resolves to the repo", () => {
    expect(journalDirFor(notes, "/work/foo.worktrees/feat/src")).toBe("/notes/foo");
  });

  test("root falls back to the name root", () => {
    expect(journalDirFor(notes, "/")).toBe("/notes/root");
  });

  test("a trailing slash does not change the project", () => {
    expect(journalDirFor(notes, "/work/foo/")).toBe("/notes/foo");
  });

  test("Windows-style paths resolve with either separator", () => {
    expect(journalDirFor(notes, "C:\\work\\foo")).toBe("/notes/foo");
    expect(journalDirFor(notes, "C:\\work\\foo\\src")).toBe("/notes/src");
    expect(journalDirFor(notes, "C:\\work\\foo.worktrees\\feat")).toBe("/notes/foo");
    expect(journalDirFor(notes, "C:\\work\\foo\\")).toBe("/notes/foo");
  });

  test("matches journal-context's journalDirFor over the cwd cases", () => {
    const cases = [
      "/work/foo",
      "/work/foo/src/lib",
      "/work/foo.worktrees/feat/thing",
      "/work/foo/.worktrees/feat",
      "/work/foo.worktrees/feat/src",
      "/",
      "/work/foo/",
    ];
    for (const cwd of cases) expect(journalDirFor("/notes", cwd)).toBe(ownerJournalDirFor("/notes", cwd));
  });
});

describe("journalDirFor targets", () => {
  const targets = [
    { name: "alpha", path: "/home/user/alpha" },
    { name: "beta", path: "/home/user/dev/beta" },
    { name: "nested", path: "/home/user/dev" },
    { name: "sibling", path: "/home/user/alpha-other" },
  ];

  test("a cwd at a project target resolves to that project", () => {
    expect(journalDirFor("/notes", "/home/user/alpha", targets)).toBe("/notes/alpha");
    expect(journalDirFor("/notes", "/home/user/alpha-root", [{ name: "gamma", path: "/home/user/alpha-root" }])).toBe(
      "/notes/gamma",
    );
  });

  test("a cwd inside a project target resolves to that project", () => {
    expect(journalDirFor("/notes", "/home/user/alpha/config/app", targets)).toBe("/notes/alpha");
    expect(journalDirFor("/notes", "/home/user/dev/beta/src", targets)).toBe("/notes/beta");
  });

  test("the longest matching target wins", () => {
    expect(journalDirFor("/notes", "/home/user/dev/beta", targets)).toBe("/notes/beta");
  });

  test("a sibling prefix is not inside another target", () => {
    const onlyAlpha = [{ name: "alpha", path: "/home/user/alpha" }];
    expect(journalDirFor("/notes", "/home/user/alpha-other/file", onlyAlpha)).toBe("/notes/file");
    expect(journalDirFor("/notes", "/home/user/alpha-other", targets)).toBe("/notes/sibling");
  });

  test("a worktree stem beats a target match", () => {
    expect(journalDirFor("/notes", "/home/user/alpha.worktrees/feat/x", targets)).toBe("/notes/alpha");
  });

  test("without a target match it falls back to the basename", () => {
    expect(journalDirFor("/notes", "/work/foo/src", targets)).toBe("/notes/src");
  });

  test("normalizes trailing slashes and Windows separators in targets and cwd", () => {
    expect(journalDirFor("/notes", "/home/user/alpha/src", [{ name: "alpha", path: "/home/user/alpha/" }])).toBe(
      "/notes/alpha",
    );
    expect(journalDirFor("/notes", "C:\\work\\alpha\\src", [{ name: "win", path: "C:\\work\\alpha" }])).toBe(
      "/notes/win",
    );
    expect(journalDirFor("/notes", "C:/work/alpha/src", [{ name: "win", path: "C:/work/alpha/" }])).toBe("/notes/win");
  });

  test("matches journal-context's journalDirFor with targets", () => {
    const cases: Array<[string, Array<{ name: string; path: string }>]> = [
      ["/home/user/alpha/config/app", targets],
      ["/home/user/dev/beta", targets],
      ["/home/user/alpha-other/file", [{ name: "alpha", path: "/home/user/alpha" }]],
      ["/home/user/alpha.worktrees/feat/x", targets],
      ["/home/user/alpha/src", [{ name: "alpha", path: "/home/user/alpha/" }]],
      ["C:\\work\\alpha\\src", [{ name: "win", path: "C:\\work\\alpha" }]],
      ["/work/foo/src", targets],
    ];
    for (const [cwd, caseTargets] of cases) {
      expect(journalDirFor("/notes", cwd, caseTargets)).toBe(ownerJournalDirFor("/notes", cwd, caseTargets));
    }
  });
});

describe("expandHome", () => {
  test("expands ~ and ~/ paths against the home dir", () => {
    expect(expandHome("~", "/home/user")).toBe("/home/user");
    expect(expandHome("~/alpha", "/home/user")).toBe("/home/user/alpha");
    expect(expandHome("~\\alpha\\sub", "/home/user")).toBe("/home/user/alpha/sub");
  });

  test("leaves absolute, relative and ~-prefixed names alone", () => {
    expect(expandHome("/w/foo", "/home/user")).toBe("/w/foo");
    expect(expandHome("foo", "/home/user")).toBe("foo");
    expect(expandHome("~ish", "/home/user")).toBe("~ish");
  });
});

describe("listJournalEntries", () => {
  test("keeps only dated entry files and sorts newest first", () => {
    const names = [
      "TODO.md",
      "meta.json",
      "notes.md",
      "2024-01-01-02-other.md",
      "2024-01-02-01-first.md",
      "2024-01-02-10-later.md",
      "2024-01-02-02-second.md",
    ];
    expect(listJournalEntries(names)).toEqual([
      "2024-01-02-10-later.md",
      "2024-01-02-02-second.md",
      "2024-01-02-01-first.md",
      "2024-01-01-02-other.md",
    ]);
  });

  test("an empty directory has no entries", () => {
    expect(listJournalEntries([])).toEqual([]);
  });

  test("entry selection matches journal-context's JOURNAL_FILE_RE", () => {
    const names = ["TODO.md", "meta.json", "notes.md", "2024-01-01-02-alpha.md", "2024-01-02-01-beta.md"];
    expect(listJournalEntries(names)).toEqual(
      names
        .filter((name) => OWNER_JOURNAL_FILE_RE.test(name))
        .sort()
        .reverse(),
    );
  });
});

describe("parseMetaText", () => {
  test("matching emptyProjectMeta", () => {
    expect(emptyParsedMeta()).toEqual({ meta: emptyProjectMeta(), problems: [] });
  });

  test("reads a string description and path", () => {
    expect(parseMetaText('{"description":"a project","path":"~/a"}', META_PATH)).toEqual({
      meta: { description: "a project", path: "~/a", instructions: [] },
      problems: [],
    });
  });

  test("a missing description is clean", () => {
    expect(parseMetaText("{}", META_PATH)).toEqual({ meta: { instructions: [] }, problems: [] });
  });

  test("invalid JSON reports a problem", () => {
    expect(parseMetaText("{oops", META_PATH)).toEqual({
      meta: { instructions: [] },
      problems: [`${META_PATH} could not be read as JSON, so no project settings were loaded — fix the file.`],
    });
  });

  test("a scalar, array or null top level reports a problem", () => {
    for (const text of ["5", "[]", "null", '"text"']) {
      expect(parseMetaText(text, META_PATH)).toEqual({
        meta: { instructions: [] },
        problems: [
          `the top level of ${META_PATH} must be an object, so no project settings were loaded — fix the file.`,
        ],
      });
    }
  });

  test("an unknown key and non-string description report problems", () => {
    expect(parseMetaText('{"descripton":"typo","description":5}', META_PATH)).toEqual({
      meta: { instructions: [] },
      problems: [
        `unknown key \`descripton\` in ${META_PATH}, which was ignored — check the spelling.`,
        `\`description\` in ${META_PATH} must be a string, so it was ignored — fix the file.`,
      ],
    });
  });

  test("matches loadProjectMeta on JSON text across valid and invalid files", async () => {
    const texts = ["{oops", "5", "null", "[]", '{"description":"ok"}', '{"harvest":{"note":" x "},"extra":1}'];
    for (const text of texts) {
      const dir = await mkdtemp(join(tmpdir(), "journal-meta-"));
      try {
        const metaPath = join(dir, "meta.json");
        await writeFile(metaPath, text);
        expect(parseMetaText(text, metaPath)).toEqual(await loadProjectMeta(dir));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  const parityCases: Array<[string, Record<string, unknown>]> = [
    ["empty object", {}],
    ["description and path", { description: "a project", path: "~/a" }],
    ["wrong field types", { description: 5, path: 7 }],
    ["harvest true", { harvest: true }],
    ["harvest false", { harvest: false }],
    ["harvest note trims", { harvest: { note: "  tracked  " } }],
    ["harvest note blank", { harvest: { note: "  " } }],
    ["harvest note wrong type", { harvest: { note: 4 } }],
    ["harvest unknown key", { harvest: { note: "x", extra: 1 } }],
    ["harvest wrong type", { harvest: "yes" }],
    ["instructions not array", { instructions: "a.md" }],
    ["instructions string list", { instructions: ["a.md", "b.md"] }],
    [
      "instructions mixed invalid and duplicate entries",
      {
        instructions: [
          "",
          "  ",
          5,
          null,
          {},
          { path: "  " },
          { path: "a.md", subagents: true },
          { path: "a.md" },
          { path: "b.md", subagents: "yes" },
          { path: "c.md", extra: 1 },
        ],
      },
    ],
    ["unknown top-level key", { descripton: "typo" }],
  ];

  for (const [name, raw] of parityCases) {
    test(`matches parseProjectMeta for ${name}`, () => {
      expect(parseMetaText(JSON.stringify(raw), META_PATH)).toEqual(parseProjectMeta(raw, META_PATH));
    });
  }
});

describe("parseNotesDir", () => {
  test("returns a non-empty string notesDir", () => {
    expect(parseNotesDir('{"notesDir":"/notes","other":1}')).toBe("/notes");
  });

  test("returns null for invalid JSON or a non-object top level", () => {
    expect(parseNotesDir("{oops")).toBeNull();
    expect(parseNotesDir("[]")).toBeNull();
    expect(parseNotesDir("null")).toBeNull();
  });

  test("returns null for a missing, non-string or empty notesDir", () => {
    expect(parseNotesDir("{}")).toBeNull();
    expect(parseNotesDir('{"notesDir":4}')).toBeNull();
    expect(parseNotesDir('{"notesDir":"   "}')).toBeNull();
  });
});

describe("joinPath", () => {
  test("joins segments and strips a trailing slash on the base", () => {
    expect(joinPath("/notes/", "foo", "meta.json")).toBe("/notes/foo/meta.json");
  });

  test("joining onto root keeps the leading slash", () => {
    expect(joinPath("/", "foo")).toBe("/foo");
  });
});

describe("folderOpener", () => {
  test("macOS opens with open", () => {
    expect(folderOpener("macos", "/notes/foo")).toEqual({ command: "open", args: ["/notes/foo"] });
  });

  test("Windows opens with explorer", () => {
    expect(folderOpener("windows", "/notes/foo")).toEqual({ command: "explorer", args: ["/notes/foo"] });
  });

  test("Linux and an unknown platform open with xdg-open", () => {
    expect(folderOpener("linux", "/notes/foo")).toEqual({ command: "xdg-open", args: ["/notes/foo"] });
    expect(folderOpener(null, "/notes/foo")).toEqual({ command: "xdg-open", args: ["/notes/foo"] });
  });
});

describe("projectNotice", () => {
  test("no dir wins over every other state", () => {
    expect(projectNotice({ dir: null, name: "acme", error: "boom", loading: true })).toBe("No active folder");
    expect(projectNotice({})).toBe("No active folder");
  });

  test("error wins over loading", () => {
    expect(projectNotice({ dir: "/notes/acme", name: "acme", error: "boom", loading: true })).toBe(
      "Could not read journal: boom",
    );
  });

  test("loading shows the loading notice", () => {
    expect(projectNotice({ dir: "/notes/acme", name: "acme", loading: true })).toBe("Loading journal…");
  });

  test("a loaded dir without files names the missing journal", () => {
    expect(projectNotice({ dir: "/notes/acme", name: "acme" })).toBe("No journal for acme");
  });
});

describe("errorMessage", () => {
  test("strips a leading Error: prefix", () => {
    expect(errorMessage(new Error("cannot list /notes/missing"))).toBe("cannot list /notes/missing");
    expect(errorMessage("Error:EACCES")).toBe("EACCES");
  });

  test("keeps plain messages and stringifies other values", () => {
    expect(errorMessage("disk full")).toBe("disk full");
    expect(errorMessage(42)).toBe("42");
  });

  test("errorNotice prefixes the cleaned error", () => {
    expect(errorNotice("cannot list /notes")).toBe("Could not read journal: cannot list /notes");
  });
});

describe("showsNotesErrorLine", () => {
  test("shows nothing without a notes error", () => {
    expect(showsNotesErrorLine({ notesLoaded: true, exists: true })).toBe(false);
  });

  test("hides the line when the missing-project notice already shows notesError", () => {
    expect(
      showsNotesErrorLine({ notesLoaded: true, exists: false, error: null, notesError: "cannot list /notes" }),
    ).toBe(false);
  });

  test("shows the line while a project is loaded or a reload error is set", () => {
    expect(showsNotesErrorLine({ notesLoaded: true, exists: true, notesError: "cannot list /notes" })).toBe(true);
    expect(
      showsNotesErrorLine({ notesLoaded: true, exists: false, error: "boom", notesError: "cannot list /notes" }),
    ).toBe(true);
  });

  test("shows the line before notes are loaded", () => {
    expect(showsNotesErrorLine({ notesLoaded: false, exists: false, notesError: "cannot list /notes" })).toBe(true);
  });
});

describe("isMissingError", () => {
  test("recognizes ENOENT on an error code or message", () => {
    expect(isMissingError({ code: "ENOENT" })).toBe(true);
    expect(isMissingError(new Error("ENOENT: no such file"))).toBe(true);
  });

  test("recognizes Herdr fs not-found messages", () => {
    expect(isMissingError(new Error("cannot list /notes/acme: No such file or directory (os error 2)"))).toBe(true);
    expect(isMissingError("cannot list /notes/acme: no such file or directory (os error 2)")).toBe(true);
    expect(isMissingError("No such file or directory")).toBe(true);
    expect(isMissingError("no such file or directory")).toBe(true);
    expect(isMissingError("os error 2")).toBe(true);
  });

  test("recognizes ENOTDIR messages as non-directory paths", () => {
    expect(isNotDirectoryError({ code: "ENOTDIR" })).toBe(true);
    expect(isNotDirectoryError(new Error("herdr.readTextFile: Not a directory"))).toBe(true);
    expect(isNotDirectoryError("not a directory (os error 20)")).toBe(true);
    expect(isNotDirectoryError(new Error("Permission denied (os error 13)"))).toBe(false);
    expect(isNotDirectoryError("No such file or directory (os error 2)")).toBe(false);
    expect(isNotDirectoryError("os error 200")).toBe(false);
    expect(isNotDirectoryError(null)).toBe(false);
  });

  test("returns false for other errors and non-errors", () => {
    expect(isMissingError({ code: "EACCES" })).toBe(false);
    expect(isMissingError(new Error("Permission denied (os error 13)"))).toBe(false);
    expect(isMissingError(new Error("disk full"))).toBe(false);
    expect(isMissingError("Not a directory (os error 20)")).toBe(false);
    expect(isMissingError(null)).toBe(false);
    expect(isMissingError(undefined)).toBe(false);
  });
});

describe("entryError", () => {
  test("a failed read reports the read error", () => {
    expect(entryError({ text: null, failed: true })).toBe("Cannot read this entry.");
  });

  test("a missing file reports that the entry is gone", () => {
    expect(entryError({ text: null, failed: false })).toBe("This entry is no longer available.");
  });

  test("a read entry has no error", () => {
    expect(entryError({ text: "# entry", failed: false })).toBeNull();
  });
});
