import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDiscussion, type Message } from '../src/discuss.ts';

const options = {
  topic: 'Should a good question have a surprising answer?',
  peers: ['Peer 1', 'Peer 2', 'Peer 3'],
  rounds: 2,
  independent: false,
};

function participantView(prompt: string): { topic: string; transcript: Message[] } {
  return JSON.parse(prompt.split('\n').at(-1)!);
}

test('openings are blind, then room peers see the shared history and human interjection', async () => {
  const captured: Message[] = [];
  const prompts: Message[][] = [];
  const state = await runDiscussion(options, async ({ speaker, round, prompt }) => {
    const view = participantView(prompt);
    assert.equal(view.topic, options.topic);
    prompts.push(view.transcript);
    return `Reply by ${speaker} in round ${round}`;
  }, (message) => captured.push(message), async () => 'What would change your mind?');
  assert.equal(state, 'complete');
  assert.deepEqual(captured.map((x) => x.speaker), [
    'Peer 1', 'Peer 2', 'Peer 3', 'Human', 'Peer 2', 'Peer 3', 'Peer 1',
  ]);
  assert.deepEqual(prompts, [0, 0, 0, 4, 5, 6].map((size) => captured.slice(0, size)));
});

test('each peer sees only its own brief in both rounds', async () => {
  const briefs = ['ARGUE-FOR-ALPHA', 'CHALLENGE-ALPHA', ''];
  await runDiscussion({ ...options, briefs }, async ({ speaker, prompt }) => {
    const peerIndex = options.peers.indexOf(speaker);
    briefs.slice(0, 2).forEach((brief, i) => assert.equal(prompt.includes(brief), i === peerIndex));
    return 'Reply without quoting private instructions';
  }, () => {});
});

test('independent baseline uses the same turns but hides all peer replies', async () => {
  const prompts: [string, Message[]][] = [];
  await runDiscussion({ ...options, independent: true }, async ({ speaker, prompt }) => {
    prompts.push([speaker, participantView(prompt).transcript]);
    return 'Independent reply';
  }, () => {});
  assert.equal(prompts.length, 6);
  for (const [index, [speaker, history]] of prompts.entries()) {
    assert.deepEqual(history, index < 3 ? [] : [{ speaker, round: 1, text: 'Independent reply' }]);
  }
});

test('a human can stop between rounds and backend failure does not invent a reply', async () => {
  const messages: Message[] = [];
  assert.equal(await runDiscussion(options, async () => 'ok', (m) => messages.push(m), async () => null), 'stopped');
  assert.equal(messages.length, 3);
  await assert.rejects(runDiscussion(options, async () => ' ', (m) => messages.push(m)), /Peer 1 returned no message/);
  assert.equal(messages.length, 3);
});

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
function cli(cwd: string, args: string[], env = process.env) {
  return spawnSync(process.execPath, [cliPath, 'discuss', options.topic, ...args], {
    cwd, env, encoding: 'utf8', timeout: 20_000,
  });
}

test('CLI dry run saves a transcript, validates limits, and never overwrites it', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'cortex-discuss-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'room.jsonl');
  const result = cli(cwd, ['--dry-run', '--transcript', path]);
  assert.equal(result.status, 0, result.stderr);
  const original = readFileSync(path, 'utf8');
  const rows = original.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows[0].topic, options.topic);
  assert.deepEqual(rows.slice(1, -1).map((row) => row.speaker), [
    'Peer 1', 'Peer 2', 'Peer 3', 'Peer 2', 'Peer 3', 'Peer 1',
  ]);
  assert.deepEqual(rows.at(-1), { type: 'end', status: 'complete' });
  assert.notEqual(cli(cwd, ['--dry-run', '--transcript', path]).status, 0);
  assert.equal(readFileSync(path, 'utf8'), original);
  for (const args of [['--agents', '0'], ['--rounds', '6'], ['--timeout', '0'], ['--agents'], ['--adapter', 'constructor'], ['--prompt-briefs']]) {
    assert.equal(cli(cwd, ['--dry-run', ...args]).status, 2);
  }
});

test('CLI carries actual adapter subprocess replies to peers', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'cortex-discuss-backend-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const fixture = `
    const prompt = require('node:fs').readFileSync(0, 'utf8');
    const { transcript } = JSON.parse(prompt.trim().split('\\n').pop());
    const brief = prompt.includes('ARGUE-FOR-ALPHA') ? 'for' : prompt.includes('CHALLENGE-ALPHA') ? 'against' : 'none';
    const text = 'Saw ' + transcript.length + ' replies; brief ' + brief;
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
  `;
  if (process.platform === 'win32') {
    const backend = join(cwd, 'backend.cjs');
    writeFileSync(backend, fixture);
    writeFileSync(join(cwd, 'codex.cmd'), `@"${process.execPath}" "${backend}"\r\n`);
  } else {
    writeFileSync(join(cwd, 'codex'), `#!/usr/bin/env node\n${fixture}`, { mode: 0o700 });
  }
  const env = { ...process.env, HOME: cwd, USERPROFILE: cwd, PATH: `${cwd}${delimiter}${process.env.PATH}` };
  const path = join(cwd, 'room.jsonl');
  const briefs = join(cwd, 'briefs.json');
  writeFileSync(briefs, '\uFEFF["ARGUE-FOR-ALPHA","CHALLENGE-ALPHA"]');
  assert.equal(cli(cwd, ['--dry-run', '--briefs-file', briefs]).status, 2);
  assert.equal(cli(cwd, ['--dry-run', '--briefs-file', join(cwd, 'missing.json')]).status, 2);
  const result = cli(cwd, ['--adapter', 'codex', '--agents', '2', '--briefs-file', briefs, '--transcript', path], env);
  assert.equal(result.status, 0, result.stderr);
  const transcript = readFileSync(path, 'utf8');
  assert.doesNotMatch(transcript, /ARGUE-FOR-ALPHA|CHALLENGE-ALPHA|"briefs"/);
  const messages = transcript.trim().split('\n').map((line) => JSON.parse(line)).slice(1, -1);
  assert.deepEqual(messages.map((m) => m.text), [
    'Saw 0 replies; brief for', 'Saw 0 replies; brief against',
    'Saw 2 replies; brief against', 'Saw 3 replies; brief for',
  ]);
});
