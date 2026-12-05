# router

`/router` opens a picker over every route the configured routers offer, ranked
by what a million tokens costs at this machine's own token mix and by measured
throughput. Enter applies the highlighted route to the session; the choice lasts
that session.

```
/router
```

There are no arguments: the picker lists every route and its filter is the only
narrowing. Rows from every configured router appear in one list, so two hosts for
the same checkpoint can be compared without switching tools. `Esc` closes;
outside the TUI the current order is printed instead.

The provider key comes from `llm-key opper` through `auth.json`. Without it the
picker still lists routes, and Enter reports `could not switch`.

## Session start

A fresh session fetches the catalogue once, ranks the standard-tier routes
serving the checkpoint it already chose, and switches to the best one, reporting
the pick with `fresh` or `cached`. The fetch blocks the first prompt for at most
its timeout; when it yields nothing the cached catalogue is used, and when that
is empty the configured model stays. Resume, fork, and non-interactive runs never
pick, and a route that is already active stays silent. The pick keeps the
checkpoint and may change the router, so an explicit `--model` still starts on
its own model, served by whichever router ranks best.

A row is one selectable pin:

```
opper       acme                  DE   fp8              $0.200/$0.600/$0.005              -     acme/model-alpha
opper       acme-two              NL   fp8    flex      $0.150/$0.600/$0.002  -50% list $0.300/$1.200 until 12-12  -     acme-two/model-alpha
```

Router, host, host country, quantization, tier, input/output/cache-read price per
million, any campaign (its list rates and end date), who else may read the
prompt, and the id to call. `-` in the cache column means the route lists no
cache tier, which is not a free one.

The column before the id answers one question: can something other than the host
you are naming read what you send? `-` means the catalogue records that nothing
else can, `sub?` means it was never recorded, and `sub!` means a subprocessor or
third party may. That question is separate from where inference runs: a host can
be inside the EU and still hand content onward, so a route reading `sub!` fails a
`zdr` requirement even with `eu` present.

## Keys

| Key | Effect |
|-----|--------|
| type | filter on id, host or checkpoint |
| `↑` `↓` `PgUp` `PgDn` `Home` `End` | move |
| `Enter` | apply the highlighted route |
| `Tab` | order by score, then price, then speed |
| `Ctrl+A` | every router, then one at a time |
| `Ctrl+T` | every service tier, not just standard |
| `Ctrl+R` | refetch every catalogue, bypassing the cache |
| `Ctrl+P` | turn the startup pick on or off; the choice is stored |
| `Esc` | clear the filter, then close |
| `Backspace` `Ctrl+U` | delete a character, clear the filter |

View toggles last for the rest of the process; the auto-pick choice is stored.

## How the order is decided

Price is the cost of a million tokens at this machine's mix, read from the pi
session files: cached reads dominate, so a route without a cache tier pays for
them at its input rate and ranks accordingly. Speed is the router's own measured
throughput for the route.

The two are combined as a weighted harmonic mean of ratios against the best
route in the list, which stops a several-times-dearer route from winning by
being slightly faster. A route with no measured throughput scores zero on speed
rather than the slowest measured value, so an unmeasured host cannot win on
price alone.

## Limits

- Registration is the policy: only routes a source accepts reach the list. For
  Opper that is EU inference, no training, no logging and an EU-owned host. What a
  host records about onward reading does not filter the list: a route whose
  subprocessors or a third party may read is kept and marked `sub!`, and one that
  never answered is kept with `sub?`. The automatic pick is narrower than the list
  and takes only a route the catalogue records as clean on every axis.
- The Opper catalogue is cached under `~/.cache/model-scan/` for at most an hour,
  and expires earlier at the first published price change. A price that moves
  inside that window is ranked on the cached number until the entry expires.
- Opper publishes one-day medians that include time to first token; OpenRouter
  publishes rolling percentiles. Compare medians with medians, and read the
  window each number came from before trusting a gap.
- A tier row is hidden unless `Ctrl+T` is on, because a flex price and a standard
  price are not the same service.
- The mouse wheel moves the highlighted row one row per event, stopping at the
  ends. Mouse events reach the dialog only in fullscreen mode, the only renderer
  that turns on terminal mouse tracking.
