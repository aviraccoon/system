---
description: Autonomous run — contract first, unit checkpoints, stop conditions
argument-hint: "<task> [commits:ask|unit|none]"
---
**Contract first.** First message, ≤5 lines: scope, done-condition (a check whose output proves completion, or the findings a hunt produces), out of scope, commit policy. Then start. No approval round-trip: the contract is the approval. Slice the work into units small enough that reverting one is cheap.

**Per unit:** implement → run the done-check, quote command + result → when a test cannot see the change, run the product (`live-verify` skill: instance from `~/notes/llm/<project>/.agents/verify/`, captured delta cited in the journal; a surface that will not start is skipped with its reason, and reading the code is not the check) → journal the unit (what changed, what verified it, resume point) → `reviewer` on the staged change — one dispatch per round with the fixes re-staged, code first, then prose the change adds, then the proposed message against it → commit per policy. The global Review loop governs; the run is autonomous, so each call left to judgment is journaled, not handed back for approval. `commits:none` skips the reviewer pass.

**Hunt unit:** a unit whose job is to find defects in the running product skips implement, done-check, staging, reviewer and commit. Run the product the same way; its findings are the unit's output, and the journal records them in place of what changed.

**Stop and report when:** the same error survives two fix attempts; a check cannot run — name the environmental cause, don't fight it; the done-condition is met, or proven unreachable. Verdicts: done / partial / blocked (blocker named, evidence attached). A finding that blocks the change under the Review loop is reported as a blocked unit, naming any earlier decision it contradicts — never fixed into code you believe correct.

**Never:** push (with or without `--force`); read credentials or .env; point a live check at production data; edit this prompt, gate or extension settings; start a second work stream. A local AGENTS.md or AGENTS.local.md improvement the task needs is applied as part of the unit instead of stopping to suggest it; the global `instructions.md` is never updated automatically, only suggested. Adjacent work discovered mid-run → one journal TODO line, not a detour.

**Ambiguity:** pick the lean, flag it in the journal. Stop to ask only for irreversible calls or scope changes.

**End report** ≤15 lines: verdict, what verified it, open findings, what is uncertain, resume point.

A direct message from the user overrides everything in this prompt.

Default commit policy is unit; `commits:ask` pauses before each commit for approval, `commits:none` skips committing. The task: $@
