export interface ProjectMeta {
  description?: string;
  path?: string;
  harvest?: { note?: string };
  instructions: Array<{ path: string; subagents: boolean }>;
}

export interface ParsedMeta {
  meta: ProjectMeta;
  problems: string[];
}

export function joinPath(...parts: string[]): string;
export function journalDirFor(notesDir: string, cwd: string, targets?: Array<{ name: string; path: string }>): string;
export function expandHome(path: string, homeDir: string): string;
export function listJournalEntries(filenames: string[]): string[];
export function emptyParsedMeta(): ParsedMeta;
export function parseMetaText(text: string, metaPath?: string): ParsedMeta;
export function parseNotesDir(text: string): string | null;
export function folderOpener(platform: string | null | undefined, path: string): { command: string; args: string[] };
export function projectNotice(state: {
  dir?: string | null;
  name?: string | null;
  error?: string | null;
  loading?: boolean;
}): string;
export function errorMessage(error: unknown): string;
export function errorNotice(error: string): string;
export function showsNotesErrorLine(state: {
  notesLoaded: boolean;
  exists: boolean;
  error?: string | null;
  notesError?: string | null;
}): boolean;
export function isMissingError(error: unknown): boolean;
export function isNotDirectoryError(error: unknown): boolean;
export function entryError(result: { text: string | null; failed: boolean }): string | null;
