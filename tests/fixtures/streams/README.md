`claude-live.jsonl` was RECORDED from a real `claude -p` run (Claude Code 2.1.325, scrubbed of ids, paths and
signatures) and copied from `agbossjs/agboss-examples` (`01-hello-agboss`, #963); `codex-text.jsonl` is the same
repository's `codex exec --json` fixture. The other files are written by hand from the vendors' documented
event shapes and are NOT recorded from a live run (a live run is the maintainer's call: account risk):

- `claude-tools.jsonl`: a session with tool calls, a subagent and a final `result`;
- `codex-tools.jsonl`: `command_execution`, `file_change` and a subagent item, two turns;
- `agy-session.jsonl`: `{ event: init | step_update | result }` as agbossjs/agboss#1221 describes it, the
  `step_update` tool shape is a guess to be confirmed by a recording.

Re-record before relying on a shape.
