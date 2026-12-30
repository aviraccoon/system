// Pure journal lookups for the Herdr journal mod; no Herdr or GPUI imports so tests can load it.
// The meta.json schema mirrors config/llm/pi/extensions/shared/project-meta.ts and journal-context.ts;
// config/herdr/tests/journal-core.test.ts pins parity with those owners.

const JOURNAL_FILE_RE = /^\d{4}-\d{2}-\d{2}-\d{2}-.+\.md$/;
const KNOWN_KEYS = new Set(["description", "path", "harvest", "instructions"]);
const KNOWN_HARVEST_KEYS = new Set(["note"]);
const KNOWN_ENTRY_KEYS = new Set(["path", "subagents"]);

/**
 * @typedef {{ description?: string, path?: string, harvest?: { note?: string }, instructions: Array<{ path: string, subagents: boolean }> }} Meta
 * @typedef {{ meta: Meta, problems: string[] }} ParsedMeta
 */

/** @param {string} path @returns {string} */
function stripTrailingSlashes(path) {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

/** @param {string} path @returns {string} */
function baseName(path) {
  const clean = stripTrailingSlashes(path);
  const i = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return i >= 0 ? clean.slice(i + 1) : clean;
}

/** @param {string} path @returns {string} */
function dirName(path) {
  const clean = stripTrailingSlashes(path);
  const i = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (i < 0) return ".";
  return i === 0 ? "/" : clean.slice(0, i);
}

/** @param {...string} parts @returns {string} */
export function joinPath(...parts) {
  const [base, ...rest] = parts;
  const trimmed = base.replace(/[\\/]+$/, "");
  return [trimmed, ...rest].join("/");
}

/** @param {string} cwd @returns {string | null} */
function worktreeName(cwd) {
  let dir = cwd;
  while (dir !== dirName(dir)) {
    const name = baseName(dir);
    if (name.endsWith(".worktrees")) return name.slice(0, -".worktrees".length) || baseName(dirName(dir));
    dir = dirName(dir);
  }
  return null;
}

/** @param {string} path @returns {string} */
function normalizePath(path) {
  const slashed = path.replace(/\\/g, "/");
  return slashed.length > 1 ? slashed.replace(/\/+$/, "") : slashed;
}

/** @param {string} cwd @param {{ name: string, path: string }} target @returns {boolean} */
function insideTarget(cwd, target) {
  const current = normalizePath(cwd);
  const base = normalizePath(target.path);
  return current === base || current.startsWith(`${base}/`);
}

/** @param {string} cwd @param {Array<{ name: string, path: string }>} targets @returns {{ name: string, path: string } | null} */
function bestTarget(cwd, targets) {
  const matches = targets.filter((target) => insideTarget(cwd, target));
  return matches.sort((a, b) => normalizePath(b.path).length - normalizePath(a.path).length)[0] ?? null;
}

/** Notes dir for a cwd: worktree stem, then the longest meta.json path target containing cwd, then basename.
 * Same rule as journalDirFor in config/llm/pi/extensions/shared/journal-context.ts.
 * @param {string} notesDir @param {string} cwd @param {Array<{ name: string, path: string }>} [targets] @returns {string} */
export function journalDirFor(notesDir, cwd, targets = []) {
  const worktree = worktreeName(cwd);
  if (worktree) return joinPath(notesDir, worktree);
  const target = bestTarget(cwd, targets);
  if (target) return joinPath(notesDir, target.name);
  return joinPath(notesDir, baseName(cwd) || "root");
}

/** @param {string} path @returns {string | null} */
function homeRelative(path) {
  if (path === "~") return "";
  if (path.startsWith("~/")) return path.slice(2);
  if (path.startsWith("~\\")) return path.slice(2);
  return null;
}

/** Expand a leading ~ against the home dir; other paths pass through.
 * @param {string} path @param {string} homeDir @returns {string} */
export function expandHome(path, homeDir) {
  const rest = homeRelative(path);
  if (rest === null) return path;
  return rest === "" ? homeDir : joinPath(homeDir, rest.replace(/\\/g, "/"));
}

/** @param {string[]} filenames @returns {string[]} */
export function listJournalEntries(filenames) {
  return filenames.filter((name) => JOURNAL_FILE_RE.test(name)).sort().reverse();
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {Record<string, unknown>} value @param {Set<string>} known @returns {string[]} */
function unknownKeys(value, known) {
  return Object.keys(value).filter((key) => !known.has(key));
}

/** @returns {ParsedMeta} */
export function emptyParsedMeta() {
  return { meta: { instructions: [] }, problems: [] };
}

/** @param {Meta} meta @param {string} key @param {unknown} value @param {string} metaPath @param {string[]} problems */
function applyStringField(meta, key, value, metaPath, problems) {
  if (value === undefined) return;
  if (typeof value === "string") {
    meta[key] = value;
    return;
  }
  problems.push(`\`${key}\` in ${metaPath} must be a string, so it was ignored — fix the file.`);
}

/** @param {string} value @returns {string | undefined} */
function validNote(value) {
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** @param {unknown} note @param {string} metaPath @param {string[]} problems @returns {string | undefined} */
function readHarvestNote(note, metaPath, problems) {
  if (typeof note !== "string") {
    if (note !== undefined) {
      problems.push(`\`harvest.note\` in ${metaPath} must be a string, so the note was ignored — fix the file.`);
    }
    return undefined;
  }
  return validNote(note);
}

/** @param {Meta} meta @param {Record<string, unknown>} value @param {string} metaPath @param {string[]} problems */
function parseHarvestObject(meta, value, metaPath, problems) {
  for (const key of unknownKeys(value, KNOWN_HARVEST_KEYS)) {
    problems.push(`unknown key \`${key}\` in \`harvest\` in ${metaPath}, which was ignored — check the spelling.`);
  }
  meta.harvest = {};
  const note = readHarvestNote(value.note, metaPath, problems);
  if (note !== undefined) meta.harvest.note = note;
}

/** @param {Meta} meta @param {unknown} value @param {string} metaPath @param {string[]} problems */
function parseHarvestValue(meta, value, metaPath, problems) {
  if (value === false) return;
  if (!isPlainObject(value)) {
    problems.push(`\`harvest\` in ${metaPath} must be true or an object with a note, so the harvest policy was not injected — fix the file.`);
    return;
  }
  parseHarvestObject(meta, value, metaPath, problems);
}

/** @param {Meta} meta @param {unknown} value @param {string} metaPath @param {string[]} problems */
function applyHarvest(meta, value, metaPath, problems) {
  if (value === true) {
    meta.harvest = {};
    return;
  }
  if (value !== undefined) parseHarvestValue(meta, value, metaPath, problems);
}

/** @param {string[]} problems @param {number} index @param {string} metaPath @param {string} issue */
function instructionProblem(problems, index, metaPath, issue) {
  problems.push(`entry ${index + 1} of \`instructions\` in ${metaPath} ${issue} — fix the file.`);
}

/** @param {unknown} path @returns {path is string} */
function validInstructionPath(path) {
  return typeof path === "string" && path.trim() !== "";
}

/** @param {unknown} value @returns {boolean} */
function validSubagents(value) {
  return value === undefined || typeof value === "boolean";
}

/** @param {Record<string, unknown>} entry @param {number} index @param {string} metaPath @param {string[]} problems */
function reportUnknownEntryKeys(entry, index, metaPath, problems) {
  for (const key of unknownKeys(entry, KNOWN_ENTRY_KEYS)) {
    instructionProblem(problems, index, metaPath, `has an unknown key \`${key}\`, which was ignored`);
  }
}

/** @param {string} entry @param {number} index @param {string} metaPath @param {string[]} problems @returns {{ path: string, subagents: boolean } | null} */
function stringInstruction(entry, index, metaPath, problems) {
  if (entry.trim() === "") {
    instructionProblem(problems, index, metaPath, "is an empty string, so it was not loaded");
    return null;
  }
  return { path: entry, subagents: false };
}

/** @param {Record<string, unknown>} entry @param {number} index @param {string} metaPath @param {string[]} problems @returns {{ path: string, subagents: boolean } | null} */
function objectInstruction(entry, index, metaPath, problems) {
  const path = entry.path;
  if (!validInstructionPath(path)) {
    instructionProblem(problems, index, metaPath, "has no `path` string, so it was not loaded");
    return null;
  }
  if (!validSubagents(entry.subagents)) {
    instructionProblem(problems, index, metaPath, "has a `subagents` value that is not true or false, so it was not loaded");
    return null;
  }
  reportUnknownEntryKeys(entry, index, metaPath, problems);
  return { path, subagents: entry.subagents === true };
}

/** @param {unknown} entry @param {number} index @param {string} metaPath @param {string[]} problems @returns {{ path: string, subagents: boolean } | null} */
function parseInstructionEntry(entry, index, metaPath, problems) {
  if (typeof entry === "string") return stringInstruction(entry, index, metaPath, problems);
  if (!isPlainObject(entry)) {
    instructionProblem(problems, index, metaPath, "is neither a string nor an object with a path, so it was not loaded");
    return null;
  }
  return objectInstruction(entry, index, metaPath, problems);
}

/** @param {Meta} meta @param {{ path: string, subagents: boolean }} parsed */
function addInstruction(meta, parsed) {
  const existing = meta.instructions.find((candidate) => candidate.path === parsed.path);
  if (existing) {
    existing.subagents = existing.subagents || parsed.subagents;
    return;
  }
  meta.instructions.push(parsed);
}

/** @param {Meta} meta @param {unknown[]} entries @param {string} metaPath @param {string[]} problems */
function parseInstructionList(meta, entries, metaPath, problems) {
  for (const [index, entry] of entries.entries()) {
    const parsed = parseInstructionEntry(entry, index, metaPath, problems);
    if (parsed) addInstruction(meta, parsed);
  }
}

/** @param {Meta} meta @param {unknown} value @param {string} metaPath @param {string[]} problems */
function applyInstructions(meta, value, metaPath, problems) {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    problems.push(`\`instructions\` in ${metaPath} must be an array, so none were loaded — fix the file.`);
    return;
  }
  parseInstructionList(meta, value, metaPath, problems);
}

/** @param {Record<string, unknown>} raw @param {string} metaPath @returns {ParsedMeta} */
function parseMeta(raw, metaPath) {
  const problems = [];
  /** @type {Meta} */
  const meta = { instructions: [] };
  for (const key of unknownKeys(raw, KNOWN_KEYS)) {
    problems.push(`unknown key \`${key}\` in ${metaPath}, which was ignored — check the spelling.`);
  }
  applyStringField(meta, "description", raw.description, metaPath, problems);
  applyStringField(meta, "path", raw.path, metaPath, problems);
  applyHarvest(meta, raw.harvest, metaPath, problems);
  applyInstructions(meta, raw.instructions, metaPath, problems);
  return { meta, problems };
}

/** Description and every fault from a project's meta.json text.
 * @param {string} text @param {string} [metaPath] @returns {ParsedMeta} */
export function parseMetaText(text, metaPath = "meta.json") {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      ...emptyParsedMeta(),
      problems: [`${metaPath} could not be read as JSON, so no project settings were loaded — fix the file.`],
    };
  }
  if (!isPlainObject(raw)) {
    return {
      ...emptyParsedMeta(),
      problems: [`the top level of ${metaPath} must be an object, so no project settings were loaded — fix the file.`],
    };
  }
  return parseMeta(raw, metaPath);
}

/** notesDir from journal.json text, or null when it is missing or malformed.
 * @param {string} text @returns {string | null} */
export function parseNotesDir(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  if (typeof raw.notesDir !== "string" || raw.notesDir.trim() === "") return null;
  return raw.notesDir;
}

/** Command that opens a folder in the platform's file manager.
 * @param {string | null | undefined} platform @param {string} path @returns {{ command: string, args: string[] }} */
export function folderOpener(platform, path) {
  if (platform === "macos") return { command: "open", args: [path] };
  if (platform === "windows") return { command: "explorer", args: [path] };
  return { command: "xdg-open", args: [path] };
}

/** @param {string} error @returns {string} */
export function errorNotice(error) {
  return `Could not read journal: ${error}`;
}

/** Whether the notes-scan error needs its own line (the missing-project notice shows it when no project is loaded and no reload error is set).
 * @param {{ notesLoaded: boolean, exists: boolean, error?: string | null, notesError?: string | null }} state @returns {boolean} */
export function showsNotesErrorLine({ notesLoaded, exists, error, notesError }) {
  if (!notesError) return false;
  if (notesLoaded && !exists && !error) return false;
  return true;
}

/** Header notice for the panel state.
 * @param {{ dir?: string | null, name?: string | null, error?: string | null, loading?: boolean }} state @returns {string} */
export function projectNotice({ dir, name, error, loading }) {
  if (!dir) return "No active folder";
  if (error) return errorNotice(error);
  if (loading) return "Loading journal…";
  return `No journal for ${name}`;
}

/** @param {unknown} error @returns {string} */
export function errorMessage(error) {
  return String(error).replace(/^Error:\s*/, "");
}

/** @param {unknown} error @returns {unknown} */
function errorCode(error) {
  if (typeof error !== "object" || error === null) return undefined;
  return /** @type {{ code?: unknown }} */ (error).code;
}

const MISSING_PATTERNS = [/ENOENT/, /No such file/, /no such file/, /\bos error 2\b/];
const NOT_DIRECTORY_PATTERNS = [/ENOTDIR/, /Not a directory/, /not a directory/, /\bos error 20\b/];

/** @param {unknown} error @returns {boolean} */
export function isMissingError(error) {
  if (errorCode(error) === "ENOENT") return true;
  const text = String(error);
  return MISSING_PATTERNS.some((pattern) => pattern.test(text));
}

/** @param {unknown} error @returns {boolean} */
export function isNotDirectoryError(error) {
  if (errorCode(error) === "ENOTDIR") return true;
  const text = String(error);
  return NOT_DIRECTORY_PATTERNS.some((pattern) => pattern.test(text));
}

/** @param {{ text: string | null, failed: boolean }} result @returns {string | null} */
export function entryError(result) {
  if (result.failed) return "Cannot read this entry.";
  if (result.text === null) return "This entry is no longer available.";
  return null;
}
