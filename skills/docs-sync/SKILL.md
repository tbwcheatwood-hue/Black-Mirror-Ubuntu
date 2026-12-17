---
name: docs-sync
description: Update README.md or CHANGELOG.md from verified recent code changes found via git history and diffs. Use after code changes to sync documentation; never use it for code changes (use /build or /debug) or for unverified claims.
command: /docs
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

# Documentation Sync

Update docs strictly from verified code changes.
Use only tools that appear in the current session tool list.

## Boundaries

- Use this skill to keep `README.md`, `CHANGELOG.md`, or user-facing docs aligned with code.
- Never document behavior you have not verified in the source, config, tests, or command output.
- Do not change application code, tests, or configuration while running this skill.
- Do not use it to fix bugs or implement features; use `/debug` or `/build`.

## Steps

1. Read `AGENTS.md` and the current `README.md` / `CHANGELOG.md` to match tone, structure and headings.
2. Inspect recent history with git commands available in the session, such as `git log --oneline -20`, `git show --stat`, and `git diff` for the relevant range or working tree.
3. Read the changed source files, tests, and config to confirm what actually changed. Distinguish new behavior, changed behavior, fixes, and internal-only changes.
4. List the documentation updates that are justified by verified changes. Drop anything you cannot trace to code.
5. Update only the affected sections. Keep examples accurate to real commands, flags, paths, and defaults.
6. For `CHANGELOG.md`, follow the existing entry style and date/version scheme; do not invent a release version.
7. Re-read the edited sections and check every claim against the code or command output.
8. Report: history inspected, files updated, changes documented, and anything intentionally left undocumented because it was unverified or internal-only.

## Guardrails

- No marketing claims, no speculative roadmaps, no unverified performance numbers.
- Do not rewrite unrelated documentation.
- If recent history shows no user-visible change, say so and make no edit.
