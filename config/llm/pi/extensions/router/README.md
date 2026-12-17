# router

`/router` opens one ranked, searchable picker over the available routes. Enter
applies the highlighted route to the session; an endpoint route also pins one
upstream endpoint for the session.

```
/router
```

Rows from every source share one list, so hosts for the same checkpoint compare
without switching tools. `Esc` closes; outside the TUI `/router` prints the
current view.

## Rows

A row is one selectable route:

```
source-a   acme                 DE  fp8    $0.200/$0.600/$0.005 $0.084  -    600ms  45 t/s 1d   131k  acme/model-alpha
source-b   Acme Host            NL  fp8   priority $0.112/$0.336/$0.003 $0.047  sub? 607ms  113 t/s 30m 1.0M  acme/model-alpha~priority zdr
source-a   pool (3)             EU  ?      $0.180/$0.720/     - $0.207  sub? -      -           128k  model-alpha
```

The columns are source, host, host country, quantization, tier, input,
output and cache-read price per million, blended price per million, any
campaign, onward access, median time to first token, median throughput with
its measurement window, context window, and the id to call. `-` means no cache
tier or an unreported value; a route without a cache tier bills cached tokens
at its input rate. Tier and campaign appear only when set.

The blended price is the cost of a million tokens at this machine's 30-day
session mix, the same mix used for ordering; the title shows it (the example
rows use `mix 25.0% in, 5.0% out, 70.0% cache`), and `-` means no session
workload was found.

The onward cell answers whether anything besides the named host can read the
prompt: `-` recorded none, `sub?` never recorded, `sub!` a subprocessor or third
party may.

An endpoint row is labelled `model~suffix`: the provider and quant are already
in their columns, so the suffix keeps the rest of the endpoint tag. Its policy
mark is `zdr`, `zdr-sr` (ZDR-eligible, may retain flagged prompts), `no-zdr` or
`zdr?` when the policy list could not be read. `DOWN` marks an endpoint not
serving. A bare model id is a pin-less route where the source chooses the host;
its provider cell reads `pool (N)`.

## Keys

| Key | Effect |
|-----|--------|
| type | filter on id, host, checkpoint or endpoint tag |
| `↑` `↓` `PgUp` `PgDn` `Home` `End` | move |
| `Enter` | apply the highlighted route, or choose `clear pin` |
| `Tab` | order by score, then price, then speed |
| `Ctrl+A` | every source, then one source at a time |
| `Ctrl+T` | every service tier, not just standard |
| `Ctrl+R` | refetch every catalogue, bypassing the cache |
| `Ctrl+P` | turn the startup pick on or off |
| `Esc` | clear the filter, then close |
| `Backspace` `Ctrl+U` | delete a character, clear the filter |

When a pin is stored, the picker starts with a `clear pin` row.

## Session start

A fresh interactive session fetches the catalogues once, ranks the
standard-tier routes for its current checkpoint, and switches to the best one,
reporting `fresh` or `cached`. The fetch is bounded by a timeout; without fresh
or cached routes the configured model stays. Resume, fork, reload and
non-interactive runs do not pick.

Automatic picks take only routes with clean handling; an endpoint row must be
ZDR-eligible and not use safety retention. Non-standard tiers are skipped. A
route already active stays silent, while the same model with a new endpoint pin
still applies that pin.

An endpoint pin is stored as a `router-pin` session entry and restored from the
current branch on session start, so reload, resume and fork keep it as they keep
a model. The pin is scoped to one model and stays stored while another model is
active; the footer shows `pin <endpoint tag>` only when the pinned model is
current.

## Subagent dispatch

Subagent targets can resolve through route auto-pick (`subagentAutoPick` in
`~/.pi/agent/state/router.json`, default on) and run with a dispatched endpoint
pin; see [`../subagent/README.md`](../subagent/README.md).

## Ordering

Price is a million tokens at this machine's own mix from the pi session files,
so cached reads count heavily. Speed is the p50 throughput the catalogue reports
over the window on the row. A weighted harmonic mean of both ratios ranks the
list; an unmeasured route scores zero on speed. Down routes sort after every up
route.

## Limits

- A source can drop a route before it reaches the list, so a missing host or
  endpoint does not always mean the provider could not serve it.
- A pin is strict: fallbacks are off and required parameters are enforced, so a
  pinned endpoint that is down or lacks a parameter the request sends fails
  instead of routing around it.
- A model that asserts ZDR refuses a non-ZDR endpoint. Safety-retention rows can
  be picked by hand but are not auto-picked. A provider data-policy refusal
  raises a warning naming the pin; clear it with the `clear pin` row.
- The pin belongs to one model and is stored in the session; a router-loaded
  child inherits a pin for a matching model.
- Catalogues are cached snapshots; `Ctrl+R` refetches. Throughput windows differ
  by source and are labelled on each row.
- The mouse wheel works only in fullscreen mode.
