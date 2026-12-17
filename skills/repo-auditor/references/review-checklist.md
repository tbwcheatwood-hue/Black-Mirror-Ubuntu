# Repository Review Checklist

Use this checklist on demand while auditing. Cite `file:line` for every confirmed finding.

## Trust boundaries

- Trace untrusted input from the entry point to each side effect.
- Check authentication, authorization, and token handling on every IPC or RPC handler.
- Verify path handling rejects traversal, absolute paths, NUL bytes, and symlink escapes.

## Correctness and lifecycle

- Look for missing `await`, unhandled promise rejections, and race conditions.
- Check timers, listeners, child processes, and sockets for cleanup on stop and error paths.
- Confirm errors surface to the caller instead of being swallowed.

## Resource limits

- Check byte and count limits on files, requests, archives, and JSON payloads.
- Verify loops over external input have a hard cap or cancellation path.

## Tests and evidence

- Prefer concrete failure scenarios over stylistic opinions.
- Separate confirmed defects from open questions.
- Note risky behavior that has no direct test coverage.
