import type { ParsedMeta } from "./core.js";

export interface WatchPromise extends Promise<string[]> {
  cancel(): void;
}

export interface WatchHandle {
  root: string;
  pending: WatchPromise | null;
}

export interface JournalContext {
  key: string;
  dir: string | null;
  watch: WatchHandle | null;
  reloadSeq: number;
  entrySeq: number;
}

export interface JournalHost {
  spawn(fn: (cx: JournalHost) => Promise<unknown>): unknown;
  notify(): void;
  sleep(ms?: number): Promise<void>;
  timer: { after(ms: number, fn: (cx: JournalHost) => void): unknown };
}

export interface JournalIO {
  notes: string;
  homeDir: string;
  readdir(dir: string): Promise<string[]>;
  readText(path: string): Promise<string | null>;
  watchFolder(root: string): WatchPromise;
}

export class JournalStore {
  context: JournalContext | null;
  notes: string;
  homeDir: string;
  notesLoaded: boolean;
  notesError: string | null;
  projects: Set<string>;
  targets: Array<{ name: string; path: string }>;
  loading: boolean;
  exists: boolean;
  error: string | null;
  meta: ParsedMeta;
  todoText: string | null;
  entries: string[];
  entry: string | null;
  entryText: string | null;
  entryError: string | null;
  constructor(io: JournalIO);
  scanNotes(): Promise<void>;
  resetContent(loading: boolean): void;
  ensure(cwd: string | null, cx: JournalHost): void;
  switchProject(key: string, dir: string | null, cx: JournalHost): void;
  reload(context: JournalContext, cx: JournalHost): void;
  openEntry(name: string, cx: JournalHost): void;
  closeEntry(cx: JournalHost): void;
  loadEntry(name: string, context: JournalContext, cx: JournalHost): void;
}
