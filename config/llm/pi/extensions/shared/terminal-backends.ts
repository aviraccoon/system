/**
 * Registered terminal backends. Adding a terminal manager means importing its
 * backend in this list; callers ask activeTerminalBackend() instead of naming one.
 */
import { hcBackend } from "./hc-backend";
import { selectTerminalBackend, type TerminalBackend } from "./terminal-backend";

const terminalBackends: readonly TerminalBackend[] = [hcBackend];

export function activeTerminalBackend(env: NodeJS.ProcessEnv = process.env): TerminalBackend | null {
  return selectTerminalBackend(env, terminalBackends);
}
