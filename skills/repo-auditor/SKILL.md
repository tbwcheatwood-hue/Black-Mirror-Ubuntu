---
name: repo-auditor
description: Read-only architecture and defect audit with exact file:line citations and concrete fixes. Use for review, risk assessment and security checks; never use it to apply edits (use /build, /debug or /refactor for changes).
command: /audit
readOnly: true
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
---

# Read-Only Repository Audit

Inspect, map and report. Do not modify anything on disk.
Use only the read, list and search tools in the current session tool list.

## Boundaries

- Use this skill to review architecture, correctness, concurrency, and security.
- This skill is strictly read-only. Do not call write, edit, patch, mkdir, shell, command or execution tools.
- Do not "quickly fix" findings. Report them with enough detail to fix later.
- Do not use this skill to implement features or debug a specific failing command; use `/build` or `/debug`.

## Steps

1. Read `AGENTS.md` and top-level documentation to learn the project layout and conventions.
2. List the repository structure and identify entry points, core modules, tests, and configuration.
3. Read the main execution paths and their callers. Trace data from untrusted input to side effects.
4. Load `references/review-checklist.md` on demand when you need the detailed checklist, then check for:
   - Correctness bugs and unhandled edge cases.
   - Race conditions, missing awaits, and lifecycle/shutdown leaks.
   - Security flaws: path traversal, unsafe shell use, credential exposure, IPC trust boundaries, validation gaps.
   - Resource leaks and failure handling that hides errors.
   - Tests that do not cover risky behavior.
5. For every finding, record: severity, exact `file:line` citation, what is wrong, a concrete failure scenario, and a concrete suggested fix.
6. Separate confirmed defects from questions or suspicions. Do not present guesses as findings.
7. Summarize the architecture briefly so a reader can place each finding.
8. End with a prioritized list: highest risk first.

## Output Rules

- Every finding must cite a real file and line you actually read.
- Do not claim to have run tests or changed files.
- Do not include speculative rewrites; keep fixes small and specific.
- If you find no issues in an area, say what you checked.
