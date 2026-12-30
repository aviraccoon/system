/**
 * A terminal backend launches a command in a new terminal owned by the terminal
 * manager the agent runs in. Nothing here names a manager; backends supply
 * detection and launch, and terminal-backends.ts registers them.
 */
export interface TerminalLaunchRequest {
  /** Short terminal label: lowercase letters, digits, - and _, at most 32 chars. */
  label: string;
  cwd: string;
  command: string;
  args: string[];
}

export interface TerminalLaunchResult {
  terminal?: string;
  /** Best-effort teardown when setup fails after the terminal exists. */
  kill?: () => void;
}

export interface TerminalBackend {
  readonly name: string;
  detect(env: NodeJS.ProcessEnv): boolean;
  launch(request: TerminalLaunchRequest, signal?: AbortSignal): Promise<TerminalLaunchResult>;
}

/**
 * PI_TERMINAL_BACKEND picks the backend: unset auto-detects, "off"/"0"/"direct"/
 * "none" forces no backend, or a backend name forces that backend. Unknown names
 * are an error so a typo does not silently hide terminal visibility.
 */
export function selectTerminalBackend(
  env: NodeJS.ProcessEnv,
  backends: readonly TerminalBackend[],
): TerminalBackend | null {
  const wanted = (env.PI_TERMINAL_BACKEND ?? "").trim().toLowerCase();
  if (wanted === "0" || wanted === "off" || wanted === "direct" || wanted === "none") return null;
  if (wanted) {
    const named = backends.find((backend) => backend.name === wanted);
    if (!named) {
      const available = backends.map((backend) => backend.name).join(", ") || "none";
      throw new Error(`Unknown PI_TERMINAL_BACKEND backend "${wanted}" (available: ${available})`);
    }
    return named;
  }
  return backends.find((backend) => backend.detect(env)) ?? null;
}
