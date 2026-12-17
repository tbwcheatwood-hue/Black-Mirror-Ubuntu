---
name: safe-refactor
description: Behavior-preserving refactor in small steps with a passing test baseline, diff review and re-tests after every step. Use for cleanup and restructuring; do not use for bug fixes (/debug) or new behavior (/build).
command: /refactor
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

# Safe Refactor

Restructure code without changing observable behavior.
Use only tools that appear in the current session tool list.

## Boundaries

- Use this skill for renaming, moving, extracting, simplifying, or deduplicating code.
- Do not use it to fix a bug; use `/debug`.
- Do not use it to add new behavior or features; use `/build`.
- Do not combine refactoring with behavior changes in the same step.

## Steps

1. Read `AGENTS.md` and the project test instructions. Load `references/refactor-checklist.md` on demand for the safety checklist.
2. Identify the exact modules and public contracts involved.
3. Run the relevant test suite first and record the passing baseline. If tests already fail, stop and use `/debug`.
4. Make one small, mechanical change at a time (rename, extract, move, or remove duplication).
5. After each step, inspect `git diff` for the touched files. Revert or split any change that alters behavior or introduces unrelated churn.
6. Run the focused tests after each step, then the broader suite after the series.
7. Check for leftover dead code, unused imports, stale comments, and renamed references that were missed.
8. Report: what was restructured, why behavior is unchanged, baseline vs final test results, and any follow-up risks.

## Guardrails

- Preserve public APIs, defaults, config keys, and error messages unless the task explicitly changes them.
- Keep formatting and unrelated lines untouched to keep the diff small.
- Never weaken, skip, or delete tests to make the refactor pass.
- If a test fails after a step, stop and investigate the last step before continuing.
