# sequential-bash

Gives a subagent's normal `bash` the same sequential execution mode the main session's `bash` has
in `jobs`, so a message containing an edit and a shell call runs its tools in source order instead
of concurrently.

## Behaviour

- Loaded by the subagent spawn for every child, appended after agent extensions. When
  `sandbox-bash` activates it sets `PI_BASH_SANDBOX=bash` and this extension returns without
  registering; when `sandbox-bash` is absent or declines, `bash` is pi's built-in shell with
  `executionMode: "sequential"`.
- Does nothing in the main session (`PI_SUBAGENT` unset); the main session's `bash` comes from
  `jobs`.
- Tool calls made inside a `codemode` script are not covered; the nested-call queue serializes only
  tools that declare a sequential mode and does not order other nested calls around them.

## Files

| File | Purpose |
|------|---------|
| `index.ts` | The subagent bash override |
| `index.test.ts` | Session pins for the subagent override, the sandbox marker guard, and the main-session guard |
