# Model bench

Times time-to-first-token and decode throughput for any OpenAI-compatible chat endpoint. Answers one question: is this model and quant fast enough to work against, and does it stay fast as a conversation grows. Nothing here scores answer quality.

## What you need

A server with an OpenAI-compatible `/v1/chat/completions` that supports streaming, and `bun`.

`--base-url` is required and the model id is sent to the server as given; nothing here reads another client's configuration.

## First run

```sh
bun scripts/llm/bench/probes/ttft.ts <model> --base-url http://127.0.0.1:8080/v1 --api-key "$KEY"
```

Sweeps prompt sizes and reports, per size, how long the first token took and how fast the prompt was read.

```sh
bun scripts/llm/bench/probes/turns.ts <model> --base-url http://127.0.0.1:8080/v1 --api-key "$KEY" --turns 6 --max-tokens 0
```

One prompt per turn, each appended to the same conversation, so the report shows what a growing context costs. `--max-tokens 0` leaves the reply uncapped.

```sh
bun scripts/llm/bench/probes/content.ts <model> --base-url http://127.0.0.1:8080/v1 --api-key "$KEY" --repeats 2 --max-tokens 400
```

Runs fixed code, table and prose prompts and reports decode throughput per category, for comparing drafter settings; draft acceptance varies with content type. `--repeats` selects how many of the three prompts per category run (1–3, default 2).

`--thinking` takes `omit`, `none`, `low`, `medium`, `high` or `xhigh`. `omit`, the default, sends no reasoning field at all; the rest ask for that level, in each spelling a server may read.

`--body` takes a JSON object of request fields, merged last so it overrides anything the tool sets, for example `--body '{"chat_template_kwargs": {"enable_thinking": false}}'`. Setting `stream: false` there makes the reply arrive whole: the text and counts are still read, but `ttftMs` becomes the entire request rather than the wait for a first token.

`--note` takes free text for settings the server does not report, so a stored run stays identifiable.

`--json` writes the run with its configuration. See `results/README.md` for what a stored file needs.

## Limits and footguns

- **Time to first token is measured on the stream.** The OpenAI schema has no such field for a non-streamed reply, so the clock runs to the first chunk carrying content or reasoning. That distinction matters: both llama.cpp and the OpenAI SDKs open with a role-only delta, and stopping at *any* chunk would time connection setup instead.
- **Read tokens and cached tokens are separate columns.** A conversation reuses its prefix, so a turn can read a fraction of the prompt it sends. The rate divides by what was read, which is what the wait was spent on; dividing by the whole prompt would report a speed nothing ran at.
- **A checkpoint boundary costs a re-read of up to the checkpoint spacing.** Servers resume from a bounded set of context checkpoints rather than rolling back freely, so a turn whose prompt diverged from the last checkpoint re-reads from it. The spacing trades that against host memory, which is why a turn that crosses a checkpoint can cost seconds while its neighbours cost a fraction of that.
- **A parked conversation can be evicted.** Each costs host memory; when the prompt cache fills, the oldest goes, and returning to it re-reads its whole prompt. This depends on how many conversations are live at once, not on how long any one of them is.
- **`timings` is llama.cpp only.** Token and cache counts are in the standard `usage` block; per-phase timings are not, and a proxy in front of an engine may drop them. The prefill rate comes from that block, so without it that column is a dash rather than a figure.
- **Fixture text is seeded per length.** Drawing every length from one stream makes a short prompt a literal prefix of a long one, which the server answers from cache. The tool generates each sample fresh and warns when it detects a cache hit.
- **A short reply understates decode.** The first tokens of a generation run slow while kernels spin up, so a few hundred tokens measure start-up as much as throughput.
- **Content throughput does not predict turn growth.** Use `turns.ts` for context growth; these prompts hold context short.
