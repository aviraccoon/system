# Bench results

One JSON file per run, so a result can be quoted to someone who has neither the machine nor the session.

## Naming

`<date>-<org>-<model>-<quant>-<tool>.json`, lowercased with slashes, colons and underscores folded into dashes and the model's file format dropped:

```
2026-12-14-unsloth-qwen4-35b-a3b-ud-iq4-xs-turns.json
2026-12-14-unsloth-qwen4-35b-a3b-ud-q4-k-xl-ttft.json
```

The org is part of the name because a model id alone does not identify the quant.

## Recording a run

```sh
bun scripts/llm/bench/probes/turns.ts <model> --base-url http://127.0.0.1:8080/v1 --api-key "$KEY" \
  --thinking none --max-tokens 0 --turns 6 \
  --note "kv=f16 checkpoints=9 cram=8GiB spec-draft-max=3 requested-ctx=350000" \
  --json > scripts/llm/bench/results/2026-12-14-unsloth-qwen4-35b-a3b-ud-iq4-xs-turns.json
```

The tool fills in the rest, from four sources:

| source | fields |
|---|---|
| host | chip, cores, memory, available memory and swap at the reading |
| server | quant, configured context, engine build, slot count |
| `--note` | whatever the server does not publish: cache type, checkpoint spacing, prompt cache size |
| `--body` | the extra request fields the run sent, echoed back so the configuration travels with the numbers |

A field nothing could report is absent, so an absent field is not a zero.

Two runs are comparable when their records agree on the fields that move throughput: quant, context, cache type, checkpoint spacing and any `--body` that changes sampling or streaming.

## Reading one

Prompt rate is how fast the server read the uncached part of the prompt, in tokens per second. Time to first token is the separate wait before the first token. A record with one and not the other cannot be compared with a record that has both.

A turn whose reply hit its cap has a decode rate over a length that was not its choice, so its rate says nothing about where the model would have stopped; the record marks it `stoppedAtBudget`.

A `seed` in the file fixes the fixture text. The same seed sends identical prompts to any model, which is what makes two quant runs comparable; it also means a second run on the same server can be served from its prompt cache, which the `cached` key records per sample.

The record is keyed by `model`. A turn reports `promptTokens` (the whole prompt), `readTokens` (the part the server had to read) and `prefillRate` (the read divided by the time it took). A ttft sample carries the same count under `tokens` and its rate under `promptRate`, because it probes prompt sizes rather than a conversation. A content sample carries the same count and rate keys as a turn, plus `category` and `task`; `tasks` lists the selected prompts, and `repeats` and `maxTokens` record the prompt count per category and the reply cap.

A record whose `failure` is set stopped there: its samples are what ran before the stop, and the string says which request ended it. `warmupFailure` means the throwaway first request failed, so the first sample carries start-up cost.
