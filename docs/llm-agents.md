# LLM Agent Design

Design philosophy for LLM coding agent setup. Reference for agents working on extensions, instructions, or journal infrastructure.

## Stack

**Pi** (vanilla) with custom extensions. Not a fork or batteries-included variant -- custom behavior is built as extensions on top of upstream pi. The goal is owning the customization layer while staying on a maintained base. Extensions are TypeScript, live-reloadable, and symlinked from `config/llm/pi/extensions/`.

Multiple agents share the same global instructions and journal system: pi, Claude Code, and OpenCode all read the same `instructions.md` and journal directory. Agent-specific behavior (pi extensions, CC hooks, OpenCode plugins) wraps the shared core.

## Knowledge Tiers

Knowledge is routed to the right durability level, not dumped in one place.

| Tier | What goes here | Where |
|------|---------------|-------|
| Human+LLM docs | Patterns, conventions, architecture decisions useful to both humans and agents | Project documentation, @-mentioned from AGENTS.md |
| LLM shared instructions | Agent workflow rules, project-specific behavioral constraints | AGENTS.md (committed) |
| LLM personal instructions | Private workflow context, local paths, personal preferences | AGENTS.local.md (gitignored) |
| Temporal context | Session history, work in progress, things still being figured out | Journal entries |

Agents suggest AGENTS.md changes; in an autonomous run (`/auto`), a local AGENTS.md or AGENTS.local.md improvement the task needs is applied instead of pausing for approval. Global instructions (`instructions.md`) are never updated automatically, only suggested. Repeated patterns in journals are signals to promote knowledge to a durable tier.

**No auto-memory.** Automatic memory extraction (reading past sessions to build a durable memory file) was tried and rejected. It creates a silo outside the repo, duplicates what journals + AGENTS.md do better, and the quality of automatic extraction is poor. The journal system is the memory system -- agents write during work, future agents read at session start.

## Journal System

Journals live in `~/notes/llm/{project-name}/`, one file per topic per day. Agents see the 3 most recent entries at session start (injected by the journal extension). The rest are accessible via `read` if the agent knows the filename.

### Design principles

- **Agents write unprompted.** Instructions mandate journaling after each completed step. No human intervention needed.
- **Temporal, not archival.** Entries capture what happened and what was learned, not polished documentation. Voice and opinions are encouraged.
- **Cross-tool.** All agents (pi, CC, OpenCode) read and write the same journal directory. A pi session can continue work started in CC.
- **Handoff via journal.** Long tasks span multiple sessions. The agent journals progress, the next agent reads recent notes and continues. No special handoff mechanism needed -- the journal *is* the handoff.
- **Start fresh often.** Rather than compacting a long session, start a new one. The journal carries context forward. This avoids compaction lossiness and keeps sessions focused.

### What agents see at startup

1. Global instructions from `instructions.md`
2. `TODO.md` from the project's journal directory (if it exists) -- persistent, not subject to the recency window
3. Full content of the 3 most recent journal entries (recency window)
4. Filename listing of older entries (up to 30) and recent filenames from other projects (up to 5 each)
5. Project-specific AGENTS.md files (loaded by pi natively + agents-loader extension)

## Extensions

Custom pi extensions follow a pattern: augment the agent with context and guardrails, using cheap sidecar models where real-time analysis is needed.

**Context injection** -- agents-loader discovers AGENTS.md files from touched directories; journal extension injects notes and instructions; at-mentions inlines file contents on `@path` references.

**Guardrails** -- permission-gate intercepts tool calls with a confirmation dialog showing colored diffs, sidecar-generated verdicts (SAFE/RISKY/DANGEROUS), and session-allow rules with shell escalation detection. model-policy enforces model requirements over tags derived from a model's recorded handling, with a `zdr`/local baseline every project inherits (a project can state a tighter rule, e.g. `required: ["zdr"], anyOf: ["eu"]`).

**Augmentation** -- LSP extension runs diagnostics after every edit/write so the agent sees type errors immediately; draft-suggestion predicts the next user message as ghost text; web-search provides web search and web_fetch (structured-feed fast path + headless browser rendering); vision routes image reads to a capable sidecar when the main model is text-only; stats provides live throughput readouts and per-message annotations.

**Sidecar pattern** -- cheap models run alongside the main conversation for tasks like classification, explanation generation, draft prediction, and vision descriptions. They don't share conversation context -- they get focused, purpose-built prompts. Roles are configured in `pi.nix` and managed at runtime via `/sidecar-models`.

See `config/llm/pi/README.md` for the full extension list and development guidelines.

### What's intentionally absent

- **Plan mode.** Prevents journaling and burns context on planning that should be captured in the journal. The journal is the plan.
- **MCP integration.** MCP servers exist in `config/llm/mcp/` for other clients (Claude Code, OpenCode). Pi uses native extensions instead — same capabilities, better integration. MCP may be added to pi later if a specific need arises, likely as a toggleable option.
- **Autonomous features.** No auto-commit, auto-compact customization, or background processing. The human steers; the agent executes and journals.

## Local LLMs

A local model serves as the offline fallback and as the sidecar roles' free option. Which server and which model are runtime choices, not repo facts: they change with what is installed and what fits the machine. `pi.nix` holds the provider entries.

Points that do not change with the server:

- **A local model is tagged `local` and `zdr`**, so a policy can require this machine without naming a provider.
- **Quantization degrades long agent work before it degrades short answers.** A quant that scores within noise on a short benchmark can still lose the thread of a long task, so the quant is chosen for the longest work it will do, not the average.
- **A large context costs memory before it costs time.** Fitting the model and its cache inside the machine's wired-memory limit is what keeps a long session from paging, and the context ceiling follows from that budget.
- **A warm prefix makes a turn nearly free.** Time to first token tracks what the server had to read, not the conversation's length, so the cost lands on the first turn and on turns that cross a cached checkpoint.
- **The chat template a Qwen-family quant ships with is not the one to use.** The fixed Qwen template (`froggeric/Qwen-Fixed-Chat-Templates`) sets `preserve_thinking`, escalates a repeated tool-call failure, and avoids empty think blocks, all of which a multi-turn tool chain needs. It goes at `~/.lmstudio/models/<model>/chat_template.jinja`, which both local servers read.

Measurements and the tools that produce them: `scripts/llm/bench/`.

### Why both GGUF and MLX

GGUF through llama.cpp allocates more bits to quantization-sensitive tensors, so it keeps quality at a given size; MLX generates faster and batches concurrent requests. The split follows the work: quality where an answer has to be right, speed where latency is the point.

Prefill is the other axis. llama.cpp reads prompts faster, and a growing context makes prefill the larger part of a turn, which a tiered KV cache partly offsets by not recomputing a cached prefix.

### Model routing in pi

`modules/home-manager/pi.nix` defines providers and the sidecar role fallback chains. Roles try the fastest suitable local model first, then cloud providers, with cheaper and last-resort options last.

Per-model `requestParams` in roles.json controls thinking and sampling per role (via pi's `onPayload` hook):

- `explain` and `draft` send `chat_template_kwargs: { enable_thinking: false }`, since chain-of-thought costs latency no sidecar call needs.
- `vision` caps its thinking budget for faster image descriptions.
- All three set `temperature: 0.7, top_p: 0.8, top_k: 20` for concise non-thinking output, against the global defaults used for coding.

The `/sidecar-models` command takes `Ctrl+D` to point every role chain at the main conversation's model. Config mutations call `reloadConfig()` to invalidate the model-roles cache, so the permission gate sees a change immediately.

## Nix Integration

Agent configuration is declarative. `modules/home-manager/pi.nix` symlinks extensions, `modules/home-manager/llm.nix` generates shared config (`journal.json`), and `modules/home-manager/llm-shared.nix` defines constants shared across all agents. Adding a new pi extension is just creating a directory with `index.ts` -- the Nix module auto-discovers it.

Runtime config (journal paths, model roles) is generated by Nix into `~/.config/llm/` so it's consistent across agents without manual setup.
