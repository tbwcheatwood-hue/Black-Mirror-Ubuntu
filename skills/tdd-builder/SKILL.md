---
name: tdd-builder
description: Build a new feature or behavior test-first, writing failing tests before minimal implementation and iterating until green. Use for new functionality; use /debug for existing failures and /refactor for behavior-preserving cleanup.
command: /build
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
  - ide_write*
  - shell*
---

# Build Test-First

Build the requested change with a failing test before production code.
Use only tools that appear in the current session tool list.

## Boundaries

- Use this skill for new features, endpoints, helpers, or behaviors.
- Do not use it to diagnose an existing bug; use `/debug`.
- Do not use it for behavior-preserving cleanup; use `/refactor`.
- Do not claim a test passes without running it.

## Steps

1. Read `AGENTS.md` and the project build/test instructions first.
2. Read the target files and nearby tests to match the repository's test runner, naming, and assertion conventions.
3. State the smallest observable behavior to build and the files you expect to change.
4. Write one or more failing unit tests for that behavior.
5. Run the focused test command and confirm the new tests fail for the expected reason (missing behavior, not a syntax or setup error).
6. Implement the minimal production code needed to make the tests pass. Do not add unrelated features or refactors.
7. Run the focused tests again. If they fail, read the output and fix the implementation or test until green.
8. Run the project's broader test command relevant to the changed code.
9. Review the diff for accidental edits, leftover debug output, or unrelated changes.
10. Report: behavior added, test files and cases added, commands run, and pass/fail results.

## Done Criteria

- New tests exist and cover the requested behavior.
- The new tests failed before the implementation and pass after it.
- Relevant existing tests still pass.
- No untested production code path was added.
