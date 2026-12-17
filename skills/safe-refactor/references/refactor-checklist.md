# Refactor Safety Checklist

Use this checklist before and after each small refactor step.

## Before the step

- Record the passing test baseline and the exact command that produced it.
- List the public contracts that must not change: APIs, config keys, defaults, and error messages.
- Identify every caller of the code being moved or renamed.

## During the step

- Keep one mechanical change per step: rename, extract, move, or deduplicate.
- Do not mix formatting churn or behavior fixes into the same step.
- Check that imports and references were updated together.

## After the step

- Run the focused tests for the touched area.
- Inspect `git diff` for accidental edits, leftover debug code, or dead code.
- Confirm no test was skipped, weakened, or deleted.
- Run the broader suite after the final step in the series.
