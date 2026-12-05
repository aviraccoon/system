# Model Policy Extension

Keeps a project off models it should not use. A policy names facts about where a model runs and
what its host records, and the extension checks the session's model against them.

## Policies

`~/.pi/agent/model-policies.json`, keyed by absolute project path:

```json
{
  "policies": {
    "/home/acme/notebook": {
      "required": ["zdr"],
      "anyOf": ["eu", "local"],
      "comment": "Personal notebook"
    }
  }
}
```

Every tag in `required` must hold. `anyOf`, when present, narrows further: at least one of its tags must
also hold. A project with no entry gets the baseline described below.

`required: ["zdr"]` with `anyOf: ["eu", "local"]` reads as "no training, no retention, and either inside the
EU or on this machine". Because `anyOf` narrows rather than widens, a location alternative belongs there
while the hard requirement stays in `required`.

A policy file that cannot be read, or one still written in the removed `requireTags` shape, is a load
error naming the offending project. A policy that half-loads must not read as "unrestricted".

## Tags

Two sources, in order of precedence.

**Derived per model** from what the provider's catalogue records (`shared/model-tags.ts`):

| tag | holds when |
|---|---|
| `eu` | inference location is in the EU |
| `zdr` | no training, no logging, moderation off, no subprocessor or third-party reads |
| `zdr-safety` | as above, but moderation is on, so a classifier reviews prompts |

An unrecorded fact fails: a host nobody checked is not a clean host. The extension distinguishes the two
when it explains itself, so `handling not recorded` does not read the same as `a subprocessor may read`.

**Declared per provider** in `~/.pi/agent/models.json`, for providers whose catalogue carries no compliance
data:

```json
{
  "providers": {
    "localbox": { "tags": ["local"], "models": [] },
    "gateway": { "tags": ["cloud"], "models": [] }
  }
}
```

A provider with no entry and no handling record carries `cloud`, which fails any `zdr` requirement.

A project with no entry gets the baseline: no tag is required, and `anyOf: ["zdr", "local"]` admits
either a host that keeps nothing or a model running on this machine, since nothing leaves it. A project
replaces that rule by stating its own entry; deleting the entry returns the project to the baseline.

A file entry must name at least one `required` tag: `required: []` in the file is a load fault, because an
entry that requires nothing reads as a policy while accepting everything. The baseline is the only rule
that works from `anyOf` alone, and it never reaches the file.

## Enforcement

| Event | Behavior |
|-------|----------|
| `session_start` | Switches to a compliant model. A resumed, forked or reloaded session keeps the model it is on, since that choice was already made. |
| `model_select` | Accepts the choice and reports the model's standing in the status line. |
| `before_provider_request` | One notice per model that escapes the policy. |

An automatic start of a new session moves to a compliant model when one exists; with none available it keeps
its model and reports an error. A continuing session (resumed, forked or reloaded) keeps the model it is on,
and a person may select one. Both are told what it costs. A file that cannot be read is enforced as the
baseline instead.

## Status line

Reports the current model, not the policy:

- `policy eu+zdr` while the model satisfies the policy.
- `off-policy: needs one of zdr/local (handling not recorded)` while it does not.

## `/policy`

Opens an editor for the current project. `space` cycles a tag through required, allowed and off; `enter`
saves. A rule with nothing required would accept every model, so saving one is refused.

## Files

| File | Purpose |
|------|---------|
| `policy.ts` | Config loading, tag lookup, policy checks. No pi imports. |
| `index.ts` | Event handlers, model switching, status line, `/policy`. |
| `shared/model-tags.ts` | Tag derivation from a model's recorded handling, and rule matching. |

## Testing

```bash
bun test config/llm/pi/extensions/model-policy/
```
