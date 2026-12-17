import { describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents";
import {
  attemptOutcome,
  chainStreamWarning,
  childRetryPending,
  exitStopReason,
  failedChainMessage,
  failedRunMessage,
  failureReason,
  finalAnswerText,
  initialAttemptResult,
  liveTargetFor,
  mergeAttemptMessages,
  parallelFailureOutput,
  resolveAgentTargets,
  resolvedChainEntries,
  resultFailed,
  runPlannedAttempts,
  type SingleResult,
  streamErrorSuffix,
  withChainWarnings,
  withStreamWarning,
} from "./rpc";
import type { AttemptTarget } from "./target";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };

function result(overrides: Partial<SingleResult> & { messages: Message[] }): SingleResult {
  return { agent: "reviewer", agentSource: "user", task: "t", exitCode: 0, stderr: "", usage, ...overrides };
}

function assistant(...parts: Array<{ type: "text"; text: string } | { type: "thinking"; thinking: string }>): Message {
  return { role: "assistant", content: parts } as unknown as Message;
}

const toolResult = {
  role: "toolResult",
  toolCallId: "call_1",
  toolName: "bash",
  content: [{ type: "text", text: "ok" }],
  isError: false,
  timestamp: 0,
} as unknown as Message;

describe("finalAnswerText", () => {
  test("joins the last assistant message's own text parts", () => {
    const messages = [
      assistant({ type: "text", text: "earlier narration" }),
      assistant(
        { type: "thinking", thinking: "plan" },
        { type: "text", text: "the " },
        { type: "text", text: "answer" },
      ),
    ];
    expect(finalAnswerText(messages)).toBe("the answer");
  });

  test("a text-less stopping message is empty, not an earlier turn's text", () => {
    const messages = [
      assistant({ type: "text", text: "earlier narration" }),
      assistant({ type: "thinking", thinking: "plan" }),
    ];
    expect(finalAnswerText(messages)).toBe("");
  });

  test("a trailing tool result does not hide the answer", () => {
    // The handler appends a retrying run's tool results to the batch, so the
    // verdict has to read the newest assistant message, not the last element.
    const messages = [assistant({ type: "text", text: "findings" }), toolResult];
    expect(finalAnswerText(messages)).toBe("findings");
    const r = result({ stopReason: "error", errorMessage: "Network connection lost.", messages });
    expect(resultFailed(r)).toBe(false);
    expect(attemptOutcome(r).outputEmpty).toBe(false);
  });
});

describe("failure formatting", () => {
  const startupWarning = 'Warning: No models match pattern "llama.cpp/foo:bar"\n';

  test("a user abort names the user, not the child's startup stderr", () => {
    const aborted = result({
      stopReason: "aborted",
      exitCode: 0,
      attempts: 3,
      stderr: startupWarning,
      messages: [],
    });
    expect(failureReason(aborted)).toBe("aborted by the user");
    expect(failedRunMessage(aborted)).toBe("Agent run aborted by the user (after 3 attempts): no report was produced");
    expect(failedChainMessage(aborted, 2, "reviewer")).toBe(
      "Chain stopped at step 2 (reviewer): aborted by the user (after 3 attempts)",
    );
    expect(parallelFailureOutput(aborted)).toBe("aborted by the user");
  });

  test("an abort mid-run keeps the text produced so far", () => {
    const aborted = result({
      stopReason: "aborted",
      exitCode: 0,
      stderr: startupWarning,
      messages: [assistant({ type: "text", text: "partial findings" })],
    });
    expect(failureReason(aborted)).toBe("aborted by the user: partial findings");
    expect(failedRunMessage(aborted)).toBe("Agent run aborted by the user: partial findings");
    expect(failedChainMessage(aborted, 1, "worker")).toBe(
      "Chain stopped at step 1 (worker): aborted by the user: partial findings",
    );
    expect(parallelFailureOutput(aborted)).toBe("aborted by the user: partial findings");
  });

  test("other failures keep the child's error or stderr", () => {
    const errored = result({
      stopReason: "error",
      exitCode: 1,
      attempts: 2,
      errorMessage: "provider blew up",
      messages: [],
    });
    expect(failureReason(errored)).toBe("provider blew up");
    expect(failedRunMessage(errored)).toBe("Agent error: provider blew up (after 2 attempts)");
    expect(failedChainMessage(errored, 1, "reviewer")).toBe(
      "Chain stopped at step 1 (reviewer): provider blew up (after 2 attempts)",
    );
    const unknown = result({ exitCode: 1, stderr: 'Unknown agent: "typo".', messages: [] });
    expect(failureReason(unknown)).toBe('Unknown agent: "typo".');
    expect(failedRunMessage(unknown)).toBe('Agent failed: Unknown agent: "typo".');
    const silent = result({ stopReason: "error", exitCode: 0, messages: [] });
    expect(failureReason(silent)).toBe("(no output)");
    expect(failureReason(silent, "kept progress")).toBe("kept progress");
  });

  test("a parallel entry prefers its text over the error", () => {
    const withText = result({
      stopReason: "error",
      exitCode: 1,
      errorMessage: "provider blew up",
      messages: [assistant({ type: "text", text: "partial work" })],
    });
    expect(parallelFailureOutput(withText)).toBe("partial work");
    const errorOnly = result({ stopReason: "error", exitCode: 1, errorMessage: "only error", messages: [] });
    expect(parallelFailureOutput(errorOnly)).toBe("only error");
    const empty = result({ stopReason: "error", exitCode: 1, stderr: startupWarning, messages: [] });
    expect(parallelFailureOutput(empty)).toBe(startupWarning);
  });
});

describe("attemptOutcome", () => {
  test("empty output only when the stopping message has no text", () => {
    const narrated = result({
      stopReason: "stop",
      messages: [
        assistant({ type: "text", text: "earlier narration" }),
        assistant({ type: "thinking", thinking: "plan" }),
      ],
    });
    expect(attemptOutcome(narrated).outputEmpty).toBe(true);
    const answered = result({ stopReason: "stop", messages: [assistant({ type: "text", text: "findings" })] });
    expect(attemptOutcome(answered).outputEmpty).toBe(false);
  });

  test("carries stopReason, exitCode and messageCount through", () => {
    const r = result({ stopReason: "stop", exitCode: 0, messages: [assistant({ type: "text", text: "ok" })] });
    const outcome = attemptOutcome(r);
    expect(outcome.stopReason).toBe("stop");
    expect(outcome.exitCode).toBe(0);
    expect(outcome.messageCount).toBe(1);
  });
});

describe("resultFailed", () => {
  test("a natural stop with an answer is success", () => {
    const r = result({ stopReason: "stop", messages: [assistant({ type: "text", text: "findings" })] });
    expect(resultFailed(r)).toBe(false);
  });

  test("a silent natural stop is failure", () => {
    const r = result({ stopReason: "stop", messages: [assistant({ type: "thinking", thinking: "plan" })] });
    expect(resultFailed(r)).toBe(true);
  });

  test("an empty errored stop and a turn-budget stop are failure, running is not", () => {
    expect(resultFailed(result({ stopReason: "error", messages: [] }))).toBe(true);
    expect(resultFailed(result({ stopReason: "max_turns_exceeded", messages: [] }))).toBe(true);
    expect(resultFailed(result({ exitCode: -1, messages: [] }))).toBe(false);
  });

  test("an error after the answer arrived is delivered, not failed", () => {
    const r = result({
      stopReason: "error",
      errorMessage: "Network connection lost.",
      messages: [assistant({ type: "text", text: "## Findings" })],
    });
    expect(resultFailed(r)).toBe(false);
  });

  test("an abort mid-run is a failure even with text written", () => {
    const r = result({ stopReason: "aborted", messages: [assistant({ type: "text", text: "so far" })] });
    expect(resultFailed(r)).toBe(true);
  });
});

describe("streamErrorSuffix", () => {
  test("names the stream error on a delivered answer", () => {
    const r = result({
      stopReason: "error",
      errorMessage: "Network connection lost.",
      messages: [assistant({ type: "text", text: "findings" })],
    });
    expect(streamErrorSuffix(r)).toContain("stream ended early: Network connection lost.");
  });

  test("is empty for a clean run, a failed run, or a non-error stop", () => {
    const clean = result({ stopReason: "stop", messages: [assistant({ type: "text", text: "findings" })] });
    expect(streamErrorSuffix(clean)).toBe("");
    const failed = result({ stopReason: "error", errorMessage: "boom", messages: [] });
    expect(streamErrorSuffix(failed)).toBe("");
    const aborted = result({
      stopReason: "aborted",
      errorMessage: "aborted",
      messages: [assistant({ type: "text", text: "findings" })],
    });
    expect(streamErrorSuffix(aborted)).toBe("");
  });

  test("an error without the provider's words still warns", () => {
    const r = result({ stopReason: "error", messages: [assistant({ type: "text", text: "findings" })] });
    expect(streamErrorSuffix(r)).toContain("the provider reported an error");
  });
});

describe("mergeAttemptMessages", () => {
  const answered = assistant({ type: "text", text: "findings" });
  const emptyError = assistant({ type: "thinking", thinking: "plan" });

  test("a later attempt that produced an answer wins", () => {
    expect(mergeAttemptMessages([emptyError], [answered])).toEqual([answered]);
  });

  test("a retry that produced no answer does not wipe the earlier answer", () => {
    expect(mergeAttemptMessages([answered], [emptyError])).toEqual([answered]);
    expect(mergeAttemptMessages([answered], [])).toEqual([answered]);
  });

  test("an answer followed by a tool result still counts as the earlier answer", () => {
    // The handler records the retrying run's tool results as they arrive, so the
    // answer is not the last element of the batch it must be compared against.
    expect(mergeAttemptMessages([answered, toolResult], [emptyError])).toEqual([answered, toolResult]);
  });

  test("with no answer either side, the latest batch carries the newer error", () => {
    const newer = assistant({ type: "thinking", thinking: "still nothing" });
    expect(mergeAttemptMessages([emptyError], [newer])).toEqual([newer]);
  });
});

describe("chainStreamWarning", () => {
  test("is empty when every step completed", () => {
    const steps = [
      result({ stopReason: "stop", messages: [assistant({ type: "text", text: "one" })] }),
      result({ stopReason: "stop", messages: [assistant({ type: "text", text: "two" })] }),
    ];
    expect(chainStreamWarning(steps)).toBe("");
  });

  test("names each cut handoff by its step number", () => {
    const steps = [
      result({ stopReason: "stop", messages: [assistant({ type: "text", text: "one" })] }),
      result({
        stopReason: "error",
        errorMessage: "Network connection lost.",
        messages: [assistant({ type: "text", text: "two" })],
      }),
      result({ stopReason: "stop", messages: [assistant({ type: "text", text: "three" })] }),
      result({ stopReason: "error", errorMessage: "gone", messages: [] }),
    ];
    const warning = chainStreamWarning(steps);
    expect(warning).toContain("[step 2 (reviewer) stream ended early: Network connection lost.]");
    // A step with no answer is a failed run, which the chain stops on — not a cut handoff.
    expect(warning).not.toContain("step 4");
    expect(warning.split("\n")).toHaveLength(1);
  });
});

describe("withStreamWarning / withChainWarnings", () => {
  const cut = result({
    stopReason: "error",
    errorMessage: "Network connection lost.",
    messages: [assistant({ type: "text", text: "two" })],
  });
  const clean = result({ stopReason: "stop", messages: [assistant({ type: "text", text: "one" })] });

  test("a clean result's text is left alone", () => {
    expect(withStreamWarning("answer", clean)).toBe("answer");
    expect(withChainWarnings("answer", [clean])).toBe("answer");
  });

  test("a cut answer carries the warning under it", () => {
    expect(withStreamWarning("answer", cut)).toContain("answer\n\n[stream ended early: Network connection lost.");
  });

  test("a halted chain names an earlier cut step under the stop line", () => {
    const stopped = result({ stopReason: "error", errorMessage: "boom", messages: [] });
    const text = withChainWarnings("Chain stopped at step 2 (reviewer): boom", [cut, stopped]);
    expect(text).toContain("Chain stopped at step 2 (reviewer): boom");
    expect(text).toContain("[step 1 (reviewer) stream ended early: Network connection lost.]");
    // The failing step's own error is the stop line, not a second warning.
    expect(text).not.toContain("step 2 (reviewer) stream ended early");
  });
});

describe("childRetryPending", () => {
  test("only an explicit true defers finalization", () => {
    expect(childRetryPending({ willRetry: true })).toBe(true);
    expect(childRetryPending({ willRetry: false })).toBe(false);
    // A child that does not report the field is finished, not retrying.
    expect(childRetryPending({})).toBe(false);
    // Truthiness would defer on a string; the RPC field is a boolean or absent.
    expect(childRetryPending({ willRetry: "true" })).toBe(false);
  });
});

describe("exitStopReason", () => {
  test("a user abort before agent_end marks the run aborted", () => {
    expect(exitStopReason(false, true, false, undefined)).toBe("aborted");
  });

  test("an abort after agent_end is cleanup, not the outcome", () => {
    expect(exitStopReason(false, true, true, "stop")).toBe("stop");
  });

  test("a turn-capped run reports max_turns_exceeded unless it genuinely stopped", () => {
    expect(exitStopReason(true, false, false, "stop")).toBe("stop");
    expect(exitStopReason(true, true, true, undefined)).toBe("max_turns_exceeded");
  });

  test("a natural close keeps the run's own stop reason", () => {
    expect(exitStopReason(false, false, false, "stop")).toBe("stop");
    expect(exitStopReason(false, false, false, undefined)).toBeUndefined();
  });
});

describe("resolveAgentTargets", () => {
  // Only a pinned-model agent is exercised here: the role path reads roles.json from
  // disk and resolves auth through the real registry, which a unit test cannot pin.
  const pinned = (model: string, thinking?: string): AgentConfig => ({
    name: "pinned",
    description: "One model",
    model,
    thinking,
    source: "user",
    filePath: "/fake/pinned.md",
    systemPrompt: "",
  });

  function ctx(registry: { found?: boolean; authed?: boolean }): ExtensionContext {
    return {
      modelRegistry: {
        find: () => (registry.found === false ? undefined : { provider: "openrouter", id: "x/y" }),
        getApiKeyAndHeaders: async () =>
          registry.authed === false ? { ok: false } : { ok: true, apiKey: "k", headers: undefined },
      },
    } as unknown as ExtensionContext;
  }

  test("a catalogued, authenticated pinned model becomes the single target", async () => {
    const result = await resolveAgentTargets(pinned("openrouter/x/y", "high"), ctx({}));
    expect(result.error).toBeUndefined();
    expect(result.targets).toEqual([{ ref: "openrouter/x/y", thinking: "high", autoPick: false }]);
  });

  test("a ref the catalog does not carry is a config error, not a spawn", async () => {
    const result = await resolveAgentTargets(pinned("openrouter/x/y"), ctx({ found: false }));
    expect(result.targets).toEqual([]);
    expect(result.error).toContain("not in the model catalog");
    expect(result.error).toContain("openrouter/x/y");
  });

  test("a ref with no provider is rejected the same way", async () => {
    const result = await resolveAgentTargets(pinned("x-y"), ctx({}));
    expect(result.error).toContain("not in the model catalog");
  });

  test("an unauthenticated provider is named rather than left to the child", async () => {
    const result = await resolveAgentTargets(pinned("openrouter/x/y"), ctx({ authed: false }));
    expect(result.targets).toEqual([]);
    expect(result.error).toContain('provider "openrouter" has no credentials');
  });
});

describe("resolvedChainEntries", () => {
  test("carries each resolved model's thinking and per-entry autoPick override", () => {
    expect(
      resolvedChainEntries([
        { model: { provider: "local", id: "one" }, thinking: "high", entry: { autoPick: false } },
        { model: { provider: "local", id: "two" }, thinking: "off" },
        { model: { provider: "local", id: "three" }, thinking: "low", entry: { autoPick: true } },
      ]),
    ).toEqual([
      { ref: "local/one", thinking: "high", autoPick: false },
      { ref: "local/two", thinking: "off" },
      { ref: "local/three", thinking: "low", autoPick: true },
    ]);
  });

  test("a malformed stored autoPick reads as unset", () => {
    expect(
      resolvedChainEntries([
        { model: { provider: "local", id: "str" }, entry: { autoPick: "false" } },
        { model: { provider: "local", id: "num" }, entry: { autoPick: 1 } },
        { model: { provider: "local", id: "nil" }, entry: { autoPick: null } },
      ]),
    ).toEqual([
      { ref: "local/str", thinking: undefined },
      { ref: "local/num", thinking: undefined },
      { ref: "local/nil", thinking: undefined },
    ]);
  });
});

describe("attempt result and live target", () => {
  const target: AttemptTarget = {
    ref: "gateway/acme/model-a",
    thinking: "high",
    route: { source: "gateway", provider: "Acme Host", pin: "acme/fp8" },
  };

  test("initial result and live target carry the resolved route", () => {
    expect(
      initialAttemptResult({
        agent: "researcher",
        source: "user",
        task: "t",
        role: "subagent",
        model: target.ref,
        target,
        step: 2,
      }),
    ).toMatchObject({ role: "subagent", model: target.ref, thinking: "high", route: target.route, step: 2 });
    expect(liveTargetFor("researcher", "user", "subagent", target.ref, target)).toEqual({
      agent: "researcher",
      source: "user",
      role: "subagent",
      model: target.ref,
      thinking: "high",
      route: target.route,
    });
  });
});

describe("runPlannedAttempts", () => {
  const failed = () => result({ stopReason: "error", exitCode: 1, messages: [] });
  const succeeded = () =>
    result({ stopReason: "stop", exitCode: 0, messages: [assistant({ type: "text", text: "ok" })] });
  const ctx = {} as ExtensionContext;
  const routed = (ref: string, provider: string): AttemptTarget => ({
    ref,
    route: { source: "gateway", provider },
  });

  test("adds a failed route key, re-resolves the next attempt with it, and stops on success", async () => {
    const plan: AttemptTarget[] = [{ ref: "gateway/acme/first" }, { ref: "gateway/acme/first" }];
    const initial = [routed("gateway/acme/first", "First"), routed("gateway/acme/first", "First")];
    const seen: Array<AttemptTarget | undefined> = [];
    const retried: string[][] = [];
    const events: Array<{ failed: string | null; next: string | null }> = [];
    const outcome = await runPlannedAttempts(plan, initial, ctx, {
      runAttempt: async (target) => {
        seen.push(target);
        return seen.length === 1 ? failed() : succeeded();
      },
      retryTarget: async (_raw, _initial, failedRoutes) => {
        retried.push([...failedRoutes]);
        return routed("gateway/acme/second", "Second");
      },
      onRetry: (event) => events.push({ failed: event.failed, next: event.next }),
    });
    expect(outcome?.attempts).toBe(2);
    expect(retried).toEqual([["gateway|gateway/acme/first|"]]);
    expect(seen[1]?.ref).toBe("gateway/acme/second");
    expect(events).toEqual([{ failed: "gateway/acme/first", next: "gateway/acme/first" }]);
  });

  test("stops on a non-retryable result without resolving another target", async () => {
    let retried = false;
    const outcome = await runPlannedAttempts(
      [{ ref: "a/one" }, { ref: "a/two" }],
      [{ ref: "a/one" }, { ref: "a/two" }],
      ctx,
      {
        runAttempt: async () => succeeded(),
        retryTarget: async () => {
          retried = true;
          return { ref: "a/other" };
        },
      },
    );
    expect(outcome?.attempts).toBe(1);
    expect(retried).toBe(false);
  });

  test("a literal failed target adds no failed route key", async () => {
    const retried: string[][] = [];
    await runPlannedAttempts([{ ref: "a/one" }, { ref: "a/two" }], [{ ref: "a/one" }, { ref: "a/two" }], ctx, {
      runAttempt: async (target) => (target?.ref === "a/one" ? failed() : succeeded()),
      retryTarget: async (_raw, initial, failedRoutes) => {
        retried.push([...failedRoutes]);
        return initial ?? { ref: "a/two" };
      },
    });
    expect(retried).toEqual([[]]);
  });
});
