#!/usr/bin/env node
import { listSessions, query } from '@anthropic-ai/claude-agent-sdk';
import type {
    CanUseTool,
    Options,
    PermissionMode,
    PermissionResult,
    PermissionUpdate,
    Query,
    SDKMessage,
    SDKResultMessage,
    SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { z } from 'zod';

const pkg = createRequire(import.meta.url)('../package.json') as { name: string; version: string };

const MAX_WAIT_MS = 3_600_000;
const DEFAULT_RUN_TIMEOUT_MS = 600_000;
const DEFAULT_SESSION_WAIT_MS = 300_000;
const DEFAULT_EVENT_CHARS = 8_000;
const MAX_EVENTS = 1_000;
const MAX_EVENT_TEXT = 2_000;
const STDERR_LINES = 20;

// Variables that tie a process to the Claude Code session hosting this MCP server (for example its
// messaging socket and token). Sessions started here are independent, so they must not inherit them.
const PARENT_SESSION_ENV = [
    'CLAUDECODE',
    'CLAUDE_PID',
    'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_CHILD_SESSION',
    'CLAUDE_CODE_SESSION_ATTENDED',
    'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_EXECPATH',
    'CLAUDE_CODE_MESSAGING_SOCKET',
    'CLAUDE_CODE_MESSAGING_TOKEN',
    'CLAUDE_CODE_SSE_PORT',
];

function log(msg: string): void {
    process.stderr.write(`[claude-code-terminal-mcp ${new Date().toISOString()}] ${msg}\n`);
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function truncate(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max)}… [${text.length - max} more chars]` : text;
}

function jsonText(value: unknown): string {
    return JSON.stringify(value, null, 2);
}

function textResult(value: unknown, isError = false) {
    return { content: [{ type: 'text' as const, text: typeof value === 'string' ? value : jsonText(value) }], isError };
}

function childEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !PARENT_SESSION_ENV.includes(key)) env[key] = value;
    }
    env.CLAUDE_AGENT_SDK_CLIENT_APP = `${pkg.name}/${pkg.version}`;
    // Emits session_state_changed, the authoritative signal that a turn is over.
    env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1';
    return env;
}

function resolveCwd(cwd?: string): string {
    const resolved = path.resolve(cwd || process.cwd());
    if (!existsSync(resolved)) throw new Error(`Working directory does not exist: ${resolved}`);
    return resolved;
}

function claudeExecutable(configured?: string): string | undefined {
    const value = configured?.trim() || process.env.CLAUDE_CODE_CLI_PATH?.trim();
    return value || undefined;
}

// Prompt input for a live session: user messages are pushed in as the calling agent sends them.
class MessageQueue implements AsyncIterable<SDKUserMessage> {
    private items: SDKUserMessage[] = [];
    private waiting?: (result: IteratorResult<SDKUserMessage, undefined>) => void;
    private ended = false;

    push(message: SDKUserMessage): void {
        if (this.ended) throw new Error('Session input is closed');
        if (this.waiting) {
            const resolve = this.waiting;
            this.waiting = undefined;
            resolve({ value: message, done: false });
        } else {
            this.items.push(message);
        }
    }

    end(): void {
        this.ended = true;
        if (this.waiting) {
            const resolve = this.waiting;
            this.waiting = undefined;
            resolve({ value: undefined, done: true });
        }
    }

    [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage, undefined> {
        return {
            next: () => {
                if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
                if (this.ended) return Promise.resolve({ value: undefined, done: true });
                return new Promise(resolve => { this.waiting = resolve; });
            },
        };
    }
}

type Approvals = 'caller' | 'none';
type SessionState = 'running' | 'needs_response' | 'idle' | 'closed';

interface PendingRequest {
    id: string;
    toolName: string;
    input: Record<string, unknown>;
    title?: string;
    description?: string;
    reason?: string;
    blockedPath?: string;
    suggestions?: PermissionUpdate[];
    createdAt: string;
    resolve: (result: PermissionResult) => void;
}

interface EventData {
    type: string;
    [key: string]: unknown;
}

interface SessionEvent extends EventData {
    seq: number;
}

interface Session {
    id: string;
    cwd: string;
    createdAt: string;
    approvals: Approvals;
    model?: string;
    query: Query;
    input: MessageQueue;
    // User messages sent whose turn has not finished yet.
    outstanding: Set<string>;
    pending: Map<string, PendingRequest>;
    nextRequest: number;
    events: SessionEvent[];
    nextSeq: number;
    readSeq: number;
    lastResult?: Record<string, unknown>;
    closed: boolean;
    error?: string;
    stderr: string[];
    listeners: Set<() => void>;
}

const sessions = new Map<string, Session>();

function sessionState(s: Session): SessionState {
    if (s.closed) return 'closed';
    if (s.pending.size) return 'needs_response';
    if (s.outstanding.size) return 'running';
    return 'idle';
}

function notify(s: Session): void {
    for (const listener of [...s.listeners]) listener();
}

function addEvent(s: Session, event: EventData): void {
    s.events.push({ seq: s.nextSeq++, ...event });
    if (s.events.length > MAX_EVENTS) s.events.splice(0, s.events.length - MAX_EVENTS);
}

// Resolves once the session stops running (turn over, needs a response, or closed), or after ms.
function waitForSettled(s: Session, ms: number): Promise<void> {
    if (ms <= 0 || sessionState(s) !== 'running') return Promise.resolve();
    return new Promise(resolve => {
        const done = () => {
            clearTimeout(timer);
            s.listeners.delete(check);
            resolve();
        };
        const check = () => { if (sessionState(s) !== 'running') done(); };
        const timer = setTimeout(done, ms);
        s.listeners.add(check);
    });
}

function summarizeToolInput(tool: string, input: unknown): string {
    const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const pick = (key: string) => (typeof obj[key] === 'string' ? obj[key] as string : undefined);
    const short = pick('command') ?? pick('file_path') ?? pick('pattern') ?? pick('url') ?? pick('description');
    return truncate(short ?? JSON.stringify(obj), 300);
}

function blockText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(b => (b && typeof b === 'object' && 'text' in b && typeof b.text === 'string' ? b.text : '')).join('\n');
    }
    return '';
}

function summarizeResult(r: SDKResultMessage): Record<string, unknown> {
    const success = r.subtype === 'success';
    return {
        subtype: r.subtype,
        is_error: r.is_error,
        result: success ? r.result : undefined,
        structured_output: success ? r.structured_output : undefined,
        errors: success ? undefined : r.errors,
        stop_reason: r.stop_reason,
        num_turns: r.num_turns,
        duration_ms: r.duration_ms,
        total_cost_usd: r.total_cost_usd,
        permission_denials: r.permission_denials.length
            ? r.permission_denials.map(d => ({ tool: d.tool_name, input: summarizeToolInput(d.tool_name, d.tool_input) }))
            : undefined,
    };
}

function handleMessage(s: Session, msg: SDKMessage): void {
    switch (msg.type) {
        case 'system':
            if (msg.subtype === 'init') {
                // Claude Code repeats init on every turn; report it once, and again only if the model changes.
                if (s.model !== msg.model) {
                    addEvent(s, { type: 'init', model: msg.model, permission_mode: msg.permissionMode, claude_code_version: msg.claude_code_version });
                }
                s.model = msg.model;
            } else if (msg.subtype === 'session_state_changed' && msg.state === 'idle') {
                s.outstanding.clear();
            }
            break;
        case 'assistant':
            // Subagent internals are noise for the caller; their outcome arrives as the parent's tool result.
            if (msg.parent_tool_use_id) break;
            for (const block of msg.message.content) {
                if (block.type === 'text' && block.text.trim()) {
                    addEvent(s, { type: 'assistant', text: truncate(block.text, MAX_EVENT_TEXT) });
                } else if (block.type === 'tool_use') {
                    addEvent(s, { type: 'tool_use', tool: block.name, tool_use_id: block.id, input: summarizeToolInput(block.name, block.input) });
                }
            }
            if (msg.error) addEvent(s, { type: 'error', error: msg.error });
            break;
        case 'user': {
            if (msg.parent_tool_use_id) break;
            const content = msg.message.content;
            if (!Array.isArray(content)) break;
            for (const block of content) {
                if (block.type === 'tool_result' && block.is_error) {
                    addEvent(s, { type: 'tool_error', tool_use_id: block.tool_use_id, text: truncate(blockText(block.content), 500) });
                }
            }
            break;
        }
        case 'result': {
            s.lastResult = summarizeResult(msg);
            // The final answer is in result; drop its copy from the events.
            const last = s.events[s.events.length - 1];
            if (msg.subtype === 'success' && msg.result && last?.type === 'assistant') s.events.pop();
            addEvent(s, { type: 'result', subtype: msg.subtype, is_error: msg.is_error });
            const finished = msg.user_message_uuids ?? (msg.user_message_uuid ? [msg.user_message_uuid] : []);
            const known = finished.filter(id => s.outstanding.has(id));
            if (known.length) {
                for (const id of known) s.outstanding.delete(id);
            } else {
                const oldest = s.outstanding.values().next();
                if (!oldest.done) s.outstanding.delete(oldest.value);
            }
            break;
        }
        default:
            return;
    }
    notify(s);
}

async function consume(s: Session): Promise<void> {
    try {
        for await (const msg of s.query) handleMessage(s, msg);
    } catch (err) {
        s.error = errorMessage(err);
        if (s.stderr.length) s.error += `\nstderr:\n${s.stderr.join('\n')}`;
    } finally {
        s.closed = true;
        s.outstanding.clear();
        for (const req of [...s.pending.values()]) req.resolve({ behavior: 'deny', message: 'The session was closed.' });
        addEvent(s, { type: 'closed', error: s.error });
        notify(s);
    }
}

function sendMessage(s: Session, text: string): void {
    if (s.closed) throw new Error(`Session ${s.id} is closed`);
    const uuid = randomUUID();
    s.outstanding.add(uuid);
    try {
        s.input.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid });
    } catch (err) {
        s.outstanding.delete(uuid);
        throw err;
    }
}

function describeRequest(req: PendingRequest): Record<string, unknown> {
    return {
        request_id: req.id,
        tool: req.toolName,
        title: req.title,
        description: req.description,
        reason: req.reason,
        blocked_path: req.blockedPath,
        questions: req.toolName === 'AskUserQuestion' ? req.input.questions : undefined,
        input: req.toolName === 'AskUserQuestion' ? undefined : truncate(JSON.stringify(req.input), 4_000),
        can_always_allow: req.suggestions?.length ? true : undefined,
        created_at: req.createdAt,
    };
}

// Returns the session's state plus the events since the previous snapshot, newest kept within maxChars.
function snapshot(s: Session, maxChars = DEFAULT_EVENT_CHARS): Record<string, unknown> {
    const fresh = s.events.filter(e => e.seq > s.readSeq);
    s.readSeq = s.nextSeq - 1;
    const events: EventData[] = [];
    let used = 0;
    for (let i = fresh.length - 1; i >= 0; i--) {
        const { seq: _seq, ...event } = fresh[i];
        const size = JSON.stringify(event).length;
        if (events.length && used + size > maxChars) break;
        events.unshift(event);
        used += size;
    }
    const state = sessionState(s);
    return {
        session_id: s.id,
        state,
        model: s.model,
        cwd: s.cwd,
        pending_requests: s.pending.size ? [...s.pending.values()].map(describeRequest) : undefined,
        events,
        omitted_events: fresh.length > events.length ? fresh.length - events.length : undefined,
        result: state === 'idle' || state === 'closed' ? s.lastResult : undefined,
        error: s.error,
    };
}

const permissionModes = ['default', 'acceptEdits', 'plan', 'dontAsk', 'auto', 'bypassPermissions'] as const;

const startShape = {
    prompt: z.string().min(1).describe('The task or message for Claude.'),
    cwd: z.string().optional().describe('Working directory Claude works in. Defaults to this server\'s working directory.'),
    model: z.string().optional().describe('Model alias or ID, for example "opus", "sonnet" or "claude-opus-5-5". Defaults to the Claude Code default.'),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional().describe('How much effort Claude puts into the work.'),
    permission_mode: z.enum(permissionModes).optional().describe('Permission mode. "acceptEdits" lets Claude edit files without asking, "plan" only plans, "dontAsk" denies anything not pre-approved, "auto" has a classifier decide, "bypassPermissions" allows everything (only in an isolated environment the user approved). Defaults to the user\'s Claude Code settings.'),
    approvals: z.enum(['caller', 'none']).optional().describe('Who answers permission prompts and questions Claude asks. "caller": the session pauses with state "needs_response" and you answer with claude_session_respond. "none": anything not allowed by permission_mode, allowed_tools or settings is denied automatically.'),
    allowed_tools: z.array(z.string()).optional().describe('Permission rules that run without asking, for example ["Read", "Edit", "Bash(npm test:*)"].'),
    disallowed_tools: z.array(z.string()).optional().describe('Tools or rules that are always denied, for example ["WebFetch", "Bash(git push:*)"].'),
    tools: z.array(z.string()).optional().describe('Restrict the built-in tools to this list, for example ["Read", "Grep", "Glob"]. [] disables all built-in tools.'),
    add_dirs: z.array(z.string()).optional().describe('Additional directories Claude may access.'),
    system_prompt: z.string().optional().describe('Replace Claude Code\'s system prompt entirely.'),
    append_system_prompt: z.string().optional().describe('Text appended to Claude Code\'s system prompt.'),
    agent: z.string().optional().describe('Name of a Claude Code agent (from .claude/agents or settings) to run the main conversation as.'),
    mcp_servers: z.record(z.string(), z.record(z.string(), z.unknown())).optional().describe('Extra MCP servers for Claude, keyed by name, in Claude Code\'s .mcp.json format.'),
    settings: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe('Claude Code settings: a settings file path or a settings object, applied on top of the user\'s settings.'),
    setting_sources: z.array(z.enum(['user', 'project', 'local'])).optional().describe('Which settings files to load. Defaults to all, like Claude Code. [] loads none (no CLAUDE.md, hooks or project permissions).'),
    max_turns: z.number().int().min(1).optional().describe('Maximum agentic turns before Claude stops.'),
    max_budget_usd: z.number().positive().optional().describe('Stop once API spend reaches this many US dollars.'),
    output_schema: z.record(z.string(), z.unknown()).optional().describe('JSON Schema for the final answer. The result then carries structured_output matching it.'),
    resume: z.string().optional().describe('Session ID of an earlier conversation to continue, including one from a previous run of this server.'),
    fork_session: z.boolean().optional().describe('With resume: continue in a new session ID and leave the original conversation unchanged.'),
    claude_executable: z.string().optional().describe('Path to a Claude Code executable to use instead of the one bundled with the Agent SDK. Defaults to CLAUDE_CODE_CLI_PATH.'),
};

type StartParams = {
    [K in keyof typeof startShape]: z.infer<(typeof startShape)[K]>;
};

function openSession(p: StartParams, defaultApprovals: Approvals): Session {
    let id: string;
    let sessionId: string | undefined;
    if (p.resume && !p.fork_session) {
        id = p.resume;
    } else {
        id = randomUUID();
        sessionId = id;
    }
    if (sessions.has(id)) {
        throw new Error(`Session ${id} is already open in this server. Use claude_session_send to continue it.`);
    }

    const cwd = resolveCwd(p.cwd);
    const approvals = p.approvals ?? defaultApprovals;
    const input = new MessageQueue();
    const stderr: string[] = [];
    let session: Session | undefined;

    const canUseTool: CanUseTool = (toolName, toolInput, opts) => new Promise<PermissionResult>(resolve => {
        const s = session!;
        const reqId = `r${++s.nextRequest}`;
        const finish = (result: PermissionResult) => {
            if (!s.pending.delete(reqId)) return;
            resolve(result);
            notify(s);
        };
        s.pending.set(reqId, {
            id: reqId,
            toolName,
            input: toolInput,
            title: opts.title,
            description: opts.description,
            reason: opts.decisionReason,
            blockedPath: opts.blockedPath,
            suggestions: opts.suggestions,
            createdAt: new Date().toISOString(),
            resolve: finish,
        });
        opts.signal.addEventListener('abort', () => finish({ behavior: 'deny', message: 'The request was cancelled.' }), { once: true });
        addEvent(s, { type: 'needs_response', request_id: reqId, tool: toolName });
        notify(s);
    });

    const options: Options = {
        cwd,
        env: childEnv(),
        model: p.model,
        effort: p.effort,
        permissionMode: p.permission_mode as PermissionMode | undefined,
        allowDangerouslySkipPermissions: p.permission_mode === 'bypassPermissions' ? true : undefined,
        allowedTools: p.allowed_tools,
        disallowedTools: p.disallowed_tools,
        tools: p.tools,
        additionalDirectories: p.add_dirs?.map(dir => path.resolve(cwd, dir)),
        systemPrompt: p.system_prompt !== undefined
            ? { type: 'custom', prompt: p.system_prompt, snapshot: true }
            : { type: 'preset', preset: 'claude_code', append: p.append_system_prompt, snapshot: true },
        agent: p.agent,
        mcpServers: p.mcp_servers as Options['mcpServers'],
        settings: p.settings as Options['settings'],
        settingSources: p.setting_sources,
        maxTurns: p.max_turns,
        maxBudgetUsd: p.max_budget_usd,
        outputFormat: p.output_schema ? { type: 'json_schema', schema: p.output_schema } : undefined,
        resume: p.resume,
        forkSession: p.resume ? p.fork_session : undefined,
        sessionId,
        pathToClaudeCodeExecutable: claudeExecutable(p.claude_executable),
        stderr: data => {
            stderr.push(...data.split('\n').filter(line => line.trim()));
            if (stderr.length > STDERR_LINES) stderr.splice(0, stderr.length - STDERR_LINES);
        },
        ...(approvals === 'caller' ? { canUseTool } : { permissionPrompts: 'none' as const }),
    };

    session = {
        id,
        cwd,
        createdAt: new Date().toISOString(),
        approvals,
        query: query({ prompt: input, options }),
        input,
        outstanding: new Set(),
        pending: new Map(),
        nextRequest: 0,
        events: [],
        nextSeq: 1,
        readSeq: 0,
        closed: false,
        stderr,
        listeners: new Set(),
    };
    sessions.set(id, session);
    void consume(session);
    sendMessage(session, p.prompt);
    return session;
}

function closeSession(s: Session): void {
    s.input.end();
    try { s.query.close(); } catch { /* already closed */ }
    sessions.delete(s.id);
}

function getSession(id: string): Session {
    const s = sessions.get(id);
    if (!s) throw new Error(`Unknown session ${id}. It may have been closed or this server restarted; pass it as resume to claude_session_start to continue the conversation.`);
    return s;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); }),
    ]).finally(() => clearTimeout(timer));
}

const server = new McpServer({
    name: 'Claude Code Terminal',
    version: pkg.version,
    title: 'Claude Code Terminal',
    description: 'Delegate coding tasks to Claude through the Claude Agent SDK.',
    icons: [{ src: `https://unpkg.com/${pkg.name}@${pkg.version}/icon.png`, mimeType: 'image/png' }],
}, {
    instructions: `Hand work to Claude, a coding agent with file, shell and web tools, running through the Claude Agent SDK.

- claude_run: give Claude a task and get its final answer. Nobody answers permission prompts, so grant what the task needs with permission_mode (for example acceptEdits) or allowed_tools; anything else is denied and listed in result.permission_denials. The result has a session_id: pass it as resume to claude_run or claude_session_start for a follow-up in the same conversation.
- claude_session_start opens a live session for multi-step work. Each call waits until Claude's turn is over (state "idle", with result), Claude needs you (state "needs_response"), or wait_ms passes (state "running": call claude_session_wait). Follow up with claude_session_send.
- With approvals "caller" (the default for sessions), permission prompts and questions Claude asks come to you as pending_requests. Answer each with claude_session_respond: allow or deny, and for an AskUserQuestion request, allow with answers.

Every session result lists the events since your previous call: Claude's text, tool calls and errors. Close sessions you no longer need with claude_session_close; conversations stay on disk and can be resumed. Use permission_mode bypassPermissions only when the user asked for it in an isolated environment.`,
});

const waitShape = (defaultMs: number) => z.number().int().min(0).max(MAX_WAIT_MS).optional().default(defaultMs)
    .describe('Maximum milliseconds to wait for Claude\'s turn to end or for Claude to need a response. 0 returns at once.');
const maxCharsShape = z.number().int().min(500).max(200_000).optional().default(DEFAULT_EVENT_CHARS)
    .describe('Maximum characters of events to return; the newest are kept.');
const sessionIdShape = z.string().describe('Session ID returned by claude_run or claude_session_start.');

server.registerTool(
    'claude_check',
    {
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description: 'Check that Claude can start: reports the Claude Code version, the account or API key in use, and the available models and agents. Makes no model request.',
        inputSchema: {
            cwd: z.string().optional().describe('Working directory to check from. Defaults to this server\'s working directory.'),
            claude_executable: startShape.claude_executable,
        },
    },
    async ({ cwd, claude_executable }) => {
        const input = new MessageQueue();
        let q: Query | undefined;
        try {
            q = query({
                prompt: input,
                options: {
                    cwd: resolveCwd(cwd),
                    env: childEnv(),
                    pathToClaudeCodeExecutable: claudeExecutable(claude_executable),
                    permissionPrompts: 'none',
                    persistSession: false,
                },
            });
            const drain = q;
            void (async () => { try { for await (const _ of drain) { /* discard */ } } catch { /* reported below */ } })();
            const init = await withTimeout(q.initializationResult(), 60_000, 'Starting Claude Code');
            return textResult({
                sdk: pkg.name,
                claude_code_version: init.claude_code_version,
                account: init.account,
                models: init.models.map(m => ({ value: m.value, name: m.displayName })),
                agents: init.agents.map(a => a.name),
            });
        } catch (err) {
            return textResult(`Claude could not start: ${errorMessage(err)}`, true);
        } finally {
            input.end();
            q?.close();
        }
    },
);

server.registerTool(
    'claude_run',
    {
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Give Claude a task and wait for its final answer. By default no one answers permission prompts, so grant tools up front with permission_mode or allowed_tools. If the task outlasts timeout_ms, or approvals is "caller" and Claude needs a response, the session stays open and you continue with the claude_session_* tools.',
        inputSchema: {
            ...startShape,
            timeout_ms: waitShape(DEFAULT_RUN_TIMEOUT_MS),
            max_chars: maxCharsShape,
        },
    },
    async ({ timeout_ms, max_chars, ...params }) => {
        try {
            const s = openSession(params, 'none');
            await waitForSettled(s, timeout_ms);
            const state = sessionState(s);
            const result = snapshot(s, max_chars);
            if (state === 'idle' || state === 'closed') {
                closeSession(s);
                return textResult(result, state === 'closed' || s.lastResult?.is_error === true);
            }
            return textResult({ ...result, note: state === 'running' ? 'Still running: call claude_session_wait.' : 'Claude needs a response: call claude_session_respond.' });
        } catch (err) {
            return textResult(`claude_run failed: ${errorMessage(err)}`, true);
        }
    },
);

server.registerTool(
    'claude_session_start',
    {
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Open a live Claude session with a first message and wait for the turn to end or for Claude to need a response. Permission prompts and questions come back as pending_requests unless approvals is "none".',
        inputSchema: {
            ...startShape,
            wait_ms: waitShape(DEFAULT_SESSION_WAIT_MS),
            max_chars: maxCharsShape,
        },
    },
    async ({ wait_ms, max_chars, ...params }) => {
        try {
            const s = openSession(params, 'caller');
            await waitForSettled(s, wait_ms);
            return textResult(snapshot(s, max_chars));
        } catch (err) {
            return textResult(`Failed to start session: ${errorMessage(err)}`, true);
        }
    },
);

server.registerTool(
    'claude_session_send',
    {
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Send a follow-up message to a live session and wait for the turn to end or for Claude to need a response. A message sent while Claude is still working is queued for after the current turn.',
        inputSchema: {
            session_id: sessionIdShape,
            prompt: z.string().min(1).describe('The message for Claude.'),
            permission_mode: z.enum(permissionModes).optional().describe('Switch the permission mode before sending.'),
            model: z.string().optional().describe('Switch the model before sending.'),
            wait_ms: waitShape(DEFAULT_SESSION_WAIT_MS),
            max_chars: maxCharsShape,
        },
    },
    async ({ session_id, prompt, permission_mode, model, wait_ms, max_chars }) => {
        try {
            const s = getSession(session_id);
            if (permission_mode) await s.query.setPermissionMode(permission_mode as PermissionMode);
            if (model) await s.query.setModel(model);
            sendMessage(s, prompt);
            await waitForSettled(s, wait_ms);
            return textResult(snapshot(s, max_chars));
        } catch (err) {
            return textResult(`Failed to send message: ${errorMessage(err)}`, true);
        }
    },
);

server.registerTool(
    'claude_session_wait',
    {
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        description: 'Wait for a live session\'s turn to end or for Claude to need a response, then return its state and the events since your previous call. Returns at once if Claude is not running.',
        inputSchema: {
            session_id: sessionIdShape,
            wait_ms: waitShape(DEFAULT_SESSION_WAIT_MS),
            max_chars: maxCharsShape,
        },
    },
    async ({ session_id, wait_ms, max_chars }) => {
        try {
            const s = getSession(session_id);
            await waitForSettled(s, wait_ms);
            return textResult(snapshot(s, max_chars));
        } catch (err) {
            return textResult(errorMessage(err), true);
        }
    },
);

server.registerTool(
    'claude_session_respond',
    {
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Answer a pending request from a session: allow or deny a tool call, or answer a question Claude asked (AskUserQuestion: decision "allow" with answers). Then wait like claude_session_wait.',
        inputSchema: {
            session_id: sessionIdShape,
            request_id: z.string().describe('request_id from pending_requests.'),
            decision: z.enum(['allow', 'deny']),
            message: z.string().optional().describe('With deny: the reason or what to do instead, shown to Claude.'),
            interrupt: z.boolean().optional().default(false).describe('With deny: also stop Claude\'s current turn.'),
            answers: z.record(z.string(), z.string()).optional().describe('For AskUserQuestion: question text mapped to the chosen option label, or your own answer. Separate several choices with commas.'),
            updated_input: z.record(z.string(), z.unknown()).optional().describe('With allow: replacement input for the tool call.'),
            always_allow: z.boolean().optional().default(false).describe('With allow: also allow matching calls for the rest of this session, when the request has can_always_allow.'),
            wait_ms: waitShape(DEFAULT_SESSION_WAIT_MS),
            max_chars: maxCharsShape,
        },
    },
    async ({ session_id, request_id, decision, message, interrupt, answers, updated_input, always_allow, wait_ms, max_chars }) => {
        try {
            const s = getSession(session_id);
            const req = s.pending.get(request_id);
            if (!req) throw new Error(`No pending request ${request_id} in session ${session_id}`);
            if (decision === 'allow') {
                let updatedInput = updated_input ?? req.input;
                if (answers) updatedInput = { ...updatedInput, answers };
                req.resolve({
                    behavior: 'allow',
                    updatedInput,
                    // Keep "always allow" to this session instead of writing it to the user's settings files.
                    updatedPermissions: always_allow && req.suggestions?.length
                        ? req.suggestions.map(update => ({ ...update, destination: 'session' }) as PermissionUpdate)
                        : undefined,
                });
            } else {
                req.resolve({ behavior: 'deny', message: message || 'The calling agent denied this request.', interrupt });
            }
            await waitForSettled(s, wait_ms);
            return textResult(snapshot(s, max_chars));
        } catch (err) {
            return textResult(`Failed to respond: ${errorMessage(err)}`, true);
        }
    },
);

server.registerTool(
    'claude_session_interrupt',
    {
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        description: 'Stop Claude\'s current turn. The session stays open for further messages.',
        inputSchema: {
            session_id: sessionIdShape,
            wait_ms: waitShape(15_000),
            max_chars: maxCharsShape,
        },
    },
    async ({ session_id, wait_ms, max_chars }) => {
        try {
            const s = getSession(session_id);
            await s.query.interrupt();
            await waitForSettled(s, wait_ms);
            return textResult(snapshot(s, max_chars));
        } catch (err) {
            return textResult(`Failed to interrupt: ${errorMessage(err)}`, true);
        }
    },
);

server.registerTool(
    'claude_session_close',
    {
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        description: 'Close a live session and stop its Claude process. The conversation stays on disk; pass its session_id as resume to continue later.',
        inputSchema: { session_id: sessionIdShape },
    },
    async ({ session_id }) => {
        try {
            const s = getSession(session_id);
            const wasRunning = sessionState(s) !== 'idle' && !s.closed;
            closeSession(s);
            return textResult(`Closed session ${session_id}${wasRunning ? ' (its turn was stopped)' : ''}.`);
        } catch (err) {
            return textResult(errorMessage(err), true);
        }
    },
);

server.registerTool(
    'claude_session_list',
    {
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description: 'List the live sessions in this server and, with saved_dir, the saved conversations for a project directory that can be resumed.',
        inputSchema: {
            saved_dir: z.string().optional().describe('Project directory whose saved conversations to list.'),
            limit: z.number().int().min(1).max(200).optional().default(20).describe('Maximum saved conversations to list, newest first.'),
        },
    },
    async ({ saved_dir, limit }) => {
        try {
            const live = [...sessions.values()].map(s => ({
                session_id: s.id,
                state: sessionState(s),
                cwd: s.cwd,
                model: s.model,
                approvals: s.approvals,
                created_at: s.createdAt,
                pending_requests: s.pending.size || undefined,
            }));
            const saved = saved_dir
                ? (await listSessions({ dir: resolveCwd(saved_dir), limit })).map(info => ({
                    session_id: info.sessionId,
                    title: info.customTitle ?? info.summary,
                    first_prompt: info.firstPrompt ? truncate(info.firstPrompt, 200) : undefined,
                    git_branch: info.gitBranch,
                    last_modified: new Date(info.lastModified).toISOString(),
                }))
                : undefined;
            return textResult({ live, saved });
        } catch (err) {
            return textResult(`Failed to list sessions: ${errorMessage(err)}`, true);
        }
    },
);

let shuttingDown = false;
function shutdown(reason: string): void {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Shutting down (${reason}); closing ${sessions.size} session(s)`);
    for (const s of [...sessions.values()]) closeSession(s);
    process.exit(0);
}

async function main(): Promise<void> {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    // Running Claude processes keep the event loop alive, so exit explicitly when the client goes away.
    process.stdin.on('end', () => shutdown('stdin closed'));
    process.stdin.on('close', () => shutdown('stdin closed'));
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
        process.on(signal, () => shutdown(signal));
    }
    log('Claude Code Terminal MCP server running on stdio');
}

main().catch(err => {
    process.stderr.write(`Fatal error: ${err}\n`);
    process.exit(1);
});
