---
name: root-cause-debugger
description: Diagnose a failure from exact logs, stack traces and referenced code, state the root cause before editing, then patch with a minimal repro test. Use for existing bugs and failing tests; use /build for new features and /audit for read-only review.
command: /debug
readOnly: false
allowed-tools:
  - read_*
  - list_*
  - search_*
  - grep*
  - find_*
  - glob*
  - ide_read*
  - ide_list*
  - ide_search*
  - write_*
  - edit_*
  - patch_*
  - run_command
  - shell*
---

# Root-Cause Debugging

Find the real cause before changing code. Never edit blindly.
Use only tools that appear in the current session tool list.

## Boundaries

- Use this skill when something fails: a crash, a failing test, a wrong result, or a runtime error.
- Do not use it to add new features; use `/build`.
- Do not use it for a broad code review; use `/audit`.
- Do not rewrite a module when a focused fix is enough.

## Steps

1. Capture the exact failure: run the failing command or test and record the complete error message, stack trace, exit code, and relevant log lines.
2. Read the referenced files and lines. Read the callers and callees needed to understand the failure path.
3. Check the surrounding tests and recent changes that touch this area.
4. State the root cause explicitly in one or two sentences: what is wrong, where, and why it produces the observed failure. Separate confirmed facts from hypotheses.
5. If the root cause is not proven, add one targeted check (log, assertion, or read) to confirm it before editing.
6. Write a minimal failing test or reproduction that fails for the same reason.
7. Apply the smallest fix at the true cause. Do not mask the error, skip tests, or weaken assertions.
8. Run the repro test, then the focused suite, then the relevant broader suite.
9. Confirm no new warnings or regressions appear in the output.
10. Report: exact failure, root cause, files changed, tests added, and command results.

## Guardrails

- No speculative refactors during debugging.
- No silent fallbacks, swallowed exceptions, or disabled checks.
- If the failure cannot be reproduced, say so and report what evidence is missing.
