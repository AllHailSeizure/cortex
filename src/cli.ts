#!/usr/bin/env node
import { availableParallelism } from 'node:os';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stripVTControlCharacters } from 'node:util';
import { adapters } from './adapters/index.ts';
import { parseArgv } from './argv.ts';
import { runWorkflow } from './run.ts';
import { discussionBackend, openTranscript, runDiscussion, writeTranscript } from './discuss.ts';
import type { RunOptions } from './types.ts';

const HELP = `cortex — model-agnostic workflow orchestration

Usage:
  cortex run <script.js> [options] [-- <args passed to the agent CLI>]
  cortex discuss "<topic>" [--agents 3] [--rounds 2] [--adapter codex]
  cortex adapters
  cortex --help

Options:
  -a, --adapter <name>    Backend: claude | codex | cursor        (default: claude)
  -m, --model <model>     Model passed through to the backend
  -c, --concurrency <n>   Max agents in flight                    (default: cpus-2, max 8)
      --args <json|@file> Value exposed to the script as \`args\`
      --cwd <dir>         Working directory for agents            (default: .)
      --timeout <seconds> Per-agent timeout                       (default: 600)
      --retries <n>       Extra attempts per agent                (default: 1)
      --journal <dir>     Write per-agent JSONL                   (default: .cortex/runs)
      --no-journal        Disable the journal
      --no-worktree       Run against the checkout directly instead of an isolated git worktree
      --dry-run           Stub every agent; exercise control flow only
  -q, --quiet             Suppress progress output
      --json              Print the workflow return value as JSON

Exit codes:
  0  green    every agent and every verify() check passed
  1  red      a check failed or an agent failed — reported, never auto-repaired
  2           usage error
  3           cortex itself crashed

Every run defaults to an isolated git worktree at .cortex/worktrees/<workflow-name> on its own
branch (cortex/<workflow-name>) — the workflow script's own file/process side effects, not just
agent() calls, run there instead of in your checkout. It's one slot per workflow file, not per
run: running the same script again tears down and recreates it, so it's left in place when a
run ends but nothing merges back automatically. A .cortex/config file (JSON) can set
{"worktree": false} to change the default, or {"worktreeSetup": "<command>"} to run once inside
a fresh worktree before the workflow starts (e.g. "npm install").

Individual agent() calls take a "cone" — the list of paths that call may see. Cortex runs it in
a sparse worktree holding only those paths, so everything else is absent from disk rather than
merely discouraged, and folds the result back as a patch. A "profile" ('editor' or 'reader')
adds the backend's own permission config on top. Agents never run tests: use verify() in the
workflow to run checks from the orchestrator instead.
`;

function main(argv: string[]): Promise<number> {
  const command = argv[0];
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(HELP);
    return Promise.resolve(0);
  }
  if (command === 'adapters') {
    for (const adapter of Object.values(adapters)) {
      const status = adapter.verified ? 'verified' : 'unverified';
      process.stdout.write(`${adapter.name.padEnd(8)} ${adapter.binary.padEnd(14)} ${status}\n`);
    }
    return Promise.resolve(0);
  }
  if (command === 'discuss') return discussCommand(argv.slice(1));
  if (command !== 'run') {
    process.stderr.write(`unknown command "${command}"\n\n${HELP}`);
    return Promise.resolve(2);
  }
  return runCommand(argv.slice(1));
}

async function runCommand(argv: string[]): Promise<number> {
  const { positionals, flags, passthrough } = parseArgv(argv);
  const scriptPath = positionals[0];
  if (!scriptPath) {
    process.stderr.write('cortex run needs a workflow script path\n');
    return 2;
  }

  const journal = flags.has('no-journal') ? undefined : String(flags.get('journal') ?? '.cortex/runs');

  const options: RunOptions = {
    scriptPath: resolve(scriptPath),
    adapter: String(flags.get('adapter') ?? flags.get('a') ?? 'claude'),
    args: parseArgsValue(flags.get('args')),
    cwd: resolve(String(flags.get('cwd') ?? process.cwd())),
    concurrency: Number(flags.get('concurrency') ?? flags.get('c') ?? defaultConcurrency()),
    model: flags.get('model') ?? flags.get('m'),
    timeoutMs: Number(flags.get('timeout') ?? 600) * 1000,
    retries: Number(flags.get('retries') ?? 1),
    dryRun: flags.has('dry-run'),
    journalDir: journal,
    quiet: flags.has('quiet') || flags.has('q'),
    worktree: flags.has('no-worktree') ? false : undefined,
  };

  const summary = await runWorkflow(options, passthrough);

  if (summary.worktree) {
    process.stderr.write(`worktree: ${summary.worktree.path} (branch ${summary.worktree.branch})\n`);
  }

  if (flags.has('json') || options.quiet) {
    process.stdout.write(`${JSON.stringify(summary.value ?? null, null, 2)}\n`);
  } else if (summary.value !== undefined) {
    process.stdout.write(`${format(summary.value)}\n`);
  }

  return summary.status === 'red' ? 1 : 0;
}

const DISCUSS_HELP = `Usage: cortex discuss "<topic>" [options]

  -a, --adapter <name>  claude | codex | cursor (default: claude)
  -m, --model <name>    Use the same model for every peer
      --agents <n>      Number of peers, 2–8 (default: 3)
      --rounds <n>      Turns per peer, 1–5 (default: 2)
      --timeout <sec>   Per-turn timeout, 1–3600 (default: 120)
      --interactive    Pause between rounds: add a message, Enter to skip, /stop to end
      --prompt-briefs  With --interactive, ask for one optional private brief per peer
      --briefs-file <path>  JSON array of briefs in peer order (one string per peer)
      --independent    Give each peer only its own prior turns, for a matched comparison
      --transcript <path>  New JSONL file (default: .cortex/discussions/<id>.jsonl)
      --dry-run        Use placeholder replies without contacting a backend
`;

async function discussCommand(argv: string[]): Promise<number> {
  const { positionals, flags, passthrough } = parseArgv(argv);
  if (flags.has('help') || flags.has('h')) {
    process.stdout.write(DISCUSS_HELP);
    return 0;
  }
  const valueFlags = ['adapter', 'a', 'model', 'm', 'agents', 'rounds', 'timeout', 'transcript', 'briefs-file'];
  const toggles = ['interactive', 'independent', 'dry-run', 'prompt-briefs'];
  const invalid = [...flags].find(([key, value]) =>
    !(valueFlags.includes(key) && value && !value.startsWith('-')) &&
    !(toggles.includes(key) && value === undefined));
  const number = (key: string, fallback: number) => Number(flags.get(key) ?? fallback);
  const agents = number('agents', 3);
  const rounds = number('rounds', 2);
  const timeout = number('timeout', 120);
  const adapter = flags.get('adapter') ?? flags.get('a') ?? 'claude';
  const interactive = flags.has('interactive');
  const independent = flags.has('independent');
  const promptBriefs = flags.has('prompt-briefs');
  const briefsFile = flags.get('briefs-file');
  const topic = positionals.join(' ').trim();
  const within = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;
  if (invalid || !topic || passthrough.length || !within(agents, 2, 8) || !within(rounds, 1, 5) ||
    !within(timeout, 1, 3600) || !Object.hasOwn(adapters, adapter) ||
    (interactive && (independent || !process.stdin.isTTY)) || (promptBriefs && (!interactive || briefsFile))) {
    process.stderr.write(`Invalid discussion options. Interactive mode needs a terminal and a shared room.\n\n${DISCUSS_HELP}`);
    return 2;
  }

  const peers = Array.from({ length: agents }, (_, i) => `Peer ${i + 1}`);
  let briefs: string[] | undefined;
  if (briefsFile) {
    try {
      const values: unknown = JSON.parse(readFileSync(resolve(briefsFile), 'utf8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(values) || values.length !== agents || values.some((v) => typeof v !== 'string')) {
        throw new Error('invalid brief list');
      }
      briefs = values.map((v: string) => v.trim());
    } catch {
      process.stderr.write(`--briefs-file requires a readable JSON array of exactly ${agents} strings.\n`);
      return 2;
    }
  }
  const model = flags.get('model') ?? flags.get('m');
  const terminal = interactive ? createInterface({ input: process.stdin, output: process.stderr }) : null;
  const closed = terminal && new Promise<null>((done) => terminal.once('close', () => done(null)));
  const ask = async (question: string) => {
    if (!terminal || !closed) return null;
    const answer = await Promise.race([closed, terminal.question(question)]);
    return answer === null || answer.trim() === '/stop' ? null : answer;
  };
  if (promptBriefs) {
    briefs = [];
    for (const peer of peers) {
      const answer = await ask(`Private brief for ${peer} (Enter for none, /stop to cancel): `);
      if (answer === null) {
        terminal?.close();
        return 0;
      }
      briefs.push(answer.trim());
    }
  }
  const options = { topic, rounds, independent, peers, briefs };
  let backend: ReturnType<typeof discussionBackend> | undefined;
  try {
    backend = discussionBackend(adapter, model, timeout * 1000, flags.has('dry-run'));
    const transcript = openTranscript(options, adapter, model, flags.get('transcript'));
    process.stderr.write(`Transcript: ${transcript}\n`);
    const status = await runDiscussion(options, backend.respond, (message) => {
      writeTranscript(transcript, { type: 'message', ...message });
      process.stdout.write(`\n[${message.round}] ${message.speaker}: ${stripVTControlCharacters(message.text)}\n`);
    }, terminal ? () => ask('\nYour turn (Enter to skip, /stop to end): ') : undefined).catch((error) => {
      writeTranscript(transcript, { type: 'end', status: 'failed' });
      throw error;
    });
    writeTranscript(transcript, { type: 'end', status });
    return 0;
  } finally {
    terminal?.close();
    backend?.close();
  }
}

function parseArgsValue(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  const text = raw.startsWith('@') ? readFileSync(resolve(raw.slice(1)), 'utf8') : raw;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function defaultConcurrency(): number {
  return Math.max(1, Math.min(8, availableParallelism() - 2));
}

function format(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    // Exit 3, not 1: a crash and a red run are different events, and a wrapper should be able
    // to tell "the work is broken" from "cortex itself fell over".
    process.stderr.write(`cortex: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 3;
  });
