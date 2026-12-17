---
name: test-booster
description: Add edge-case tests for untested modules using the repository's existing test runner and conventions, without changing production code. Use to raise coverage; use /debug for failing tests and /build for new features.
command: /tests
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
  - mkdir*
  - run_command
  - shell*
---

# Test Booster

Find coverage gaps and add focused, passing tests.
Use only tools that appear in the current session tool list.

## Boundaries

- Use this skill to add or strengthen tests for existing behavior.
- Do not modify production code. If a new test exposes a real defect, report it and use `/debug` instead of fixing it here.
- Do not use it to implement new features; use `/build`.
- Do not replace or rewrite an existing test framework or install new test dependencies.

## Steps

1. Read `AGENTS.md` and locate the repository's test command, runner, and test file naming convention.
2. List source modules and map which ones have direct tests.
3. Identify untested or thinly tested modules and prioritize by risk: input validation, error paths, boundaries, concurrency, and state transitions.
4. Read the source and existing tests. Match their style: imports, helpers, fixtures, mocks, and assertion library.
5. Add focused tests for:
   - Boundary values and empty inputs.
   - Invalid or adversarial inputs and rejection behavior.
   - Error paths and cleanup.
   - State transitions and idempotency.
   - Regression cases for recent changes when relevant.
6. Run only the new or changed test files first and confirm they pass.
7. Run the project's full relevant suite and confirm no regressions.
8. Report: modules inspected, test files changed, cases added, commands run, and pass/fail counts.

## Guardrails

- Never weaken existing assertions or skip tests.
- Keep tests deterministic, offline and fast; mock external services and processes.
- Assert observable behavior, not implementation details.
- If production code appears wrong, stop and report the finding instead of editing it.
