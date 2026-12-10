# @cynosure-mcp/claude-code-terminal

MCP server that lets other agents hand work to Claude. It runs Claude through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), the same agent loop and tools as Claude Code, so the calling agent gets structured results, live sessions it can follow up in, and permission requests it can answer, without screen scraping.

## Installation

```bash
npx @cynosure-mcp/claude-code-terminal
```

Or install globally:

```bash
npm install -g @cynosure-mcp/claude-code-terminal
claude-code-terminal
```

The Agent SDK ships its own Claude Code binary, so no separate Claude Code install is needed.

## Authentication

Set `ANTHROPIC_API_KEY` in the server's environment, or the Amazon Bedrock, Google Vertex AI or Microsoft Foundry variables described in the [Agent SDK quickstart](https://code.claude.com/docs/en/agent-sdk/quickstart). Without them, sessions use whatever credentials Claude Code on that machine already has. Run `claude_check` to see which account is in use.

## Tools

| Tool | Description |
| ---- | ----------- |
| `claude_check` | Report the Claude Code version, the account or API key in use, and the available models and agents. Makes no model request. |
| `claude_run` | Give Claude a task and wait for its final answer. |
| `claude_session_start` | Open a live session with a first message. |
| `claude_session_send` | Send a follow-up message to a live session, optionally switching permission mode or model first. |
| `claude_session_wait` | Wait for a live session's turn to end, or for Claude to need a response. |
| `claude_session_respond` | Allow or deny a pending tool call, or answer a question Claude asked. |
| `claude_session_interrupt` | Stop Claude's current turn and keep the session open. |
| `claude_session_close` | Close a live session. |
| `claude_session_list` | List live sessions, and saved conversations for a project directory. |

## How it works

`claude_run` is the simple path: it sends a task, waits up to `timeout_ms` (10 minutes by default) and returns Claude's answer in `result`, with the turn count, cost and any permission denials. Nobody answers permission prompts in a run, so grant what the task needs up front with `permission_mode` (for example `acceptEdits`) or `allowed_tools` (for example `["Edit", "Bash(npm test:*)"]`). If the task takes longer, the session stays open and the result says to continue with `claude_session_wait`.

Sessions are for multi-step work. Every session tool waits until one of these happens, then returns the session's `state`:

- `idle`: Claude finished its turn. `result` holds the answer.
- `needs_response`: Claude is waiting on you. `pending_requests` lists the tool calls to approve and the questions Claude asked.
- `running`: `wait_ms` passed first. Call `claude_session_wait` again.
- `closed`: the session ended. `error` says why if it failed.

Each response also lists the `events` since your previous call: Claude's text, tool calls and failed tool results.

### Permissions and questions

With `approvals: "caller"` (the default for sessions), anything Claude Code would ask a person comes back as a pending request. Answer it with `claude_session_respond`:

- `decision: "allow"`, optionally with `updated_input` to change the call, or `always_allow: true` to allow matching calls for the rest of the session.
- `decision: "deny"` with a `message` telling Claude why or what to do instead, and `interrupt: true` to also stop the turn.
- For an `AskUserQuestion` request: `decision: "allow"` with `answers`, mapping each question's text to the chosen option label or your own answer.

With `approvals: "none"` (the default for `claude_run`), those requests are denied automatically. `permission_mode`, `allowed_tools`, `disallowed_tools` and the user's Claude Code settings still apply in both cases.

### Continuing conversations

Conversations are saved like any Claude Code session. Pass a `session_id` as `resume` to `claude_run` or `claude_session_start` to continue it, including after this server restarts. Add `fork_session: true` to branch off without changing the original. `claude_session_list` with `saved_dir` lists the saved conversations for a project.

### Other options

`claude_run` and `claude_session_start` also accept `model`, `effort`, `system_prompt` or `append_system_prompt`, `agent`, extra `mcp_servers`, `settings` and `setting_sources`, `max_turns`, `max_budget_usd`, and `output_schema` (a JSON Schema; the result then carries `structured_output`). `claude_executable`, or the `CLAUDE_CODE_CLI_PATH` environment variable, points the SDK at a different Claude Code binary.

Sessions do not inherit the environment variables that tie a process to a Claude Code session hosting this server, such as its session ID and messaging socket.

## MCP Config

```json
{
  "mcpServers": {
    "claude-code-terminal": {
      "command": "npx",
      "args": ["@cynosure-mcp/claude-code-terminal"],
      "env": { "ANTHROPIC_API_KEY": "sk-ant-..." }
    }
  }
}
```

## Upgrading from 1.x

Version 2 replaces the PTY-driven terminal tools (`claude_print`, `start_claude_session`, `send_claude_input`, `read_claude_session`, and the others) with the tools above. There is no terminal screen to read any more, and `node-pty` is no longer needed, so installation no longer compiles native code.

## License

MIT
