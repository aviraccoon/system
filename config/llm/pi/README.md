# Pi Extensions

Custom extensions and configuration for [pi](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent), deployed via Nix (`modules/home-manager/pi.nix`).

## Extensions

| Extension | What it does |
|-----------|-------------|
| **agents-loader** | Loads AGENTS.md from subdirectories and parent dirs (filling gaps in pi's native loading); loads meta.json-declared instructions in subagent children, which get no journal context |
| **at-mentions** | Inlines file/directory contents when using pi's `@` file picker |
| **draft-suggestion** | Ghost text predicting the next message, Tab to accept |
| **edit-guard** | Content-policy checks on edited files and bash commands; prose edits gated on the writing-style skill, dispatches gated on a current, linked journal |
| **harvest** | Timer status pill (running/idle) in sessions whose journal meta.json sets a `harvest` flag; refreshed after each turn |
| **jobs** | `bash` that promotes a command still running after 60 s to a background job; completion is pushed as a message, `/jobs` lists, tails and kills, and the footer shows this directory's running jobs |
| **journal** | Journal notes, project instructions and cross-project context injected at session start, re-injected after compaction, env var overrides |
| **lsp** | Language server integration -- auto-diagnostics on edit/write, go-to-definition, hover, references, symbols, rename, code actions. Also runs CLI linters |
| **model-policy** | Model policies over tags derived from a model's recorded handling, with a baseline every project inherits |
| **notify** | Terminal notification when a run settles or a dialog starts blocking, a per-project cue played on macOS, plus an ntfy push when nobody is at the keyboard |
| **patch** | Tolerant file editing with Unicode/whitespace normalization, anchor disambiguation, multi-file, closest-match diagnostics, atomic all-or-nothing |
| **permission-gate** | Confirmation dialog for tool calls with LLM-generated safety verdicts and auto-classify |
| **policy-guard** | Refuses a tool call that breaks a project's policy: one question per clause in a policy file at `~/notes/llm/<project>/.agents/policy.json`, each clause carrying its own criteria and threshold where it sets them, and a refusal naming the clause; an edit-like or shell call naming the policy file is refused whatever the session was granted; `/guard` grants host work for a session, a `policy` tool reports the rules and this session's verdicts, and the rules are in context from the first turn |
| **review-gate** | The `review` tool and `/review-gate`: dispatch the reviewer and record the tree, message and classifier verdict a staged commit is checked against; a path-scoped round records nothing |
| **router** | `/router`: pick a route across the configured LLM routers in a ranked, searchable dialog, applying it to the session; an endpoint-pinned route records a session pin restored on reload and resume, and a source may register its own pi provider |
| **sandbox-bash** | Read-only Seatbelt shell -- `bash_readonly` in the main session, `bash` replaced in agents that opt in |
| **sequential-bash** | `bash` fallback with sequential execution mode for subagents where `sandbox-bash` does not register `bash` |
| **sidecar** | `/sidecar-models` command -- pick models for sidecar roles (explain, draft, vision) |
| **stats** | Live throughput readouts in the footer, per-message annotations, `/stats` totals |
| **subagent** | Delegate tasks to specialized agents with isolated context (single/parallel/chain) |
| **vision** | Routes image reads to a vision sidecar when the main model is text-only |
| **web-search** | Web search and page fetching |
| **web-search-core** | Bridge symlink to `config/llm/mcp/web-search/providers` (search provider code shared with other hosts) -- not an extension, no `index.ts` |
| **shared/** | Shared modules (not an extension -- no `index.ts`) |

## Agents

Definitions for the `subagent` extension, in `agents/` (deployed to `~/.pi/agent/agents/`).

| Agent | Use for |
|-------|---------|
| **researcher** | Investigating code, searching, web research -- returns findings |
| **reviewer** | Reviewing a diff -- or a commit message against one -- for regressions, bugs, test gaps, private content, prose and structure the change adds -- or standalone prose the dispatch names; reports, never edits |

Frontmatter sets the agent's model: `model:` pins a ref (`provider/model-id`, with `thinking:`), `role:` names a chain in `roles.json`, and neither falls back to the `subagent` role. `autoPick: true` opts a pinned `model` into router route resolution. `/subagent-status` shows the effective target per agent.

## Prompt templates

Slash commands in `prompts/` (deployed to `~/.pi/agent/prompts/`).

| Command | Use for |
|---------|---------|
| **/auto** | Autonomous run of a task, plus an optional `commits:ask\|unit\|none` argument |

## Development

Extensions are symlinked live to `~/.pi/agent/extensions/`. Edit source, run `/reload` in pi -- no nix-switch needed.

Prompt templates: put `$@` on the last line -- a template without the placeholder drops the task arguments silently.

Runtime config (journal constants, model roles) is read from JSON files generated by Nix.

```bash
mise tree-check config/llm/pi   # this tree's tests (tsc is repo-wide)
mise biome-fmt                  # biome auto-fix all trees
```

## Adding an extension

Create a directory under `extensions/` with an `index.ts` entry point. `pi.nix` auto-discovers it.

Convention: extract testable logic into a pure module (no pi imports), test with `bun test`.

## Sidecar LLM calls

Extensions can make sidecar LLM calls for auxiliary tasks through `shared/model-roles.ts`. Each role is a fallback chain of models, configured in `~/.pi/agent/roles.json` (Nix-managed in `pi.nix`). See `permission-gate` (explain feature) and `draft-suggestion` for usage. The `subagent` role is also the default chain for the `subagent` extension's agents.
