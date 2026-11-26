# Agent task queue

One line per task. Owner edits its own row. Status: open | active | review | done | blocked.
File locks live in `.agents/locks.json` (`owner`: claude | codex). Release locks when a task reaches done.

| ID | Owner | Status | Mode | Files | Summary |
|----|-------|--------|------|-------|---------|
| T-001 | codex | done | read | — | Bridge test: read-only review of tools/agent-bridge/codex-bridge.cjs |
