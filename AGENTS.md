<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# No guessing

All design authority belongs to the human. **Never guess a design or implementation decision.** If anything is ambiguous — naming, behavior, data shapes, UX, defaults, scope boundaries, prompt wording — STOP and ask with the ask-user-question tool before proceeding. If you are "a little unsure," you are unsure: ask. A wrong guess is far more expensive than a question. Ask early, ask specific, one question per call.

Concretely: first investigate and plan rigorously (asking the user design questions along the way), get the plan approved by the user, and only then implement. Implementation should be mechanical execution of an approved plan — not interpretation.

# Task & Issue Tracking — Beads (`bd`)

Beads (`bd`) is the **native primary task, epic, and dependency tracking system** for this workspace (configured locally in stealth mode via `.git/info/exclude` so `.beads/` never leaks into git commits or upstream PRs).

- At the start of work, run `bd prime` (and `bd ready` / `bd list`) to load active epics, tasks, dependencies, and status.
- Track **all** non-trivial work, sub-tasks, blockers, and dependencies in `bd` (`bd create`, `bd dep add`, `bd update --status in_progress`, `bd close` with concrete notes/commit SHAs).
- Never rely solely on ephemeral chat memory for multi-step plans, guardrails, or deferred work — persist them as beads so future sessions and subagents share a single source of truth.
- Keep `.beads/` excluded from git (never force-add `.beads/` to commits or upstream PR branches).
