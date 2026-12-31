// Rclone filter rules for one target. The rules are the definition of what a
// target mirrors: `run` passes the file to `rclone sync` together with
// --delete-excluded, so adding a rule here also deletes the matching files
// from the destination.

export interface RepoIgnores {
  /** Repository directory relative to the target root, "" for the root itself. */
  repo: string;
  /** Paths from `git ls-files --ignored --others --exclude-standard --directory`. */
  entries: string[];
}

export interface FilterStats {
  include: number;
  exclude: number;
  gitignore: number;
  user: number;
  slice: number;
  repos: number;
}

export interface FilterResult {
  lines: string[];
  errors: string[];
  stats: FilterStats;
}

/** Escape the glob characters rclone would otherwise read as wildcards. */
export function escapeGlob(path: string): string {
  return path.replace(/[\\*?[\]{}]/g, (char) => `\\${char}`);
}

function normalizeSlashes(path: string): string {
  return path.split("\\").join("/");
}

function segmentError(parts: string[]): string | undefined {
  if (parts.includes("..") || parts.includes(".")) return "a relative path segment";
  if (parts.some((part) => !part)) return "an empty path segment";
  return undefined;
}

/**
 * Map a `~/.config/raccache/ignore` line onto a rule for `dest`.
 *
 * Lines are paths under $HOME, so a single file can describe every target:
 * `dev/reference/**` becomes `- /reference/**` for the target whose dest is
 * `dev` and is ignored by the others. Globs are allowed and pass through.
 */
function userRule(line: string, dest: string): { rule?: string; error?: string } {
  const trailingSlash = normalizeSlashes(line).endsWith("/");
  const path = normalizeSlashes(line).replace(/\/+$/, "").replace(/^~?\//, "");
  if (!path) return {};
  if (path !== dest && !path.startsWith(`${dest}/`)) return {};
  const rest = path.slice(dest.length).replace(/^\//, "");
  if (!rest) return { error: `'${line}' would exclude the whole '${dest}' target` };
  const segment = segmentError(rest.split("/"));
  if (segment) return { error: `'${line}' has ${segment}` };
  // A path made only of glob syntax (`*`, `**`, `?`, brackets, braces) matches
  // every entry at some level, and with --delete-excluded that empties part of
  // the destination instead of failing the run: require one literal character.
  if (!/[A-Za-z0-9_.-]/.test(rest)) {
    return { error: `'${line}' would exclude the whole '${dest}' target` };
  }
  return { rule: `- /${rest}${trailingSlash ? "/" : ""}` };
}

/** The path a `--path` entry names: no leading slash, no trailing slash, no `./`. */
export function slicePath(entry: string): string {
  return normalizeSlashes(entry).trim().replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * A `--path` entry as an rclone rule. Slices are emitted after the target's own
 * rules, so what those exclude stays excluded; a trailing slash means the subtree.
 */
export function sliceRule(entry: string): { rule?: string; error?: string } {
  const subtree = normalizeSlashes(entry).trim().replace(/^\.\//, "").endsWith("/");
  const path = slicePath(entry);
  if (!path) return { error: `--path '${entry}' is empty` };
  const segment = segmentError(path.split("/"));
  if (segment === "a relative path segment") {
    return { error: `--path '${entry}' has a relative path segment` };
  }
  return { rule: `+ /${path}${subtree ? "/**" : ""}` };
}

type RuleKind = keyof FilterStats;

interface RuleSink {
  lines: string[];
  stats: FilterStats;
  push: (rule: string, kind: RuleKind) => void;
}

function createRuleSink(repoCount: number): RuleSink {
  const lines: string[] = [];
  const seen = new Set<string>();
  const stats: FilterStats = { include: 0, exclude: 0, gitignore: 0, user: 0, slice: 0, repos: repoCount };
  const push = (rule: string, kind: RuleKind): void => {
    if (seen.has(rule)) return;
    seen.add(rule);
    lines.push(rule);
    stats[kind]++;
  };
  return { lines, stats, push };
}

function addRepoIgnores(repoIgnores: RepoIgnores[], push: RuleSink["push"]): void {
  for (const { repo, entries } of repoIgnores) {
    const prefix = repo ? `${escapeGlob(normalizeSlashes(repo))}/` : "";
    for (const entry of entries) {
      const path = normalizeSlashes(entry);
      if (!path) continue;
      push(`- /${prefix}${escapeGlob(path)}`, "gitignore");
    }
  }
}

function addUserIgnore(lines: string[], dest: string, sink: RuleSink, errors: string[]): void {
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const { rule, error } = userRule(trimmed, dest);
    if (error) errors.push(error);
    else if (rule) sink.push(rule, "user");
  }
}

function addSlice(slice: string[], sink: RuleSink, errors: string[]): void {
  for (const entry of slice) {
    const { rule, error } = sliceRule(entry);
    if (error) errors.push(error);
    else if (rule) sink.push(rule, "slice");
  }
  // Not an entry, so it must not count as one.
  if (slice.length > 0) sink.lines.push("- /**");
}

export function buildFilters(opts: {
  dest: string;
  include: string[];
  exclude: string[];
  repoIgnores?: RepoIgnores[];
  userIgnore: string[];
  /** `--path` entries: sync only these, everything else excluded. */
  slice?: string[];
}): FilterResult {
  const repoIgnores = opts.repoIgnores ?? [];
  const errors: string[] = [];
  const sink = createRuleSink(repoIgnores.length);

  // Exceptions first: the first match wins, and everything unmatched is kept.
  for (const pattern of opts.include) sink.push(`+ ${pattern}`, "include");
  for (const pattern of opts.exclude) sink.push(`- ${pattern}`, "exclude");
  addRepoIgnores(repoIgnores, sink.push);
  addUserIgnore(opts.userIgnore, opts.dest, sink, errors);

  // A slice restricts the pass to these paths. It sits after the target's own
  // rules, so what those exclude stays excluded inside it, and the catch-all closes
  // the list so nothing outside it is listed. A sliced sync must not pass
  // --delete-excluded: the excluded rest would then be deleted at the destination.
  addSlice(opts.slice ?? [], sink, errors);

  return { lines: sink.lines, errors, stats: sink.stats };
}

/** The generated filter file: a header, then one rule per line. */
export function renderFilter(dest: string, lines: string[]): string {
  return [`# raccache filters for '${dest}' — generated, edits are overwritten`, ...lines, ""].join("\n");
}
