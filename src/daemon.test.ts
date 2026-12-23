import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, stat, rename, realpath, symlink, readFile, readdir, utimes, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { startDaemon, DaemonAlreadyRunningError, type Daemon, type DaemonOptions } from './daemon.ts';
import { blobPath, namePath, sessionLogPath, tombstonePath, findWorkspaceSession, WorkspaceLookupError } from './store-reader.ts';
import { sendControlRequest, OutcomeUnknownError } from './control-client.ts';
import { createLog } from './log.ts';
import { readQuestionContext } from './questions.ts';
import { StorageError } from './storage.ts';
import { createCas } from './cas.ts';
import { loadSchema, validate } from './schema.ts';
import { claudePostToolUse } from './question-hook.ts';
import { createFakePlatform } from './test/fake-platform.ts';
import type { Platform, Subscription, WatchOptions } from './platform.ts';
import type { ResponseEnvelope } from './control-protocol.ts';
import {
  captureRow, chatOf, claimOf, controlCall, createRootsPlatform, fillableStore, linkChat, readLog, rec, waitForLog, waitForRow,
  type Call, type CallRequest, type LogRecord,
} from './test/daemon-harness.ts';
import type { PublicEventInput } from './public-events.ts';
import { defaultConfig, type ResolvedConfig } from './config.ts';
import { thisBuild } from './daemon-version.ts';
import { IntentFromNewerVersionError } from './intent-store.ts';
import { createTranscriptScheduler } from './transcript/scheduler.ts';
import { claudeSlug, type DiscoveryIO } from './transcript/discovery.ts';
import { nodeDiscoveryIO } from './transcript/fs-io.ts';

const IDENTITY = { harness: 'claude-code', harness_session_id: 'abc123' };
const ASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ASK_REQUEST = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ASK_CONTEXT = {
  change_seq: '1', path: 'src/example.ts', snapshot_sha256: 'a'.repeat(64), line_start: 1, line_end: 1,
};

/** Attach a workspace with no chat and wait until it records. */
async function attachWatchOnly(call: Call, worktree: string): Promise<string> {
  const res = await call({ verb: 'attach', mode: 'watch-only', worktree });
  assert.equal(res.ok, true, JSON.stringify(res));
  const id = rec(res).session_id!;
  await waitForRow(call, id, (row) => row.state === 'recording', 'recording');
  return id;
}

/** The binding block of one capture's status row. */
async function bindingOf(call: Call, target: string): Promise<Record<string, unknown> | null> {
  return (await captureRow(call, target)).binding as Record<string, unknown> | null;
}

/** Complete the bound chat's setup round trip so the capture admits questions. */
async function connectAgent(call: Call, claim: CallRequest): Promise<void> {
  const check = (rec(await call(claim)) as unknown as { setup_check?: { check_id: string } }).setup_check;
  assert.ok(check, 'expected a setup check');
  const { harness, harness_session_id, worktree } = claim;
  const ack = await call({ verb: 'answer_question', harness, harness_session_id, worktree, question_id: check.check_id, text: 'connected' });
  assert.equal(ack.ok, true);
}

/** Attach `IDENTITY` through a verified Claude root transcript and connect it. */
async function attachConnected(call: Call, worktree: string, store: string): Promise<ResponseEnvelope> {
  const transcript = join(store, 'abc123.jsonl');
  await writeFile(transcript, JSON.stringify({ type: 'user', sessionId: IDENTITY.harness_session_id, cwd: await realpath(worktree),
    version: '2.1.283', entrypoint: 'sdk-cli', userType: 'external', isSidechain: false }) + '\n');
  const attached = await call({ verb: 'attach', worktree, ...IDENTITY, root_transcript: transcript });
  assert.equal(attached.ok, true);
  await connectAgent(call, { verb: 'claim_question', ...IDENTITY, worktree, transcript_path: transcript });
  return attached;
}

/** A daemon over throwaway store + worktree dirs, with capture driven by the fake
 * platform so no real FSEvents watcher runs. */
async function withDaemon(
  fn: (ctx: {
    daemon: Daemon;
    worktree: string;
    store: string;
    call: (req: CallRequest) => Promise<ResponseEnvelope>;
  }) => Promise<void>,
  options: Partial<DaemonOptions> = {},
): Promise<void> {
  const store = await mkdtemp(join(tmpdir(), 'slip-daemon-'));
  const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-wt-'));
  let daemon: Daemon | undefined;
  try {
    daemon = await startDaemon({
      storeDir: store,
      captureDependencies: { platform: createFakePlatform(), enumerate: async () => {} },
      ...options,
    });
    const d = daemon;
    await fn({
      daemon: d,
      worktree,
      store,
      call: controlCall(d.socketPath),
    });
  } finally {
    await daemon?.stop();
    await rm(store, { recursive: true, force: true });
    await rm(worktree, { recursive: true, force: true });
  }
}

describe('daemon control verbs', () => {
  for (const [version, entrypoint] of [['2.1.283', 'sdk-cli'], ['2.1.293', 'sdk-ts']] as const) it(`attaches only to the matching Claude ${version}/${entrypoint} root and lets only that root claim once`, async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-claude-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-claude-wt-'));
    const otherWorktree = await mkdtemp(join(tmpdir(), 'slip-daemon-claude-other-'));
    const transcript = join(store, 'root.jsonl');
    const otherTranscript = join(store, 'other.jsonl');
    const meta = (id = 'root') => JSON.stringify({ type: 'user', sessionId: id, cwd: worktree,
      version, entrypoint, userType: 'external', isSidechain: false }) + '\n';
    const daemon = await startDaemon({ storeDir: store, captureDependencies: {
      platform: createFakePlatform(), enumerate: async () => {}, readQuestionContext: async () => 'selected',
    } });
    const call = controlCall(daemon.socketPath);
    try {
      const attachReq = { verb: 'attach', worktree, harness: 'claude-code', harness_session_id: 'root', root_transcript: transcript };
      const missing = await call(attachReq);
      assert.equal(missing.ok === false && missing.code, 'IDENTITY_UNRESOLVED');
      await writeFile(transcript, JSON.stringify({ type: 'queue-operation', sessionId: 'root' }) + '\n');
      const preamble = await call(attachReq);
      assert.equal(preamble.ok === false && preamble.code, 'IDENTITY_UNRESOLVED');
      await writeFile(transcript, JSON.stringify({ type: 'queue-operation', sessionId: 'root' }) + '\n' + meta() + '{"sessionId":"other"');
      const torn = await call(attachReq);
      assert.equal(torn.ok === false && torn.code, 'IDENTITY_UNRESOLVED');
      assert.match(torn.ok === false ? torn.message : '', /retry attach/);
      assert.deepEqual(rec(await call({ verb: 'status' })).captures, [], 'a chat that cannot be verified records nothing');
      await writeFile(transcript, JSON.stringify({ type: 'queue-operation', sessionId: 'root' }) + '\n' + meta());
      await writeFile(otherTranscript, meta('other'));
      const attached = await call(attachReq);
      assert.equal(attached.ok, true);
      const captureId = rec(attached).session_id!;
      assert.equal((await bindingOf(call, captureId))?.root_transcript, await realpath(transcript));
      const identity = { verb: 'claim_question', harness: 'claude-code', harness_session_id: 'root', worktree, transcript_path: transcript };
      await connectAgent(call, identity);
      const ask = await call({ verb: 'ask', session_id: captureId, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT });
      assert.equal(ask.ok, true);
      const negatives = [
        { ...identity, agent_id: null }, { ...identity, agent_type: null },
        { ...identity, agent_id: 'child', agent_type: 'general-purpose' },
        { ...identity, agent_id: '' }, { ...identity, agent_type: '' },
        { ...identity, harness: 'codex' }, { ...identity, harness_session_id: 'other' },
        { ...identity, worktree: otherWorktree }, { ...identity, transcript_path: otherTranscript },
      ];
      for (const bad of negatives) assert.equal((await call(bad)).ok, false);
      const claims = await Promise.all(Array.from({ length: 8 }, () => call(identity)));
      const delivered = claims.filter(r => r.ok && rec(r).question !== null);
      assert.equal(delivered.length, 1);
      assert.equal((rec(delivered[0]!).question as unknown as Record<string, unknown>).question_id, rec(ask).question_id);
      assert.equal(rec(await call(identity)).question, null);
      const events = (await readFile(sessionLogPath(store, captureId), 'utf8')).trim().split('\n').map(s => JSON.parse(s) as { type: string; data: { question_id?: string } });
      const attempts = events.filter(e => e.type === 'slipstream.question.dispatch_attempted.v1');
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]!.data.question_id, rec(ask).question_id);
      assert.equal((await call({ verb: 'detach', target: worktree })).ok, true);
      assert.equal((await call(identity)).ok, false);
      const captureOnly = await call({ verb: 'attach', mode: 'watch-only', worktree });
      assert.equal(captureOnly.ok, true);
      const unbound = await call({ verb: 'ask', session_id: rec(captureOnly).session_id, request_id: ASK_REQUEST,
        text: 'Why?', context: ASK_CONTEXT });
      assert.equal(unbound.ok === false && unbound.code, 'AGENT_NOT_CONNECTED');
      assert.equal((await call(identity)).ok, false);
    } finally {
      await daemon.stop();
      await rm(store, { recursive: true, force: true });
      await rm(worktree, { recursive: true, force: true });
      await rm(otherWorktree, { recursive: true, force: true });
    }
  });

  it('rejects a Claude claim when the selected capture changes while callback paths resolve', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-claude-race-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-claude-race-wt-'));
    const transcript = join(store, 'root.jsonl');
    await writeFile(transcript, JSON.stringify({ type: 'user', sessionId: 'root', cwd: worktree,
      version: '2.1.283', entrypoint: 'sdk-cli', userType: 'external', isSidechain: false }) + '\n');
    let hold = false;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const entering = new Promise<void>(resolve => { entered = resolve; });
    const daemon = await startDaemon({ storeDir: store, identityRealpath: async path => {
      if (hold && path === worktree) { hold = false; entered(); await held; }
      return realpath(path);
    }, captureDependencies: { platform: createFakePlatform(), enumerate: async () => {},
      readQuestionContext: async () => 'selected' } });
    const call = controlCall(daemon.socketPath);
    const attach = { verb: 'attach', worktree, harness: 'claude-code', harness_session_id: 'root', root_transcript: transcript };
    const claim = { verb: 'claim_question', harness: 'claude-code', harness_session_id: 'root', worktree, transcript_path: transcript };
    try {
      const first = await call(attach);
      assert.equal(first.ok, true);
      await connectAgent(call, claim);
      assert.equal((await call({ verb: 'ask', session_id: rec(first).session_id, request_id: ASK_REQUEST,
        text: 'Why?', context: ASK_CONTEXT })).ok, true);
      hold = true;
      const stale = call(claim);
      await Promise.race([entering, new Promise((_, reject) => setTimeout(() => reject(new Error('claim did not enter path resolution')), 1000))]);
      assert.equal((await call({ verb: 'detach', target: worktree })).ok, true);
      await attachWatchOnly(call, worktree);
      const second = await call(attach);
      assert.equal(second.ok, true);
      await connectAgent(call, claim);
      assert.equal((await call({ verb: 'ask', session_id: rec(second).session_id, request_id: ASK_REQUEST,
        text: 'Why?', context: ASK_CONTEXT })).ok, true);
      release();
      const result = await stale;
      assert.equal(result.ok === false && result.code, 'SESSION_NOT_SELECTED');
      assert.equal((await call(claim)).ok, true);
      const oldEvents = (await readFile(sessionLogPath(store, rec(first).session_id!), 'utf8')).trim().split('\n')
        .map(s => JSON.parse(s) as { type: string });
      assert.equal(oldEvents.filter(e => e.type === 'slipstream.question.dispatch_attempted.v1').length, 0);
    } finally {
      release();
      await daemon.stop();
      await rm(store, { recursive: true, force: true });
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it('records an answer only from the selected harness session, after dispatch', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-answer-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-answer-wt-'));
    const otherWorktree = await mkdtemp(join(tmpdir(), 'slip-daemon-answer-other-'));
    const linked = join(store, 'linked-worktree');
    await symlink(worktree, linked);
    const transcript = join(store, 'root.jsonl');
    await writeFile(transcript, JSON.stringify({ type: 'user', sessionId: 'root', cwd: worktree,
      version: '2.1.283', entrypoint: 'sdk-cli', userType: 'external', isSidechain: false }) + '\n');
    const daemon = await startDaemon({ storeDir: store, captureDependencies: {
      platform: createFakePlatform(), enumerate: async () => {}, readQuestionContext: async () => 'selected',
    } });
    const call = controlCall(daemon.socketPath);
    const codeOf = async (req: CallRequest) => { const res = await call(req); return res.ok === false ? res.code : 'ok'; };
    try {
      const answer = { verb: 'answer_question', harness: 'claude-code', harness_session_id: 'root', worktree: linked, text: 'Because.' };
      assert.equal(await codeOf({ ...answer, harness: undefined, question_id: ASK_ID }), 'IDENTITY_UNRESOLVED');
      assert.equal(await codeOf({ ...answer, question_id: ASK_ID }), 'SESSION_NOT_SELECTED');
      const attached = await call({ verb: 'attach', worktree, harness: 'claude-code', harness_session_id: 'root', root_transcript: transcript });
      assert.equal(attached.ok, true);
      const captureId = rec(attached).session_id!;
      await connectAgent(call, { verb: 'claim_question', harness: 'claude-code', harness_session_id: 'root', worktree, transcript_path: transcript });
      const ask = await call({ verb: 'ask', session_id: captureId, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT });
      const id = rec(ask).question_id!;
      assert.equal(await codeOf({ ...answer, question_id: id }), 'QUESTION_NOT_FOUND');
      assert.equal((await call({ verb: 'claim_question', harness: 'claude-code', harness_session_id: 'root', worktree,
        transcript_path: transcript })).ok, true);
      for (const [bad, code] of [
        [{ harness: undefined }, 'IDENTITY_UNRESOLVED'], [{ harness_session_id: '' }, 'IDENTITY_UNRESOLVED'],
        [{ worktree: 7 }, 'IDENTITY_UNRESOLVED'],
        [{ harness: 'codex' }, 'SESSION_NOT_SELECTED'], [{ harness_session_id: 'other' }, 'SESSION_NOT_SELECTED'],
        [{ worktree: otherWorktree }, 'SESSION_NOT_SELECTED'], [{ worktree: join(store, 'missing') }, 'SESSION_NOT_SELECTED'],
        [{ text: ' \n\t' }, 'INVALID_ANSWER'], [{ text: 'x'.repeat(16385) }, 'INVALID_ANSWER'],
        [{ question_id: ASK_ID }, 'QUESTION_NOT_FOUND'],
      ] as Array<[Record<string, unknown>, string]>) {
        assert.equal(await codeOf({ ...answer, question_id: id, ...bad }), code, JSON.stringify(Object.keys(bad)));
      }
      const accepted = await call({ ...answer, question_id: id });
      assert.equal(accepted.ok, true);
      const fields = rec(accepted);
      assert.deepEqual({ ...fields, answered_at_ms: undefined }, { v: 1, ok: true, session_id: captureId, question_id: id,
        event_id: fields.seq, seq: fields.seq, answered_at_ms: undefined, duplicate: false });
      assert.equal(typeof fields.answered_at_ms, 'number');
      assert.deepEqual(rec(await call({ ...answer, question_id: id })), { ...fields, duplicate: true });
      assert.equal(await codeOf({ ...answer, question_id: id, text: 'Something else.' }), 'ANSWER_CONFLICT');
      const events = (await readFile(sessionLogPath(store, captureId), 'utf8')).trim().split('\n')
        .map(s => JSON.parse(s) as { type: string; seq: string; data: { text?: string } });
      const answered = events.filter(e => e.type === 'slipstream.question.answered.v1');
      assert.deepEqual(answered.map(e => [e.seq, e.data.text]), [[fields.seq, 'Because.']]);
      assert.equal((await call({ verb: 'detach', target: worktree })).ok, true);
      assert.equal(await codeOf({ ...answer, question_id: id }), 'SESSION_NOT_SELECTED');
    } finally {
      await daemon.stop();
      await rm(store, { recursive: true, force: true });
      await rm(worktree, { recursive: true, force: true });
      await rm(otherWorktree, { recursive: true, force: true });
    }
  });

  it('rejects an answer when the selected capture changes while its worktree resolves', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-answer-race-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-answer-race-wt-'));
    const transcript = join(store, 'root.jsonl');
    await writeFile(transcript, JSON.stringify({ type: 'user', sessionId: 'root', cwd: worktree,
      version: '2.1.283', entrypoint: 'sdk-cli', userType: 'external', isSidechain: false }) + '\n');
    let hold = false;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const entering = new Promise<void>(resolve => { entered = resolve; });
    const daemon = await startDaemon({ storeDir: store, identityRealpath: async path => {
      if (hold && path === worktree) { hold = false; entered(); await held; }
      return realpath(path);
    }, captureDependencies: { platform: createFakePlatform(), enumerate: async () => {},
      readQuestionContext: async () => 'selected' } });
    const call = controlCall(daemon.socketPath);
    const attach = { verb: 'attach', worktree, harness: 'claude-code', harness_session_id: 'root', root_transcript: transcript };
    const claim = { verb: 'claim_question', harness: 'claude-code', harness_session_id: 'root', worktree, transcript_path: transcript };
    try {
      const first = await call(attach);
      await connectAgent(call, claim);
      const ask = await call({ verb: 'ask', session_id: rec(first).session_id, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT });
      assert.equal(ask.ok, true);
      assert.equal((await call(claim)).ok, true);
      const answer = { verb: 'answer_question', harness: 'claude-code', harness_session_id: 'root', worktree,
        question_id: rec(ask).question_id, text: 'Because.' };
      hold = true;
      const stale = call(answer);
      await Promise.race([entering, new Promise((_, reject) => setTimeout(() => reject(new Error('answer did not enter path resolution')), 1000))]);
      assert.equal((await call({ verb: 'detach', target: worktree })).ok, true);
      await attachWatchOnly(call, worktree);
      assert.equal((await call(attach)).ok, true);
      release();
      const result = await stale;
      assert.equal(result.ok === false && result.code, 'SESSION_NOT_SELECTED');
      // The stale answer wrote nothing, so this first accepted answer is not a duplicate
      // replay. An attempted question keeps its answer handling across a resume.
      const retried = await call(answer);
      assert.equal(retried.ok, true);
      assert.equal((retried as unknown as { duplicate?: boolean }).duplicate, false);
      const events = (await readFile(sessionLogPath(store, rec(first).session_id!), 'utf8')).trim().split('\n')
        .map(s => JSON.parse(s) as { type: string });
      assert.equal(events.filter(e => e.type === 'slipstream.question.answered.v1').length, 1);
    } finally {
      release();
      await daemon.stop();
      await rm(store, { recursive: true, force: true });
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it('delivers a maximal accepted question verbatim through queue, durable attempt, and the Claude hook', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-claude-max-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-claude-max-wt-'));
    const transcript = join(store, 'root.jsonl');
    await writeFile(transcript, JSON.stringify({ type: 'user', sessionId: 'root', cwd: worktree,
      version: '2.1.283', entrypoint: 'sdk-cli', userType: 'external', isSidechain: false }) + '\n');
    const selected = '€'.repeat(5461) + 'x';
    const daemon = await startDaemon({ storeDir: store, captureDependencies: {
      platform: createFakePlatform(), enumerate: async () => {}, readQuestionContext: async () => selected,
    } });
    const call = controlCall(daemon.socketPath);
    try {
      const attached = await call({ verb: 'attach', worktree, harness: 'claude-code', harness_session_id: 'root', root_transcript: transcript });
      assert.equal(attached.ok, true);
      await connectAgent(call, { verb: 'claim_question', harness: 'claude-code', harness_session_id: 'root', worktree, transcript_path: transcript });
      // Synthetic protocol-boundary path: the widest accepted path with the widest JSON escaping.
      const path = '\u0001'.repeat(4096);
      const ask = await call({ verb: 'ask', session_id: rec(attached).session_id, request_id: ASK_REQUEST, text: 'Q'.repeat(8192),
        context: { ...ASK_CONTEXT, path, line_start: 1, line_end: 200 } });
      assert.equal(ask.ok, true);
      const id = rec(ask).question_id;
      const output = await claudePostToolUse({ hook_event_name: 'PostToolUse', session_id: 'root', cwd: worktree,
        transcript_path: transcript }, store);
      const context = JSON.parse(output!).hookSpecificOutput.additionalContext as string;
      assert.ok(Buffer.byteLength(context) <= 32 * 1024);
      assert.ok(context.includes(`BEGIN SOURCE PATH ${id}\n${path}\nEND SOURCE PATH ${id}\n`));
      assert.ok(context.endsWith(`\nBEGIN SELECTED SOURCE ${id}\n${selected}\nEND SELECTED SOURCE ${id}\nReturn your answer by calling the slipstream_answer_question tool with question_id ${id} and your complete answer as text. A chat reply alone does not reach the user.`));
      const events = (await readFile(sessionLogPath(store, rec(attached).session_id!), 'utf8')).trim().split('\n')
        .map(s => JSON.parse(s) as { type: string; data: { question_id?: string } });
      assert.deepEqual(events.filter(e => e.type === 'slipstream.question.dispatch_attempted.v1').map(e => e.data.question_id), [id]);
    } finally {
      await daemon.stop();
      await rm(store, { recursive: true, force: true });
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it('binds a Codex root transcript and refuses child, other chat, Claude, or absent identity claims', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-claim-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-claim-wt-'));
    const rootTranscript = join(store, 'root.jsonl');
    const otherTranscript = join(store, 'other.jsonl');
    const rootMeta = (version: string, session = 'root') => JSON.stringify({ type: 'session_meta', payload: {
      session_id: session, cwd: worktree, originator: 'codex_sdk_ts', source: 'exec', cli_version: version,
    } }) + '\n';
    await writeFile(rootTranscript, rootMeta('0.154.0')); await writeFile(otherTranscript, rootMeta('0.154.0', 'other'));
    const daemon = await startDaemon({ storeDir: store, captureDependencies: {
      platform: createFakePlatform(), enumerate: async () => {}, readQuestionContext: async () => 'selected',
    } });
    const call = controlCall(daemon.socketPath);
    try {
      await writeFile(rootTranscript, rootMeta('9.9.9'));
      const unsupported = await call({ verb: 'attach', worktree, harness: 'codex', harness_session_id: 'root', root_transcript: rootTranscript });
      assert.equal(unsupported.ok === false && unsupported.code, 'IDENTITY_UNRESOLVED');
      const missing = await call({ verb: 'attach', worktree, harness: 'codex', harness_session_id: 'root', root_transcript: join(store, 'missing.jsonl') });
      assert.equal(missing.ok === false && missing.code, 'IDENTITY_UNRESOLVED');
      const wrongHarness = await call({ verb: 'attach', worktree, harness: 'claude-code', harness_session_id: 'root', root_transcript: rootTranscript });
      assert.equal(wrongHarness.ok === false && wrongHarness.code, 'IDENTITY_UNRESOLVED');
      await writeFile(rootTranscript, rootMeta('0.154.0', 'different-chat'));
      const mismatch = await call({ verb: 'attach', worktree, harness: 'codex', harness_session_id: 'root', root_transcript: rootTranscript });
      assert.equal(mismatch.ok === false && mismatch.code, 'IDENTITY_UNRESOLVED');
      await writeFile(rootTranscript, rootMeta('0.154.0'));
      const attach = await call({ verb: 'attach', worktree, harness: 'codex', harness_session_id: 'root', root_transcript: rootTranscript });
      assert.equal(attach.ok, true);
      const session_id = rec(attach).session_id!;
      assert.equal((await bindingOf(call, session_id))?.root_transcript, await realpath(rootTranscript));
      const identity = { verb: 'claim_question', harness: 'codex', harness_session_id: 'root', worktree, transcript_path: rootTranscript };
      await connectAgent(call, identity);
      assert.equal((await call({ verb: 'ask', session_id, request_id: ASK_REQUEST, text: 'Question', context: ASK_CONTEXT })).ok, true);
      for (const bad of [
        { ...identity, agent_id: null }, { ...identity, agent_type: '' },
        { ...identity, transcript_path: otherTranscript }, { ...identity, harness_session_id: 'second-chat' },
        { ...identity, worktree: store },
        { ...identity, harness: 'claude-code' }, { ...identity, transcript_path: undefined },
      ]) assert.equal((await call(bad)).ok, false);
      const accepted = await call(identity);
      assert.equal(accepted.ok, true);
      assert.equal((rec(accepted).question as unknown as Record<string, unknown>).question_id,
        rec(await call({ verb: 'ask', session_id, request_id: ASK_REQUEST, text: 'Question', context: ASK_CONTEXT })).question_id);
      assert.equal(rec(await call(identity)).question, null);
      assert.equal((await call({ verb: 'detach', target: worktree })).ok, true);
      assert.equal((await call(identity)).ok, false);
    } finally { await daemon.stop(); await rm(store, { recursive: true, force: true }); await rm(worktree, { recursive: true, force: true }); }
  });

  it('does not carry an unattempted question across a resume after daemon restart', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-claim-restart-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-claim-restart-wt-'));
    const transcript = join(store, 'root.jsonl');
    await writeFile(transcript, JSON.stringify({ type: 'session_meta', payload: {
      session_id: 'root', cwd: worktree, originator: 'codex_sdk_ts', source: 'exec', cli_version: '0.154.0',
    } }) + '\n');
    const deps = { platform: createFakePlatform(), enumerate: async () => {}, readQuestionContext: async () => 'selected' };
    let daemon = await startDaemon({ storeDir: store, captureDependencies: deps });
    try {
      const call = controlCall(daemon.socketPath);
      const attach = await call({ verb: 'attach', worktree, harness: 'codex', harness_session_id: 'root', root_transcript: transcript });
      assert.equal(attach.ok, true);
      const oldId = rec(attach).session_id;
      await connectAgent(call, { verb: 'claim_question', harness: 'codex', harness_session_id: 'root', worktree, transcript_path: transcript });
      assert.equal((await call({ verb: 'ask', session_id: oldId, request_id: ASK_REQUEST, text: 'Question', context: ASK_CONTEXT })).ok, true);
      await daemon.stop();
      daemon = await startDaemon({ storeDir: store, captureDependencies: { ...deps, platform: createFakePlatform() } });
      const again = controlCall(daemon.socketPath);
      const fresh = await again({ verb: 'attach', worktree, harness: 'codex', harness_session_id: 'root', root_transcript: transcript });
      assert.equal(rec(fresh).session_id, oldId);
      await connectAgent(again, { verb: 'claim_question', harness: 'codex', harness_session_id: 'root', worktree, transcript_path: transcript });
      const claim = await again({ verb: 'claim_question', harness: 'codex', harness_session_id: 'root', worktree, transcript_path: transcript });
      assert.equal(claim.ok, true);
      assert.equal(rec(claim).question, null);
    } finally { await daemon.stop().catch(() => {}); await rm(store, { recursive: true, force: true }); await rm(worktree, { recursive: true, force: true }); }
  });
  it('reports an empty capture table and a reader url before any attach', async () => {
    await withDaemon(async ({ daemon, call }) => {
      const res = await call({ verb: 'status' });
      assert.equal(res.ok, true);
      assert.deepEqual(rec(res).captures, []);
      assert.deepEqual(rec(res).binding_slots, { used: 0, limit: 10 });
      assert.equal(rec(res).reader_url, daemon.readerUrl);
    });
  });

  it('reports which build it is, so a CLI can refuse a daemon of another version', async () => {
    await withDaemon(async ({ worktree, call }) => {
      const own = await thisBuild();
      const res = rec(await call({ verb: 'status' }));
      assert.equal(res.daemon_version, own.version);
      assert.equal(res.daemon_build, own.build);
      const id = await attachWatchOnly(call, worktree);
      const one = rec(await call({ verb: 'status', target: id }));
      assert.equal(one.daemon_version, own.version);
      assert.equal(one.daemon_build, own.build);
    });
  });

  it('attaches under a fresh session id and reports it recording with its linked chat', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      const attach = await attachConnected(call, worktree, store);
      const id = rec(attach).session_id!;
      assert.match(id, /^[0-9a-f-]{36}$/);
      const row = await captureRow(call, id);
      assert.equal(row.state, 'recording');
      assert.equal(row.session_id, id);
      // The root is reported canonicalized to the directory capture actually
      // watches, so a symlinked or relative declared path resolves to the same one.
      assert.equal(row.root, await realpath(worktree));
      const binding = row.binding as Record<string, unknown>;
      assert.equal(binding.harness, IDENTITY.harness);
      assert.equal(binding.harness_session_id, IDENTITY.harness_session_id);
      assert.equal(binding.state, 'connected');
    });
  });

  it('links the same chat to the same session once the workspace records again', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      const idA = rec(await attachConnected(call, worktree, store)).session_id;
      assert.equal((await call({ verb: 'detach', target: worktree })).ok, true);
      await attachWatchOnly(call, worktree);
      const b = await attachConnected(call, worktree, store);
      assert.equal(rec(b).session_id, idA);
      assert.equal(rec(b).already_active, undefined);
    });
  });

  it('logs who asked for a detach, with the session, its linked chat and the reason', async (t) => {
    const logged: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    await withDaemon(async ({ worktree, store, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id;
      const generation = (await bindingOf(call, id!))?.binding_generation;
      assert.equal((await call({ verb: 'detach', target: worktree, origin: 'app:pause' })).ok, true);
      const line = logged.find((l) => l.includes('detach_requested'))!;
      assert.match(line, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z slipstream daemon: detach_requested \{/);
      assert.deepEqual(JSON.parse(line.slice(line.indexOf('{'))), {
        origin: 'app:pause', target: worktree, session_id: id, binding_generation: generation, reason: 'detached', already_withdrawn: false,
      });
    });
  });

  it('logs a missing origin as unknown, cuts a long one short, and marks an already paused capture', async (t) => {
    const logged: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    await withDaemon(async ({ worktree, call }) => {
      await attachWatchOnly(call, worktree);
      await call({ verb: 'detach', target: worktree });
      await call({ verb: 'detach', target: worktree, origin: 'x'.repeat(100) });
      const fields = logged.filter((l) => l.includes('detach_requested')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
      assert.deepEqual(fields.map((f) => [f.origin, f.binding_generation, f.already_withdrawn]),
        [['unknown', null, false], ['x'.repeat(64), null, true]]);
    });
  });

  it('fails attachment closed when the identity is incomplete', async () => {
    await withDaemon(async ({ worktree, call }) => {
      for (const partial of [
        { worktree, harness: 'claude-code', harness_session_id: '' },
        { worktree, harness: '', harness_session_id: 'abc' },
        { harness: 'claude-code', harness_session_id: 'abc' }, // no worktree
        { worktree, harness: 'claude-code', harness_session_id: 'abc' }, // no root transcript
      ]) {
        const res = await call({ verb: 'attach', ...partial });
        assert.equal(res.ok === false && res.code, 'IDENTITY_UNRESOLVED');
      }
      assert.deepEqual(rec(await call({ verb: 'status' })).captures, []);
    });
  });

  it('reports the existing capture when the same identity attaches again', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      const first = await attachConnected(call, worktree, store);
      const res = await call({ verb: 'attach', worktree, ...IDENTITY, root_transcript: join(store, 'abc123.jsonl') });
      assert.equal(rec(res).session_id, rec(first).session_id);
      assert.equal(rec(res).already_active, true);
      assert.equal(rec(res).binding_generation, rec(first).binding_generation);
    });
  });

  it('declares a task on the linked capture and advances the durable seq', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      const before = await captureRow(call, id);
      const res = await call({ verb: 'begin_task', title: 'Fix login', request_id: 'req-1', worktree, ...IDENTITY });
      assert.equal(res.ok, true);
      assert.ok(rec(res).task_id);
      const after = await captureRow(call, id);
      assert.ok(BigInt(after.durable_seq as string) > BigInt(before.durable_seq as string));
    });
  });

  it('is idempotent per request_id (a retry replays the same task)', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      await attachConnected(call, worktree, store);
      const first = await call({ verb: 'begin_task', title: 'T', request_id: 'req-dup', worktree, ...IDENTITY });
      const second = await call({ verb: 'begin_task', title: 'T', request_id: 'req-dup', worktree, ...IDENTITY });
      assert.equal(rec(first).task_id, rec(second).task_id);
    });
  });

  it('maps an empty title to INVALID_TITLE', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      await attachConnected(call, worktree, store);
      const res = await call({ verb: 'begin_task', title: '', request_id: 'r', worktree, ...IDENTITY });
      assert.equal(res.ok === false && res.code, 'INVALID_TITLE');
    });
  });

  it('refuses begin_task carrying a session id or generation that is not the chat\'s link', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      const attached = await attachConnected(call, worktree, store);
      const task = { verb: 'begin_task', title: 'T', request_id: 'r', worktree, ...IDENTITY };
      const wrongSession = await call({ ...task, session_id: '00000000-0000-4000-8000-000000000000' });
      assert.equal(wrongSession.ok === false && wrongSession.code, 'STALE_BINDING');
      const wrongGeneration = await call({ ...task, binding_generation: '999' });
      assert.equal(wrongGeneration.ok === false && wrongGeneration.code, 'STALE_BINDING');
      const current = await call({ ...task, session_id: rec(attached).session_id,
        binding_generation: rec(attached).binding_generation });
      assert.equal(current.ok, true);
    });
  });

  it('rejects begin_task from a chat that is not linked to this workspace', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      await attachConnected(call, worktree, store);
      const mismatches = [
        { worktree, harness: 'codex', harness_session_id: 'abc123' }, // wrong harness
        { worktree, harness: 'claude-code', harness_session_id: 'different' }, // another chat
      ];
      for (const triple of mismatches) {
        const res = await call({ verb: 'begin_task', title: 'T', request_id: 'r', ...triple });
        assert.equal(res.ok === false && res.code, 'SESSION_NOT_SELECTED');
      }
    });
  });

  it('rejects begin_task declared for a different worktree than the linked one', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      const other = await mkdtemp(join(tmpdir(), 'slip-daemon-other-'));
      try {
        await attachConnected(call, worktree, store);
        const res = await call({ verb: 'begin_task', title: 'T', request_id: 'r', worktree: other, ...IDENTITY });
        assert.equal(res.ok === false && res.code, 'SESSION_NOT_SELECTED');
      } finally {
        await rm(other, { recursive: true, force: true });
      }
    });
  });

  it('canonicalizes a symlinked declared worktree so it still matches the linked capture', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      const linkParent = await mkdtemp(join(tmpdir(), 'slip-daemon-link-'));
      const link = join(linkParent, 'wt');
      await symlink(await realpath(worktree), link);
      try {
        await attachConnected(call, worktree, store);
        const res = await call({ verb: 'begin_task', title: 'T', request_id: 'r', worktree: link, ...IDENTITY });
        assert.equal(res.ok, true);
      } finally {
        await rm(linkParent, { recursive: true, force: true });
      }
    });
  });

  it('fails begin_task closed when the identity triple is absent', async () => {
    await withDaemon(async ({ worktree, store, call }) => {
      await attachConnected(call, worktree, store);
      const res = await call({ verb: 'begin_task', title: 'T', request_id: 'r' });
      assert.equal(res.ok === false && res.code, 'IDENTITY_UNRESOLVED');
    });
  });

  it('rejects begin_task and detach when nothing is attached', async () => {
    await withDaemon(async ({ worktree, call }) => {
      const bt = await call({ verb: 'begin_task', worktree, ...IDENTITY, title: 'T', request_id: 'r' });
      assert.equal(bt.ok === false && bt.code, 'SESSION_NOT_SELECTED');
      const dt = await call({ verb: 'detach', target: worktree });
      assert.equal(dt.ok === false && dt.code, 'TARGET_NOT_FOUND');
    });
  });

  it('rejects ask when no capture is selected', async () => {
    await withDaemon(async ({ call }) => {
      const res = await call({
        verb: 'ask', session_id: ASK_ID, request_id: ASK_REQUEST,
        text: 'What changed?', context: ASK_CONTEXT,
      });
      assert.equal(res.ok === false && res.code, 'SESSION_NOT_SELECTED');
    });
  });

  it('queues an ask against the selected capture, copies its target, and coalesces retries', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-ask-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-ask-wt-'));
    let sourceInput: unknown;
    const daemon = await startDaemon({
      storeDir: store,
      captureDependencies: {
        platform: createFakePlatform(), enumerate: async () => {},
        readQuestionContext: async (input) => { sourceInput = input; return 'historic selected source'; },
      },
    });
    const call = controlCall(daemon.socketPath);
    try {
      const attached = await attachConnected(call, worktree, store);
      const sessionId = rec(attached).session_id!;
      const ask = { verb: 'ask', session_id: sessionId, request_id: ASK_REQUEST,
        text: 'What changed?', context: ASK_CONTEXT,
        // A client cannot supply or override routing identity.
        harness: 'codex', harness_session_id: 'attacker', worktree: '/elsewhere' };
      const first = await call(ask);
      assert.equal(first.ok, true);
      const duplicate = await call(ask);
      assert.equal(rec(duplicate).duplicate, true);
      assert.equal(rec(first).question_id, rec(duplicate).question_id);
      const conflict = await call({ ...ask, text: 'Different question' });
      assert.equal(conflict.ok === false && conflict.code, 'REQUEST_CONFLICT');
      const source = sourceInput as { sessionId: string; boundary: bigint; context: unknown };
      assert.equal(source.sessionId, sessionId);
      assert.ok(source.boundary >= 1n);
      assert.deepEqual(source.context, ASK_CONTEXT);
      const lines = (await readFile(sessionLogPath(store, sessionId), 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(line)) as Array<Record<string, unknown>>;
      const event = lines.find((line) => line.type === 'slipstream.question.queued.v1')!;
      const data = event.data as Record<string, unknown>;
      assert.deepEqual(data.target, { ...IDENTITY, worktree: await realpath(worktree) });
      assert.deepEqual((data.context as Record<string, unknown>).selected_text, 'historic selected source');
      assert.equal(lines.filter((line) => line.type === 'slipstream.question.queued.v1').length, 1);
    } finally {
      await daemon.stop();
      await rm(store, { recursive: true, force: true });
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it('drains an admitted source read through detach, then refuses the question after a capture-only reattach', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-ask-drain-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-ask-drain-wt-'));
    let releaseRead!: () => void; let enteredRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const entered = new Promise<void>((resolve) => { enteredRead = resolve; });
    const daemon = await startDaemon({ storeDir: store, captureDependencies: {
      platform: createFakePlatform(), enumerate: async () => {},
      readQuestionContext: async () => { enteredRead(); await readGate; return 'recorded source'; },
    } });
    const call = controlCall(daemon.socketPath);
    try {
      const attached = await attachConnected(call, worktree, store);
      const oldId = rec(attached).session_id!;
      const askP = call({ verb: 'ask', session_id: oldId, request_id: ASK_REQUEST, text: 'Question', context: ASK_CONTEXT });
      await entered;
      let detached = false;
      const detachP = call({ verb: 'detach', target: worktree }).then((r) => { detached = true; return r; });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(detached, false, 'detach must drain the admitted source read');
      releaseRead();
      assert.equal((await askP).ok, true);
      assert.equal((await detachP).ok, true);
      assert.equal(await attachWatchOnly(call, worktree), oldId);
      const oldRetry = await call({ verb: 'ask', session_id: oldId, request_id: ASK_REQUEST, text: 'Question', context: ASK_CONTEXT });
      // The earlier link is not carried across a detach and watch-only resume.
      assert.equal(oldRetry.ok === false && oldRetry.code, 'AGENT_NOT_CONNECTED');
    } finally { releaseRead?.(); await daemon.stop(); await rm(store, { recursive: true, force: true }); await rm(worktree, { recursive: true, force: true }); }
  });

  it('preserves one queued event when the reply times out and the same id is retried', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-ask-retry-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-ask-retry-wt-'));
    let releaseRead!: () => void; let enteredRead!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const entered = new Promise<void>((resolve) => { enteredRead = resolve; });
    const daemon = await startDaemon({ storeDir: store, captureDependencies: {
      platform: createFakePlatform(), enumerate: async () => {},
      readQuestionContext: async () => { enteredRead(); await gate; return 'recorded source'; },
    } });
    const reqBase = (id: string): CallRequest => ({ verb: 'ask', session_id: id, request_id: ASK_REQUEST, text: 'Question', context: ASK_CONTEXT });
    try {
      const call = controlCall(daemon.socketPath);
      const attached = await attachConnected(call, worktree, store);
      const id = rec(attached).session_id!;
      const unknown = sendControlRequest({ socketPath: daemon.socketPath, request: { v: 1, ...reqBase(id) }, responseTimeoutMs: 10 });
      await entered;
      await assert.rejects(unknown, OutcomeUnknownError);
      releaseRead();
      const retry = await sendControlRequest({ socketPath: daemon.socketPath, request: { v: 1, ...reqBase(id) } });
      assert.equal(retry.ok, true);
      assert.equal(rec(retry).duplicate, true);
      const events = (await readFile(sessionLogPath(store, id), 'utf8')).split('\n').filter(Boolean);
      assert.equal(events.filter((line) => JSON.parse(line).type === 'slipstream.question.queued.v1').length, 1);
    } finally { releaseRead?.(); await daemon.stop(); await rm(store, { recursive: true, force: true }); await rm(worktree, { recursive: true, force: true }); }
  });

  it('drains an admitted append during shutdown before releasing the daemon store', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-ask-stop-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-ask-stop-wt-'));
    let releaseAppend!: () => void; let enteredAppend!: () => void;
    const gate = new Promise<void>((resolve) => { releaseAppend = resolve; });
    const entered = new Promise<void>((resolve) => { enteredAppend = resolve; });
    const daemon = await startDaemon({ storeDir: store, captureDependencies: {
      platform: createFakePlatform(), enumerate: async () => {}, readQuestionContext: async () => 'recorded source',
      createLog: async (opts) => {
        const log = await createLog(opts);
        return { ...log, append: async (input) => {
          if (input.type === 'slipstream.question.queued.v1') { enteredAppend(); await gate; }
          return log.append(input);
        } };
      },
    } });
    try {
      const call = controlCall(daemon.socketPath);
      const attached = await attachConnected(call, worktree, store);
      const id = rec(attached).session_id!;
      const ask = sendControlRequest({ socketPath: daemon.socketPath, request: { v: 1, verb: 'ask', session_id: id, request_id: ASK_REQUEST, text: 'Question', context: ASK_CONTEXT } });
      // Shutdown destroys the socket before the append gate opens; attach a
      // rejection handler now so Node never treats the expected unknown outcome
      // as unhandled while the stop assertion is in progress.
      void ask.catch(() => {});
      await entered;
      let stopped = false;
      const stop = daemon.stop().then(() => { stopped = true; });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(stopped, false, 'shutdown must drain the admitted append');
      releaseAppend();
      await assert.rejects(ask, OutcomeUnknownError);
      await stop;
      const events = (await readFile(sessionLogPath(store, id), 'utf8')).split('\n').filter(Boolean);
      assert.equal(events.filter((line) => JSON.parse(line).type === 'slipstream.question.queued.v1').length, 1);
    } finally { releaseAppend?.(); await daemon.stop().catch(() => {}); await rm(store, { recursive: true, force: true }); await rm(worktree, { recursive: true, force: true }); }
  });

  it('does not accept an ask after a daemon restart and capture-only resume', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-ask-restart-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-ask-restart-wt-'));
    const deps = { platform: createFakePlatform(), enumerate: async () => {}, readQuestionContext: async () => 'recorded source' };
    let daemon = await startDaemon({ storeDir: store, captureDependencies: deps });
    try {
      const oldId = rec(await attachConnected(controlCall(daemon.socketPath), worktree, store)).session_id!;
      await daemon.stop();
      daemon = await startDaemon({ storeDir: store, captureDependencies: { ...deps, platform: createFakePlatform() } });
      assert.equal(await attachWatchOnly(controlCall(daemon.socketPath), worktree), oldId);
      const old = await sendControlRequest({ socketPath: daemon.socketPath, request: { v: 1, verb: 'ask', session_id: oldId, request_id: ASK_REQUEST, text: 'Question', context: ASK_CONTEXT } });
      assert.equal(old.ok === false && old.code, 'AGENT_NOT_CONNECTED');
    } finally { await daemon.stop().catch(() => {}); await rm(store, { recursive: true, force: true }); await rm(worktree, { recursive: true, force: true }); }
  });

  it('detaches to stopped and keeps the session readable at its final seq', async () => {
    await withDaemon(async ({ daemon, worktree, store, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      assert.equal((await call({ verb: 'begin_task', title: 'T', request_id: 'r', worktree, ...IDENTITY })).ok, true);

      const detach = await call({ verb: 'detach', target: worktree });
      assert.equal(detach.ok, true);
      assert.deepEqual([rec(detach).state, rec(detach).reason], ['stopped', 'detached']);
      assert.equal((await captureRow(call, id)).state, 'stopped');
      const lines = (await readFile(sessionLogPath(store, id), 'utf8')).trim().split('\n');
      const last = JSON.parse(lines.at(-1)!) as { type: string; seq: string };
      assert.equal(last.type, 'slipstream.capture.stopped.v1');
      const finalSeq = last.seq;

      // The reader still serves the detached session, pinned at its final seq.
      const res = await fetch(`${daemon.readerUrl}/v1/sessions`, {
        headers: { authorization: `Bearer ${daemon.readerToken}` },
      });
      const body = (await res.json()) as { id: string; durable_seq: string }[];
      const entry = body.find((s) => s.id === id);
      assert.ok(entry);
      assert.equal(entry!.durable_seq, finalSeq);
    });
  });

  it('rejects an unknown verb with a PROTOCOL error', async () => {
    await withDaemon(async ({ call }) => {
      const res = await call({ verb: 'frobnicate' });
      assert.equal(res.ok === false && res.code, 'PROTOCOL');
    });
  });

  it('rejects a request whose protocol version is not 1 before it mutates', async () => {
    await withDaemon(async ({ daemon }) => {
      const raw = (line: string): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          const sock = connect(daemon.socketPath);
          let buf = '';
          sock.on('connect', () => sock.write(line + '\n'));
          sock.on('data', (d) => { buf += d.toString('utf8'); });
          sock.on('end', () => {
            try { resolve(JSON.parse(buf) as Record<string, unknown>); }
            catch (err) { reject(err); }
          });
          sock.on('error', reject);
        });
      // v:999 must be refused, and an attach carried on it must never run.
      const res = await raw(JSON.stringify({ v: 999, verb: 'attach', worktree: '/x', ...IDENTITY }));
      assert.equal(res.ok, false);
      assert.equal(res.code, 'PROTOCOL');
    });
  });

  it('reports the canonical worktree when attached through a symlink', async () => {
    await withDaemon(async ({ worktree, call }) => {
      const link = await mkdtemp(join(tmpdir(), 'slip-daemon-lnk-'));
      const linked = join(link, 'wt');
      await symlink(worktree, linked);
      try {
        const id = await attachWatchOnly(call, linked);
        assert.equal((await captureRow(call, id)).root, await realpath(worktree));
        assert.equal((await captureRow(call, linked)).session_id, id);
      } finally {
        await rm(link, { recursive: true, force: true });
      }
    });
  });

  it('stops recording and refuses tasks when a capture loses its session lock', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-wt-'));
    const d = await startDaemon({
      storeDir: store,
      captureDependencies: { platform: createFakePlatform(), enumerate: async () => {} },
    });
    const call = controlCall(d.socketPath);
    try {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      // Steal the session's lock: overwrite its owner.lock with a foreign nonce.
      // The daemon's session heartbeat detects the loss on its next beat.
      const lockPath = join(store, 'sessions', id, 'owner.lock');
      const thief = `${lockPath}.thief`;
      await writeFile(thief, JSON.stringify({ pid: process.pid, nonce: 'thief-nonce' }), 'utf8');
      await rename(thief, lockPath);

      // The session heartbeat (~2s) notices the loss.
      const row = await waitForRow(call, id, (r) => r.state === 'not_recording', 'not_recording');
      assert.equal(row.reason, 'storage-unavailable');

      const bt = await call({ verb: 'begin_task', title: 'T', request_id: 'after-loss', worktree, ...IDENTITY });
      assert.equal(bt.ok === false && bt.code, 'STORAGE_UNAVAILABLE');
    } finally {
      await d.stop();
      await rm(store, { recursive: true, force: true });
      await rm(worktree, { recursive: true, force: true });
    }
  });
});

/** A daemon with a verified Claude root transcript for chat `root` in `worktree`. */
async function withClaudeRoot(
  fn: (ctx: {
    store: string; worktree: string; transcript: string;
    call: (req: CallRequest) => Promise<ResponseEnvelope>;
    attachReq: CallRequest; claimReq: CallRequest; answerReq: CallRequest;
    listedConnection: () => Promise<unknown>;
  }) => Promise<void>,
): Promise<void> {
  const store = await mkdtemp(join(tmpdir(), 'slip-daemon-agent-'));
  const worktree = await realpath(await mkdtemp(join(tmpdir(), 'slip-daemon-agent-wt-')));
  const transcript = join(store, 'root.jsonl');
  await writeFile(transcript, JSON.stringify({ type: 'user', sessionId: 'root', cwd: worktree,
    version: '2.1.283', entrypoint: 'sdk-cli', userType: 'external', isSidechain: false }) + '\n');
  const daemon = await startDaemon({ storeDir: store, captureDependencies: {
    platform: createFakePlatform(), enumerate: async () => {}, readQuestionContext: async () => 'selected',
  } });
  const call = controlCall(daemon.socketPath);
  try {
    await fn({
      store, worktree, transcript, call,
      attachReq: { verb: 'attach', worktree, harness: 'claude-code', harness_session_id: 'root', root_transcript: transcript },
      claimReq: { verb: 'claim_question', harness: 'claude-code', harness_session_id: 'root', worktree, transcript_path: transcript },
      answerReq: { verb: 'answer_question', harness: 'claude-code', harness_session_id: 'root', worktree, text: 'connected' },
      listedConnection: async () => {
        const res = await fetch(`${daemon.readerUrl}/v1/sessions`, { headers: { authorization: `Bearer ${daemon.readerToken}` } });
        return ((await res.json()) as Array<{ agent_connection: unknown }>)[0]!.agent_connection;
      },
    });
  } finally {
    await daemon.stop();
    await rm(store, { recursive: true, force: true });
    await rm(worktree, { recursive: true, force: true });
  }
}

async function connectionEvents(store: string, sessionId: string): Promise<Array<{ seq: string; data: Record<string, unknown> }>> {
  return (await readFile(sessionLogPath(store, sessionId), 'utf8')).trim().split('\n')
    .map(s => JSON.parse(s) as { type: string; seq: string; data: Record<string, unknown> })
    .filter(e => e.type === 'slipstream.agent.connection.v1');
}

describe('daemon agent readiness', () => {
  it('starts a bound capture setup-pending and refuses questions until the setup check returns', async () => {
    await withClaudeRoot(async ({ store, worktree, call, attachReq, claimReq, answerReq, listedConnection }) => {
      const attached = await call(attachReq);
      assert.deepEqual(await listedConnection(), { state: 'setup_pending' });
      assert.equal(rec(attached).agent_connection, 'setup_pending');
      const sessionId = rec(attached).session_id!;
      const target = { harness: 'claude-code', harness_session_id: 'root' };
      const g = rec(attached).binding_generation;
      assert.deepEqual((await connectionEvents(store, sessionId)).map(e => e.data),
        [{ state: 'setup_pending', binding_generation: g, target, session_id: sessionId }]);
      assert.equal((await bindingOf(call, sessionId))?.state, 'setup_pending');
      const ask = { verb: 'ask', session_id: sessionId, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT };
      const refused = await call(ask);
      assert.equal(refused.ok === false && refused.code, 'AGENT_NOT_CONNECTED');

      const claimed = rec(await call(claimReq)) as unknown as { question: unknown; setup_check: { check_id: string } };
      assert.equal(claimed.question, null);
      const checkId = claimed.setup_check.check_id;
      assert.match(checkId, /^[0-9a-f-]{36}$/);
      assert.deepEqual(rec(await call(claimReq)), { v: 1, ok: true, question: null }, 'a check is delivered once per arm');

      const accepted = rec(await call({ ...answerReq, question_id: checkId }));
      assert.deepEqual({ ...accepted, answered_at_ms: 0 }, { v: 1, ok: true, session_id: sessionId, question_id: checkId,
        event_id: accepted.seq, seq: accepted.seq, answered_at_ms: 0, duplicate: false });
      assert.equal(typeof accepted.answered_at_ms, 'number');
      assert.deepEqual(rec(await call({ ...answerReq, question_id: checkId })), { ...accepted, duplicate: true });
      const events = await connectionEvents(store, sessionId);
      assert.deepEqual(events.map(e => e.data.state), ['setup_pending', 'connected']);
      assert.equal(events[1]!.seq, accepted.seq);
      assert.equal((await bindingOf(call, sessionId))?.state, 'connected');
      assert.deepEqual(await listedConnection(), { state: 'connected' });
      assert.equal((await call(ask)).ok, true);
      await call({ verb: 'detach', target: worktree });
      assert.deepEqual(await listedConnection(), { state: 'disconnected', reason: 'capture_not_live' });
    });
  });

  it('accepts the setup check only from the bound chat', async () => {
    await withClaudeRoot(async ({ call, attachReq, claimReq, answerReq }) => {
      const sessionId = rec(await call(attachReq)).session_id!;
      const checkId = (rec(await call(claimReq)) as unknown as { setup_check: { check_id: string } }).setup_check.check_id;
      for (const bad of [{ harness: 'codex' }, { harness_session_id: 'other' }, { worktree: tmpdir() }]) {
        const res = await call({ ...answerReq, question_id: checkId, ...bad });
        assert.equal(res.ok === false && res.code, 'SESSION_NOT_SELECTED', JSON.stringify(bad));
      }
      const blank = await call({ ...answerReq, question_id: checkId, text: ' ' });
      assert.equal(blank.ok === false && blank.code, 'INVALID_ANSWER');
      assert.equal((await bindingOf(call, sessionId))?.state, 'setup_pending');
    });
  });

  it('reports the same capture when the same chat attaches again, re-arming a pending check', async () => {
    await withClaudeRoot(async ({ store, worktree, call, attachReq, claimReq, answerReq }) => {
      const first = rec(await call(attachReq));
      await call(claimReq);
      const linked = join(store, 'linked');
      await symlink(worktree, linked);
      const again = rec(await call({ ...attachReq, worktree: linked }));
      assert.deepEqual(again, { v: 1, ok: true, session_id: first.session_id, state: 'recording',
        binding_generation: first.binding_generation, agent_connection: 'setup_pending', already_active: true, created: false });
      const rearmed = (rec(await call(claimReq)) as unknown as { setup_check?: { check_id: string } }).setup_check;
      assert.ok(rearmed, 'a repeated attach re-arms the pending check');
      await call({ ...answerReq, question_id: rearmed.check_id });
      const connected = rec(await call(attachReq));
      assert.equal(connected.agent_connection, 'connected');
      assert.equal(connected.already_active, true);
      assert.deepEqual(rec(await call(claimReq)), { v: 1, ok: true, question: null });
      assert.deepEqual((await connectionEvents(store, first.session_id!)).map(e => e.data.state), ['setup_pending', 'connected']);
    });
  });

  it('refuses another chat in the same workspace with BINDING_EXISTS and keeps the existing link', async () => {
    await withClaudeRoot(async ({ store, worktree, call, attachReq }) => {
      const first = rec(await call(attachReq));
      const otherTranscript = join(store, 'other.jsonl');
      await writeFile(otherTranscript, JSON.stringify({ type: 'user', sessionId: 'other', cwd: worktree,
        version: '2.1.283', entrypoint: 'sdk-cli', userType: 'external', isSidechain: false }) + '\n');
      const before = await captureRow(call, first.session_id!);
      const other = await call({ ...attachReq, harness_session_id: 'other', root_transcript: otherTranscript });
      assert.equal(other.ok === false && other.code, 'BINDING_EXISTS');
      assert.equal(other.ok === false && `${other.code}: ${other.message}`,
        `BINDING_EXISTS: claude-code chat root is already linked to the capture of ${worktree} (session ${first.session_id}). `
        + `That link was kept. To link this chat here instead, run: slipstream unlink --session ${first.session_id}, `
        + 'then run slipstream attach again from this chat.');
      assert.deepEqual(await captureRow(call, first.session_id!), before);
    });
  });

  it('refuses the same chat in another workspace with BINDING_EXISTS naming the linked capture', async () => {
    await withClaudeRoot(async ({ worktree, call, attachReq }) => {
      const first = rec(await call(attachReq));
      const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'slip-daemon-agent-else-')));
      const moved = join(elsewhere, 'root.jsonl');
      await writeFile(moved, JSON.stringify({ type: 'user', sessionId: 'root', cwd: elsewhere,
        version: '2.1.283', entrypoint: 'sdk-cli', userType: 'external', isSidechain: false }) + '\n');
      try {
        const res = await call({ ...attachReq, worktree: elsewhere, root_transcript: moved });
        assert.equal(res.ok === false && res.code, 'BINDING_EXISTS');
        assert.ok(res.ok === false && res.message.includes(`capture of ${worktree} (session ${first.session_id})`),
          res.ok === false ? res.message : '');
        assert.equal((await captureRow(call, first.session_id!)).state, 'recording');
      } finally { await rm(elsewhere, { recursive: true, force: true }); }
    });
  });

  it('reports no agent connection for a watch-only capture', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      const attached = rec(await call({ verb: 'attach', mode: 'watch-only', worktree }));
      assert.equal(attached.binding_generation, undefined);
      await waitForRow(call, attached.session_id!, (row) => row.state === 'recording');
      assert.equal((await captureRow(call, attached.session_id!)).binding, null);
      assert.deepEqual(await connectionEvents(store, attached.session_id!), []);
      const res = await call({ verb: 'ask', session_id: attached.session_id, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT });
      assert.equal(res.ok === false && res.code, 'AGENT_NOT_CONNECTED');
    });
  });
});

const ABSENT_ID = '99999999-9999-4999-8999-999999999999';
const HEX_LIVE = 'a'.repeat(64);
const HEX_DEAD = 'b'.repeat(64);

/** A durable session log referencing one blob, seeded straight onto disk so a
 * maintenance test does not depend on capture internals. */
async function seedSession(store: string, id: string, sha: string): Promise<void> {
  await mkdir(join(store, 'sessions', id), { recursive: true });
  const rec = {
    seq: '1', type: 'slipstream.file.baselined.v1',
    data: { session_id: id, path: 'f', snapshot: { kind: 'content', sha256: sha, size: 3 } },
  };
  await writeFile(sessionLogPath(store, id), JSON.stringify(rec) + '\n', 'utf8');
}

async function seedBlob(store: string, sha: string): Promise<void> {
  const path = blobPath(store, sha);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'xyz', 'utf8');
}

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

describe('daemon maintenance verbs', () => {
  it('refuses to delete a well-formed session id that names no session', async () => {
    await withDaemon(async ({ call }) => {
      const res = await call({ verb: 'delete_session', session_id: ABSENT_ID });
      assert.equal(res.ok === false && res.code, 'SESSION_NOT_FOUND');
    });
  });

  it('refuses a delete whose session id is structurally invalid', async () => {
    await withDaemon(async ({ call }) => {
      const res = await call({ verb: 'delete_session', session_id: '../etc' });
      assert.equal(res.ok === false && res.code, 'PROTOCOL');
    });
  });

  it('tombstones a detached session and removes its history', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, ABSENT_ID, HEX_LIVE);
      const res = await call({ verb: 'delete_session', session_id: ABSENT_ID });
      assert.equal(res.ok, true);
      assert.equal(rec(res).session_id, ABSENT_ID);
      assert.equal(await exists(tombstonePath(store, ABSENT_ID)), true);
      assert.equal(await exists(sessionLogPath(store, ABSENT_ID)), false);
    });
  });

  it('is idempotent: deleting an already-removed session still succeeds', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, ABSENT_ID, HEX_LIVE);
      await call({ verb: 'delete_session', session_id: ABSENT_ID });
      const again = await call({ verb: 'delete_session', session_id: ABSENT_ID });
      assert.equal(again.ok, true);
    });
  });

  it('refuses to delete a session that is still recording', async () => {
    await withDaemon(async ({ worktree, call }) => {
      const id = await attachWatchOnly(call, worktree);
      const res = await call({ verb: 'delete_session', session_id: id });
      assert.equal(res.ok === false && res.code, 'SESSION_ACTIVE');
    });
  });

  it('discloses committed removal when history cleanup fails after the tombstone', async () => {
    await withDaemon(async ({ store, call }) => {
      // events.jsonl as a directory makes the history unlink fail AFTER the tombstone
      // is durable: the response must say removal committed + cleanup retryable, and
      // the tombstone must survive (never rolled back).
      await mkdir(join(store, 'sessions', ABSENT_ID, 'events.jsonl'), { recursive: true });
      const res = await call({ verb: 'delete_session', session_id: ABSENT_ID });
      assert.equal(res.ok === false && res.code, 'STORAGE_UNAVAILABLE');
      assert.match(res.ok === false ? res.message : '', /logically removed|retryable/i);
      assert.equal(await exists(tombstonePath(store, ABSENT_ID)), true);
    });
  });

  it('reclaims an unreferenced blob and keeps a referenced one', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, ABSENT_ID, HEX_LIVE); // retained, references HEX_LIVE
      await seedBlob(store, HEX_LIVE);
      await seedBlob(store, HEX_DEAD);
      const res = await call({ verb: 'gc' });
      assert.equal(res.ok, true);
      assert.equal((res as unknown as Record<string, unknown>).removed, 1);
      assert.equal(await exists(blobPath(store, HEX_LIVE)), true);
      assert.equal(await exists(blobPath(store, HEX_DEAD)), false);
    });
  });

  it('finishes an interrupted deletion: removes residual history under a tombstone', async () => {
    await withDaemon(async ({ store, call }) => {
      // A delete that crashed after the tombstone but before cleanup: tombstone
      // present, log still on disk.
      await seedSession(store, ABSENT_ID, HEX_DEAD);
      await seedBlob(store, HEX_DEAD);
      await writeFile(tombstonePath(store, ABSENT_ID), '{"version":1}', 'utf8');
      const res = await call({ verb: 'gc' });
      assert.equal(res.ok, true);
      assert.equal(await exists(sessionLogPath(store, ABSENT_ID)), false);
      assert.equal(await exists(tombstonePath(store, ABSENT_ID)), true);
      // The removed session protects nothing, so its blob is reclaimed.
      assert.equal(await exists(blobPath(store, HEX_DEAD)), false);
    });
  });
});

describe('daemon singleton', () => {
  it('refuses to start a second daemon over a live one', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-'));
    const first = await startDaemon({
      storeDir: store,
      captureDependencies: { platform: createFakePlatform(), enumerate: async () => {} },
    });
    try {
      await assert.rejects(
        startDaemon({
          storeDir: store,
          captureDependencies: { platform: createFakePlatform(), enumerate: async () => {} },
        }),
        (err) => err instanceof DaemonAlreadyRunningError,
      );
    } finally {
      await first.stop();
      await rm(store, { recursive: true, force: true });
    }
  });

  it('refuses to remove a non-socket object squatting the control path', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-'));
    const squat = join(store, 'control.sock');
    await writeFile(squat, 'not a socket', 'utf8');
    try {
      await assert.rejects(
        startDaemon({
          storeDir: store,
          captureDependencies: { platform: createFakePlatform(), enumerate: async () => {} },
        }),
        /control path|not a socket|unresponsive|EADDRINUSE/i,
      );
      // The squatting file is preserved, never silently deleted.
      assert.equal((await stat(squat)).isFile(), true);
    } finally {
      await rm(store, { recursive: true, force: true });
    }
  });

  it('stops promptly even with an idle control connection open', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-'));
    const d = await startDaemon({
      storeDir: store,
      captureDependencies: { platform: createFakePlatform(), enumerate: async () => {} },
    });
    // Open a connection and send nothing: an unbounded idle connection must not
    // wedge server.close() during teardown.
    const sock = connect(d.socketPath);
    await new Promise<void>((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    try {
      await d.stop(); // would hang forever without idle-connection teardown
    } finally {
      sock.destroy();
      await rm(store, { recursive: true, force: true });
    }
  });

  it('does not leave a capture running when the daemon stops mid-attach', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-'));
    const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-wt-'));
    let releaseWatch: (() => void) | undefined;
    let subClosed = false;
    // A platform whose watch() blocks until released, so an attach is still
    // starting capture when the daemon is asked to stop.
    const platform: Platform = {
      watch: async (_o: WatchOptions): Promise<Subscription> => {
        await new Promise<void>((resolve) => { releaseWatch = resolve; });
        return { close: async () => { subClosed = true; } };
      },
    };
    const enumerate = async (): Promise<void> => {};
    const d = await startDaemon({ storeDir: store, captureDependencies: { platform, enumerate } });
    try {
      const attachP = sendControlRequest({
        socketPath: d.socketPath,
        request: { v: 1 as const, verb: 'attach', mode: 'watch-only', worktree },
        responseTimeoutMs: 5000,
      }).catch(() => {});
      // Wait until capture startup is blocked inside watch().
      while (releaseWatch === undefined) await new Promise((r) => setTimeout(r, 10));
      const stopP = d.stop();
      releaseWatch(); // let capture startup finish AFTER teardown began
      await stopP;
      await attachP;
      // The capture that finished starting after shutdown was stopped, not leaked.
      assert.equal(subClosed, true);
      // Ownership was released cleanly: a fresh daemon can take the store.
      const d2 = await startDaemon({
        storeDir: store,
        captureDependencies: { platform: createFakePlatform(), enumerate },
      });
      await d2.stop();
    } finally {
      releaseWatch?.();
      await rm(store, { recursive: true, force: true });
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it('unlinks the control socket on stop', async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-daemon-'));
    const d = await startDaemon({
      storeDir: store,
      captureDependencies: { platform: createFakePlatform(), enumerate: async () => {} },
    });
    const socketPath = d.socketPath;
    await stat(socketPath); // present while running
    await d.stop();
    await assert.rejects(() => stat(socketPath), /ENOENT/);
    await rm(store, { recursive: true, force: true });
  });
});

for (const staleLock of [false, true]) {
  it(`pre-probes a live listener without touching the store lock (stale=${staleLock})`, async () => {
    const store = await mkdtemp(join(tmpdir(), 'slip-probe-'));
    const lockPath = join(store, 'owner.lock');
    const original = JSON.stringify({ pid: process.pid, nonce: 'paused-owner' });
    if (staleLock) {
      await writeFile(lockPath, original, { mode: 0o600 });
      await utimes(lockPath, new Date(0), new Date(0));
    }
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(join(store, 'control.sock'), resolve));
    try {
      await assert.rejects(startDaemon({ storeDir: store }), DaemonAlreadyRunningError);
      if (staleLock) {
        assert.equal(await readFile(lockPath, 'utf8'), original);
        assert.equal((await stat(lockPath)).mtimeMs, 0);
      } else {
        await assert.rejects(stat(lockPath), { code: 'ENOENT' });
        await assert.rejects(stat(join(store, 'runtime')), { code: 'ENOENT' });
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(store, { recursive: true, force: true });
    }
  });
}

it('refuses a store a newer Slipstream wrote, leaving its record as it was and the store unlocked', async () => {
  const store = await mkdtemp(join(tmpdir(), 'slip-newer-'));
  const record = `${JSON.stringify({ version: 2, captures: [{ intent: 'from-the-future' }] })}\n`;
  await mkdir(join(store, 'control'), { recursive: true, mode: 0o700 });
  await writeFile(join(store, 'control', 'intent.json'), record, { mode: 0o600 });
  try {
    await assert.rejects(startDaemon({ storeDir: store }), IntentFromNewerVersionError);
    assert.equal(await readFile(join(store, 'control', 'intent.json'), 'utf8'), record);
    await assert.rejects(stat(join(store, 'owner.lock')), { code: 'ENOENT' });
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it('holds the store lock until an in-flight attach settles before shutting down', async () => {
  const store = await mkdtemp(join(tmpdir(), 'slip-stall-'));
  const worktree = await mkdtemp(join(tmpdir(), 'slip-wt-'));
  let enterWatch!: () => void;
  const entered = new Promise<void>((resolve) => { enterWatch = resolve; });
  let resolveWatch!: (subscription: Subscription) => void;
  const watch = new Promise<Subscription>((resolve) => { resolveWatch = resolve; });
  let subClosed = false;
  const subscription: Subscription = { close: async () => { subClosed = true; } };
  const d = await startDaemon({ storeDir: store, captureDependencies: {
    platform: { watch: () => { enterWatch(); return watch; } },
    enumerate: async () => {},
  } });
  try {
    const attach = sendControlRequest({ socketPath: d.socketPath,
      request: { v: 1, verb: 'attach', mode: 'watch-only', worktree },
    }).catch(() => {});
    await entered;
    let stopped = false;
    const stop = d.stop().then(() => { stopped = true; });
    // Cross the former five-second teardown bound to catch early lock release.
    await new Promise((resolve) => setTimeout(resolve, 5200));
    assert.equal(stopped, false);
    await stat(join(store, 'owner.lock'));
    assert.equal(subClosed, false);
    resolveWatch(subscription);
    await stop;
    await attach;
    assert.equal(subClosed, true);
    await assert.rejects(stat(join(store, 'owner.lock')), { code: 'ENOENT' });
  } finally {
    // Always unblock startup so a failed assertion cannot wedge cleanup.
    resolveWatch(subscription);
    await d.stop();
    await rm(store, { recursive: true, force: true });
    await rm(worktree, { recursive: true, force: true });
  }
});

it('reports a failed capture stop after store-lock loss without an unhandled rejection', async (t) => {
  const store = await mkdtemp(join(tmpdir(), 'slip-loss-'));
  const worktree = await mkdtemp(join(tmpdir(), 'slip-wt-'));
  let reportFailure!: (args: unknown[]) => void;
  const reported = new Promise<unknown[]>((resolve) => { reportFailure = resolve; });
  t.mock.method(console, 'error', (...args: unknown[]) => {
    if (String(args[0]).includes('teardown after store-lock loss failed')) reportFailure(args);
  });
  const stopError = new Error('watcher close failed');
  const d = await startDaemon({ storeDir: store, captureDependencies: {
    platform: { watch: async () => ({ close: async () => { throw stopError; } }) },
    enumerate: async () => {},
  } });
  let timer: NodeJS.Timeout | undefined;
  try {
    await attachWatchOnly(controlCall(d.socketPath), worktree);
    const thief = join(store, 'thief');
    await writeFile(thief, JSON.stringify({ pid: process.pid, nonce: 'thief' }));
    await rename(thief, join(store, 'owner.lock'));
    const args = await Promise.race([reported, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('teardown failure was not reported')), 6000);
    })]);
    assert.equal(args[1], stopError);
    await assert.rejects(d.stop(), /watcher close failed/);
  } finally {
    if (timer) clearTimeout(timer);
    await d.stop().catch(() => {});
    await rm(store, { recursive: true, force: true });
    await rm(worktree, { recursive: true, force: true });
  }
});

/** A daemon with real enumeration (so detached edits reconcile) over a store the
 * test keeps across daemon restarts. */
async function withResumeDaemon(
  fn: (ctx: { store: string; worktree: string; daemon: () => Daemon; call: Call;
    restart: (extra?: Partial<Parameters<typeof startDaemon>[0]>) => Promise<void> }) => Promise<void>,
  extra: Partial<Parameters<typeof startDaemon>[0]> = {},
): Promise<void> {
  const store = await mkdtemp(join(tmpdir(), 'slip-daemon-resume-'));
  const worktree = await mkdtemp(join(tmpdir(), 'slip-daemon-resume-wt-'));
  const start = (more: Partial<Parameters<typeof startDaemon>[0]> = {}) => startDaemon({ storeDir: store,
    captureDependencies: { platform: createFakePlatform(), readQuestionContext: async () => 'selected' }, ...extra, ...more });
  let daemon = await start();
  const call: Call = controlCall(daemon.socketPath);
  try {
    await fn({ store, worktree, daemon: () => daemon, call,
      restart: async (more) => { await daemon.stop(); daemon = await start(more); } });
  } finally {
    await daemon.stop().catch(() => {});
    await rm(store, { recursive: true, force: true });
    await rm(worktree, { recursive: true, force: true });
  }
}

/** A well-formed log for `root` written by the real writer, so lookup and
 * recovery see a genuine session that this daemon never touched. */
async function seedStartedSession(store: string, id: string, root: string, extra: PublicEventInput[] = []): Promise<void> {
  await mkdir(join(store, 'sessions', id), { recursive: true, mode: 0o700 });
  const log = await createLog({ filePath: sessionLogPath(store, id), sessionId: id });
  try {
    await log.append({ type: 'slipstream.session.started.v1', occurred_at_ms: 1, data: { root, max_bytes: 1024 } });
    for (const input of extra) await log.append(input);
  } finally { await log.close(); }
}

async function sessionsJson(daemon: Daemon): Promise<{ id: string; durable_seq: string }[]> {
  const res = await fetch(`${daemon.readerUrl}/v1/sessions`, { headers: { authorization: `Bearer ${daemon.readerToken}` } });
  return (await res.json()) as { id: string; durable_seq: string }[];
}

/** Read an SSE follow stream until `done` holds or the server ends it. A bounded
 * deadline aborts a stream the server never ends, so a failure cannot hang. */
async function follow(daemon: Daemon, id: string, after: string, done: (ids: string[]) => boolean,
  opened?: () => void): Promise<string[]> {
  const res = await fetch(`${daemon.readerUrl}/v1/sessions/${id}/events?follow=true`, {
    headers: { authorization: `Bearer ${daemon.readerToken}`, 'last-event-id': after },
    signal: AbortSignal.timeout(10_000) });
  opened?.();
  const ids: string[] = [];
  const reader = res.body!.getReader();
  let text = '';
  try {
    while (!done(ids)) {
      const { value, done: ended } = await reader.read();
      if (ended) break;
      text += Buffer.from(value).toString('utf8');
      let cut;
      while ((cut = text.indexOf('\n\n')) >= 0) {
        const frame = text.slice(0, cut); text = text.slice(cut + 2);
        const idLine = frame.split('\n').find(l => l.startsWith('id:'));
        if (idLine) ids.push(idLine.slice(3).trim());
      }
    }
  } catch { /* an aborted follower ends with a network error; ids so far stand */ }
  finally { await reader.cancel().catch(() => {}); }
  return ids;
}

/** Fails (rather than quietly passing) when a follower is not ended promptly by
 * the resume's freeze/activate abort; well below the follower's own 10s deadline. */
async function endedPromptly(follower: Promise<string[]>): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([follower, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('follower was not aborted by the resume')), 3000);
    })]);
  } finally { clearTimeout(timer); }
}

describe('daemon workspace resume', () => {
  it('resumes with a continuous seq and reconciles edits made while detached', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call }) => {
      await writeFile(join(worktree, 'a.ts'), 'one');
      const id = await attachWatchOnly(call, worktree);
      assert.equal((await call({ verb: 'detach', target: worktree })).ok, true);
      const before = await readLog(store, id);
      await writeFile(join(worktree, 'a.ts'), 'two');
      assert.equal(await attachWatchOnly(call, worktree), id);
      const after = await readLog(store, id);
      assert.deepEqual(after.map(e => e.seq), after.map((_, i) => String(i + 1)));
      const tail = after.slice(before.length);
      assert.equal(tail[0]!.type, 'slipstream.session.resumed.v1');
      assert.equal(tail[0]!.seq, String(before.length + 1));
      assert.ok(tail.some(e => e.type === 'slipstream.capture.gap.v1' && e.data.reason === 'restart'));
      assert.ok(tail.some(e => e.type === 'slipstream.file.changed.v1' && e.data.path === 'a.ts'));
    });
  });

  it('resumes a session recorded by a previous daemon run', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call, restart }) => {
      await writeFile(join(worktree, 'a.ts'), 'one');
      const id = await attachWatchOnly(call, worktree);
      const before = (await readLog(store, id)).length;
      await restart();
      await writeFile(join(worktree, 'a.ts'), 'two');
      assert.equal(await attachWatchOnly(call, worktree), id);
      const after = await readLog(store, id);
      assert.equal(after[before]!.type, 'slipstream.session.resumed.v1');
      assert.ok(after.slice(before).some(e => e.type === 'slipstream.file.changed.v1' && e.data.path === 'a.ts'));
    });
  });

  it('resumes through a symlinked path to the same workspace', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call }) => {
      const id = await attachWatchOnly(call, worktree);
      await call({ verb: 'detach', target: worktree });
      const alias = join(store, 'alias');
      await symlink(worktree, alias);
      assert.equal(await attachWatchOnly(call, alias), id);
    });
  });

  it('links a different chat after a resume and runs a fresh setup check for it', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      await call({ verb: 'detach', target: worktree });
      await attachWatchOnly(call, worktree);
      const transcriptB = join(store, 'chat-b.jsonl');
      await writeFile(transcriptB, JSON.stringify({ type: 'user', sessionId: 'chat-b', cwd: await realpath(worktree),
        version: '2.1.283', entrypoint: 'sdk-cli', userType: 'external', isSidechain: false }) + '\n');
      const b = await call({ verb: 'attach', worktree, harness: 'claude-code', harness_session_id: 'chat-b', root_transcript: transcriptB });
      assert.equal(rec(b).session_id, id);
      assert.equal(rec(b).agent_connection, 'setup_pending');
      const log = await readLog(store, id);
      const resumedAt = log.findIndex(e => e.type === 'slipstream.session.resumed.v1');
      const pending = log.slice(resumedAt).filter(e => e.type === 'slipstream.agent.connection.v1');
      assert.equal(pending.length, 1);
      assert.deepEqual(pending[0]!.data.target, { harness: 'claude-code', harness_session_id: 'chat-b' });
      const ask = await call({ verb: 'ask', session_id: id, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT });
      assert.equal(ask.ok === false && ask.code, 'AGENT_NOT_CONNECTED');
    });
  });

  it('starts a new session after the workspace\'s session was removed', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ worktree, call }) => {
      const id = await attachWatchOnly(call, worktree);
      await call({ verb: 'detach', target: worktree });
      assert.equal((await call({ verb: 'delete_session', session_id: id })).ok, true);
      const fresh = await call({ verb: 'attach', mode: 'watch-only', worktree });
      assert.equal(fresh.ok, true);
      assert.notEqual(rec(fresh).session_id, id);
    });
  });

  it('starts a new session and warns when the only candidate has an unreadable first record', { timeout: 30_000 }, async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    await withResumeDaemon(async ({ store, worktree, call }) => {
      await mkdir(join(store, 'sessions', ABSENT_ID), { recursive: true });
      await writeFile(sessionLogPath(store, ABSENT_ID), '{"torn');
      const res = await call({ verb: 'attach', mode: 'watch-only', worktree });
      assert.equal(res.ok, true);
      assert.notEqual(rec(res).session_id, ABSENT_ID);
      assert.ok(errors.mock.calls.some(c => String(c.arguments[0]).includes(ABSENT_ID)));
    });
  });
});

const RETRY_ONLY = /^(?=[\s\S]*Retry attach)(?![\s\S]*slipstream delete)/;

describe('daemon workspace resume fails closed', () => {
  const ID = '55555555-5555-4555-8555-555555555555';
  async function expectResumeFailed(store: string, daemon: Daemon, call: Call, worktree: string, remedy: RegExp, H?: string): Promise<void> {
    const before = await readdir(join(store, 'sessions'));
    const res = await call({ verb: 'attach', mode: 'watch-only', worktree });
    let message: string;
    if (res.ok === false) {
      // The lookup itself failed: nothing was admitted.
      assert.equal(res.code, 'SESSION_RESUME_FAILED');
      message = res.message;
      assert.deepEqual((rec(await call({ verb: 'status' })) as { captures?: unknown[] }).captures, []);
    } else {
      // Admitted under the existing session; its start failed.
      assert.equal(rec(res).session_id, ID);
      const row = await waitForRow(call, ID, (r) => r.state === 'not_recording', 'not_recording');
      assert.equal(row.reason, 'resume-failed');
      message = String(row.message);
    }
    assert.match(message, new RegExp(ID));
    assert.match(message, remedy);
    assert.deepEqual((await readdir(join(store, 'sessions'))).sort(), before.sort(), 'no fallback session may be minted');
    if (H !== undefined) assert.equal((await sessionsJson(daemon)).find(s => s.id === ID)?.durable_seq, H);
  }
  const change = (sha: string): PublicEventInput => ({ type: 'slipstream.file.baselined.v1', occurred_at_ms: 2,
    data: { path: 'f', snapshot: { kind: 'content', sha256: sha, size: 3 } } });
  const scope = (at: number): PublicEventInput => ({ type: 'slipstream.capture.scope.v1', occurred_at_ms: at,
    data: { policy: 'filesystem', status: 'active' } } as PublicEventInput);

  it('on a corrupt record in the middle of the log', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call, daemon }) => {
      await seedStartedSession(store, ID, await realpath(worktree), [scope(2), scope(3)]);
      const lines = (await readFile(sessionLogPath(store, ID), 'utf8')).split('\n');
      lines[1] = '{"seq":"2","broken":true}';
      await writeFile(sessionLogPath(store, ID), lines.join('\n'));
      await expectResumeFailed(store, daemon(), call, worktree, /Restore its data/, '3');
    });
  });

  it('on an unreadable final record', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call, daemon }) => {
      await seedStartedSession(store, ID, await realpath(worktree));
      await writeFile(sessionLogPath(store, ID), (await readFile(sessionLogPath(store, ID), 'utf8')) + 'garbage\n');
      // The listing reads the same corrupt tail, so its durable_seq is not asserted.
      await expectResumeFailed(store, daemon(), call, worktree, /Restore its data/);
    });
  });

  it('with the retry remedy, not the delete remedy, when the lookup hits a transient read failure', { timeout: 30_000 }, async () => {
    const transient = Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    const workspaceLookup: typeof findWorkspaceSession = async () => { throw new WorkspaceLookupError(ID, transient); };
    await withResumeDaemon(async ({ store, worktree, call, daemon }) => {
      await seedStartedSession(store, ID, await realpath(worktree));
      await expectResumeFailed(store, daemon(), call, worktree, RETRY_ONLY);
    }, { workspaceLookup });
  });

  it('on a missing content blob', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call, daemon }) => {
      await seedStartedSession(store, ID, await realpath(worktree), [change(HEX_DEAD)]);
      await expectResumeFailed(store, daemon(), call, worktree, /Restore its data/, '2');
    });
  });

  it('with the retry remedy when an existing blob cannot be read temporarily', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call, daemon }) => {
      const blob = await (await createCas(join(store, 'blobs'))).put(Buffer.from('xyz'));
      await seedStartedSession(store, ID, await realpath(worktree), [change(blob.sha256)]);
      // The blob is present and intact, but an external permission change makes
      // this read fail now. That is retryable, not proof of corrupt history.
      await chmod(blobPath(store, blob.sha256), 0o000);
      await expectResumeFailed(store, daemon(), call, worktree, RETRY_ONLY, '2');
    });
  });

  it('on a session lock held by another live owner', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call, daemon }) => {
      await seedStartedSession(store, ID, await realpath(worktree));
      await writeFile(join(store, 'sessions', ID, 'owner.lock'), JSON.stringify({ pid: process.pid, nonce: 'someone-else' }));
      await expectResumeFailed(store, daemon(), call, worktree, RETRY_ONLY, '1');
    });
  });

  it('on a capture startup failure', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call, daemon, restart }) => {
      await seedStartedSession(store, ID, await realpath(worktree));
      const failing = createFakePlatform();
      failing.watch = async () => { throw new Error('watcher refused'); };
      await restart({ captureDependencies: { platform: failing } });
      await expectResumeFailed(store, daemon(), call, worktree, RETRY_ONLY, '1');
    });
  });
});

describe('daemon workspace resume fails closed at agent-connection setup', () => {
  it('keeps recording without a link when the setup record cannot be written, and records the unlink', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call, restart }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      await call({ verb: 'detach', target: worktree });
      const failingLog: typeof createLog = async (o) => {
        const log = await createLog(o);
        return { ...log, append: (input) => input.type === 'slipstream.agent.connection.v1'
          ? Promise.reject(new Error('injected connection append failure')) : log.append(input) };
      };
      await restart({ captureDependencies: { platform: createFakePlatform(), createLog: failingLog } });
      await attachWatchOnly(call, worktree);
      const res = await call({ verb: 'attach', worktree, ...IDENTITY, root_transcript: join(store, 'abc123.jsonl') });
      assert.equal(res.ok, false);
      assert.match(res.ok === false ? res.message : '', /injected connection append failure/);
      const row = await captureRow(call, id);
      assert.equal(row.state, 'recording');
      assert.equal((row.binding as { state: string }).state, 'unlinked');
      const log = await readLog(store, id);
      const binding = log.findLast(e => e.type === 'slipstream.agent.binding.v1')!;
      assert.deepEqual(log.at(-1)!.type, 'slipstream.agent.unlinked.v1');
      assert.equal(log.at(-1)!.data.binding_generation, binding.data.binding_generation);
    });
  });
});

describe('daemon workspace resume and readers', () => {
  it('a follower on the stopped session reconnects and receives every post-resume record once', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call, daemon }) => {
      const id = await attachWatchOnly(call, worktree);
      await call({ verb: 'detach', target: worktree });
      const H = (await readLog(store, id)).length;
      let opened!: () => void; const isOpen = new Promise<void>(r => { opened = r; });
      const first = follow(daemon(), id, String(H), () => false, opened);
      await isOpen;
      assert.equal(await attachWatchOnly(call, worktree), id);
      const seen = await endedPromptly(first); // ended by the freeze/activate abort
      const last = seen.at(-1) ?? String(H);
      const N = (await readLog(store, id)).length;
      assert.ok(N > H, 'the resume must have appended records past the follower\'s position');
      const rest = await follow(daemon(), id, last, ids => ids.at(-1) === String(N));
      const all = [...seen, ...rest];
      assert.deepEqual(all, Array.from({ length: N - H }, (_, i) => String(H + 1 + i)));
    });
  });

  it('a follower of a session from a previous daemon run also sees the resume', { timeout: 30_000 }, async () => {
    await withResumeDaemon(async ({ store, worktree, call, daemon, restart }) => {
      const id = await attachWatchOnly(call, worktree);
      await restart();
      const H = (await readLog(store, id)).length;
      let opened!: () => void; const isOpen = new Promise<void>(r => { opened = r; });
      const first = follow(daemon(), id, String(H), () => false, opened);
      await isOpen;
      assert.equal(await attachWatchOnly(call, worktree), id);
      const seen = await endedPromptly(first);
      const N = (await readLog(store, id)).length;
      assert.ok(N > H, 'the resume must have appended records past the follower\'s position');
      const rest = await follow(daemon(), id, seen.at(-1) ?? String(H), ids => ids.at(-1) === String(N));
      assert.deepEqual([...seen, ...rest], Array.from({ length: N - H }, (_, i) => String(H + 1 + i)));
    });
  });

  it('a finite read during the resume never goes past the pinned boundary', { timeout: 30_000 }, async () => {
    let hold = false;
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    let entered!: () => void; const entering = new Promise<void>(r => { entered = r; });
    // Hold inside the reconcile walk: it runs after session.resumed, the restart gap and
    // the scope record are already on disk, while the registry boundary must still be H.
    const held = { platform: createFakePlatform(), enumerate: async () => {
      if (hold) { hold = false; entered(); await gate; }
    } };
    await withResumeDaemon(async ({ store, worktree, call, daemon, restart }) => {
      const id = await attachWatchOnly(call, worktree);
      await call({ verb: 'detach', target: worktree });
      const H = (await readLog(store, id)).length;
      await restart({ captureDependencies: held });
      hold = true;
      const attachP = call({ verb: 'attach', mode: 'watch-only', worktree });
      try {
        await entering;
        assert.ok((await readLog(store, id)).length > H, 'records past H are already on disk');
        assert.equal((await sessionsJson(daemon())).find(s => s.id === id)?.durable_seq, String(H));
        const finite = await fetch(`${daemon().readerUrl}/v1/sessions/${id}/events?after=0`,
          { headers: { authorization: `Bearer ${daemon().readerToken}` } });
        assert.equal(finite.status, 200);
        assert.equal(finite.headers.get('slipstream-durable-seq'), String(H));
        const seqs = (await finite.text()).split('\n').filter(l => l !== '').map(l => BigInt((JSON.parse(l) as { seq: string }).seq));
        assert.ok(seqs.length > 0, 'the finite read must serve the pre-resume history');
        assert.ok(seqs.every(q => q <= BigInt(H)), `a finite read must stay at or below ${H}, saw ${seqs.at(-1)}`);
        assert.equal(seqs.at(-1), BigInt(H));
      } finally { release(); }
      const res = await attachP;
      assert.equal(rec(res).session_id, id);
    });
  });
});

describe('daemon workspace resume concurrency', () => {
  function heldLookup() {
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    let entered!: () => void; const entering = new Promise<void>(r => { entered = r; });
    let hold = true;
    const workspaceLookup: typeof findWorkspaceSession = async (s, r) => {
      if (hold) { hold = false; entered(); await gate; }
      return findWorkspaceSession(s, r);
    };
    return { workspaceLookup, release, entering };
  }

  it('lets delete_session run beside an attach still looking up its workspace, and gc wait for it', { timeout: 30_000 }, async () => {
    const held = heldLookup();
    await withResumeDaemon(async ({ worktree, call }) => {
      const attachP = call({ verb: 'attach', mode: 'watch-only', worktree });
      await held.entering;
      const del = await call({ verb: 'delete_session', session_id: ABSENT_ID });
      assert.equal(del.ok === false && del.code, 'SESSION_NOT_FOUND');
      const gcP = call({ verb: 'gc' });
      held.release();
      assert.equal((await attachP).ok, true);
      assert.equal((await gcP).ok, true);
    }, { workspaceLookup: held.workspaceLookup });
  });

  it('shutdown waits for an attach that is still looking up the workspace, and nothing starts', { timeout: 30_000 }, async () => {
    const held = heldLookup();
    await withResumeDaemon(async ({ store, worktree, call, daemon }) => {
      const attachP = call({ verb: 'attach', mode: 'watch-only', worktree }).catch(err => err);
      await held.entering;
      let stopped = false;
      const stopP = daemon().stop().then(() => { stopped = true; });
      await new Promise(r => setTimeout(r, 25));
      assert.equal(stopped, false, 'shutdown must wait for the in-flight lookup');
      held.release();
      await stopP;
      await attachP;
      assert.deepEqual(await readdir(join(store, 'sessions')).catch(() => []), []);
    }, { workspaceLookup: held.workspaceLookup });
  });

  it('refuses a begin_task that straddles a detach and resume of the same session', { timeout: 30_000 }, async () => {
    let hold = false;
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    let entered!: () => void; const entering = new Promise<void>(r => { entered = r; });
    await withResumeDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      hold = true;
      const stale = call({ verb: 'begin_task', title: 'Old', request_id: 'r-old', worktree, ...IDENTITY });
      await entering;
      await call({ verb: 'detach', target: worktree });
      await attachWatchOnly(call, worktree);
      assert.equal(rec(await attachConnected(call, worktree, store)).session_id, id);
      release();
      const res = await stale;
      assert.equal(res.ok === false && res.code, 'SESSION_NOT_SELECTED');
      assert.equal((await readLog(store, id)).filter(e => e.type === 'slipstream.task.started.v1').length, 0);
    }, { identityRealpath: async (p) => {
      if (hold) { hold = false; entered(); await gate; }
      return realpath(p);
    } });
  });
});

/** A platform holding one fake subscription per watched root, so a test can
 * drive or break one capture's watcher while the others keep running. */

/** A daemon plus a supply of sibling workspace roots under one temp dir. */
async function withCaptures(
  fn: (ctx: { store: string; call: Call; daemon: Daemon; roots: (n: number) => Promise<string[]>;
    fake: ReturnType<typeof createRootsPlatform> }) => Promise<void>,
  deps: Parameters<typeof startDaemon>[0]['captureDependencies'] = {},
  expectedStopError?: RegExp,
  extra: Pick<Parameters<typeof startDaemon>[0], 'config' | 'transcriptScheduler'> = {},
): Promise<void> {
  const store = await mkdtemp(join(tmpdir(), 'slip-daemon-table-'));
  const base = await realpath(await mkdtemp(join(tmpdir(), 'slip-daemon-table-roots-')));
  const fake = createRootsPlatform();
  const daemon = await startDaemon({ ...extra, storeDir: store, captureDependencies: {
    platform: fake.platform, enumerate: async () => {}, readQuestionContext: async () => 'selected', ...deps,
  } });
  let made = 0;
  const roots = async (n: number): Promise<string[]> => {
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      const root = join(base, `ws-${made++}`);
      await mkdir(root);
      out.push(root);
    }
    return out;
  };
  try {
    await fn({ store, call: controlCall(daemon.socketPath), daemon, roots, fake });
  } finally {
    if (expectedStopError) await assert.rejects(daemon.stop(), expectedStopError);
    else await daemon.stop();
    await rm(store, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
  }
}

const BINDING_LIMIT_TEXT = 'BINDING_LIMIT_REACHED: 10/10 chats linked. This workspace is still recording without '
  + 'a linked chat. Unlink another chat to connect this one.';

function refusal(res: ResponseEnvelope): string {
  return res.ok === false ? `${res.code}: ${res.message}` : `ok ${JSON.stringify(res)}`;
}

describe('daemon capture table', () => {
  it('records different workspaces side by side and stops each one on its own detach', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const ws = await roots(3);
      const ids = await Promise.all(ws.map((root) => attachWatchOnly(call, root)));
      assert.equal(new Set(ids).size, 3);
      const table = rec(await call({ verb: 'status' })) as unknown as { captures: Array<{ session_id: string; state: string }> };
      assert.deepEqual(table.captures.map((row) => row.state), ['recording', 'recording', 'recording']);
      const stops = await Promise.all(ws.map((root) => call({ verb: 'detach', target: root })));
      assert.deepEqual(stops.map((s) => s.ok && rec(s).state), ['stopped', 'stopped', 'stopped']);
      for (const id of ids) {
        const last = (await readLog(store, id)).at(-1)!;
        assert.deepEqual([last.type, last.data.reason], ['slipstream.capture.stopped.v1', 'detached']);
      }
      assert.equal(rec(await call({ verb: 'detach', target: ws[0]! })).already_stopped, true);
    });
  });

  it('joins concurrent attaches of the same workspace into one capture', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const [root] = await roots(1);
      const [x, y] = await Promise.all([1, 2].map(() => call({ verb: 'attach', mode: 'watch-only', worktree: root! })));
      assert.equal(rec(x!).session_id, rec(y!).session_id);
      assert.deepEqual([rec(x!).created, rec(y!).created].map(String).sort(), ['false', 'true']);
      await waitForRow(call, rec(x!).session_id!, (row) => row.state === 'recording');
      const again = await call({ verb: 'attach', mode: 'watch-only', worktree: root! });
      assert.deepEqual([rec(again).session_id, rec(again).state, String(rec(again).created)], [rec(x!).session_id, 'recording', 'false']);
      assert.equal((await readdir(join(store, 'sessions'))).length, 1);
    });
  });

  it('keeps refusing a workspace inside one whose capture is still stopping', async () => {
    let release!: () => void;
    let held!: () => void;
    const isHeld = new Promise<void>((r) => { held = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const holdStops: typeof createLog = async (o) => {
      const log = await createLog(o);
      return { ...log, append: async (input) => {
        if (input.type === 'slipstream.capture.stopped.v1') { held(); await gate; }
        return log.append(input);
      } };
    };
    await withCaptures(async ({ call, roots }) => {
      const [a] = await roots(1);
      await mkdir(join(a!, 'sub'));
      await attachWatchOnly(call, a!);
      const detaching = call({ verb: 'detach', target: a! });
      try {
        await isHeld;
        const inside = await call({ verb: 'attach', mode: 'watch-only', worktree: join(a!, 'sub') });
        assert.equal(inside.ok === false && inside.code, 'ROOT_OVERLAP');
      } finally {
        release();
      }
      assert.equal(rec(await detaching).state, 'stopped');
      await attachWatchOnly(call, join(a!, 'sub'));
    }, { createLog: holdStops });
  });

  it('refuses a workspace that contains or sits inside a recorded one, and allows siblings', async () => {
    await withCaptures(async ({ call, roots }) => {
      const [a, b] = await roots(2);
      await mkdir(join(a!, 'sub'));
      await mkdir(join(b!, 'sub'));
      await attachWatchOnly(call, a!);
      const inside = await call({ verb: 'attach', mode: 'watch-only', worktree: join(a!, 'sub') });
      assert.equal(inside.ok === false && inside.code, 'ROOT_OVERLAP');
      await attachWatchOnly(call, join(b!, 'sub'));
      const around = await call({ verb: 'attach', mode: 'watch-only', worktree: b! });
      assert.equal(around.ok === false && around.code, 'ROOT_OVERLAP');
      // Overlap is by path component: `ws-0-sibling` is not inside `ws-0`.
      await mkdir(`${a!}-sibling`);
      await attachWatchOnly(call, `${a!}-sibling`);
      assert.equal((rec(await call({ verb: 'status' })) as unknown as { captures: unknown[] }).captures.length, 3);
    });
  });

  it('keeps the other captures recording when one loses its session lock', { timeout: 30_000 }, async () => {
    await withCaptures(async ({ store, call, roots, fake }) => {
      const [a, b] = await roots(2);
      const idA = await attachWatchOnly(call, a!);
      const idB = await attachWatchOnly(call, b!);
      const lockPath = join(store, 'sessions', idA, 'owner.lock');
      await writeFile(`${lockPath}.thief`, JSON.stringify({ pid: process.pid, nonce: 'thief-nonce' }), 'utf8');
      await rename(`${lockPath}.thief`, lockPath);
      const lost = await waitForRow(call, idA, (row) => row.state === 'not_recording');
      assert.equal(lost.reason, 'storage-unavailable');
      assert.equal((await captureRow(call, idB)).state, 'recording');
      await writeFile(join(b!, 'after.ts'), 'still recorded');
      fake.observe(b!, 'after.ts');
      await waitForLog(store, idB, (log) => log.some((e) => e.type === 'slipstream.file.changed.v1' && e.data.path === 'after.ts'));
    });
  });

  it('records a watcher error as a gap in that capture only', async () => {
    await withCaptures(async ({ store, call, roots, fake }) => {
      const [a, b] = await roots(2);
      const idA = await attachWatchOnly(call, a!);
      const idB = await attachWatchOnly(call, b!);
      fake.failWith(a!, new Error('watcher hiccup'));
      await waitForLog(store, idA, (log) => log.some((e) => e.type === 'slipstream.capture.gap.v1' && e.data.reason === 'watcher-error'));
      assert.equal((await readLog(store, idB)).some((e) => e.type === 'slipstream.capture.gap.v1'), false);
      assert.deepEqual([(await captureRow(call, idA)).state, (await captureRow(call, idB)).state], ['recording', 'recording']);
    });
  });

  it('acts only on the capture a verb names', async () => {
    await withCaptures(async ({ call, roots }) => {
      const [a, b] = await roots(2);
      const idA = await attachWatchOnly(call, a!);
      const idB = await attachWatchOnly(call, b!);
      assert.equal((await captureRow(call, a!)).session_id, idA);
      assert.equal(rec(await call({ verb: 'detach', target: idB })).session_id, idB);
      assert.deepEqual([(await captureRow(call, idA)).state, (await captureRow(call, idB)).state], ['recording', 'stopped']);
      for (const target of [undefined, join(a!, 'nope'), ABSENT_ID]) {
        const res = await call({ verb: 'detach', ...(target ? { target } : {}) });
        assert.equal(res.ok === false && res.code, 'TARGET_NOT_FOUND', String(target));
      }
      assert.deepEqual(rec(await call({ verb: 'unlink', session_id: idA })), { v: 1, ok: true, session_id: idA, already_unlinked: true });
      assert.equal((await captureRow(call, idA)).state, 'recording');
    });
  });

  it('refuses tasks and questions on a watch-only capture', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const [a] = await roots(1);
      const id = await attachWatchOnly(call, a!);
      const task = await call({ verb: 'begin_task', title: 'T', request_id: 'r', ...chatOf('c1', a!) });
      assert.equal(task.ok === false && task.code, 'AGENT_NOT_CONNECTED');
      assert.match(task.ok === false ? task.message : '', /watch-only/);
      const ask = await call({ verb: 'ask', session_id: id, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT });
      assert.equal(ask.ok === false && ask.code, 'AGENT_NOT_CONNECTED');
      const types = (await readLog(store, id)).map((e) => e.type);
      assert.equal(types.some((t) => t.startsWith('slipstream.task.') || t.startsWith('slipstream.question.')), false);
    });
  });

  it('links a chat to a recording capture in place: same session, no new baseline, no resume', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const [a] = await roots(1);
      await writeFile(join(a!, 'f.ts'), 'x');
      const id = await attachWatchOnly(call, a!);
      const before = (await readLog(store, id)).length;
      const linked = await linkChat(call, store, a!, 'c1');
      assert.equal(rec(linked).session_id, id);
      assert.equal(String(rec(linked).created), 'false');
      assert.deepEqual((await readLog(store, id)).slice(before).map((e) => e.type),
        ['slipstream.agent.binding.v1', 'slipstream.agent.connection.v1']);
      await connectAgent(call, claimOf(store, 'c1', a!));
      const task = await call({ verb: 'begin_task', title: 'T', request_id: 'r', ...chatOf('c1', a!) });
      assert.equal(rec(task).session_id, id);
    });
  });

  it('refuses an eleventh chat with BINDING_LIMIT_REACHED and keeps its workspace recording', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const ws = await roots(11);
      for (const root of ws) await attachWatchOnly(call, root);
      for (let i = 0; i < 10; i++) assert.equal((await linkChat(call, store, ws[i]!, `c${i}`)).ok, true);
      const over = await linkChat(call, store, ws[10]!, 'c10');
      assert.equal(refusal(over), BINDING_LIMIT_TEXT);
      const row = await captureRow(call, ws[10]!);
      assert.deepEqual([row.state, row.binding], ['recording', null]);
      assert.deepEqual(rec(await call({ verb: 'status' })).binding_slots, { used: 10, limit: 10 } as unknown as string);
      assert.equal((await call({ verb: 'unlink', session_id: (await captureRow(call, ws[0]!)).session_id })).ok, true);
      assert.equal((await linkChat(call, store, ws[10]!, 'c10')).ok, true);
    });
  });

  it('gives the tenth chat slot to exactly one of two racing chats', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const ws = await roots(11);
      for (const root of ws) await attachWatchOnly(call, root);
      for (let i = 0; i < 9; i++) assert.equal((await linkChat(call, store, ws[i]!, `c${i}`)).ok, true);
      const raced = await Promise.all([linkChat(call, store, ws[9]!, 'c9'), linkChat(call, store, ws[10]!, 'c10')]);
      assert.deepEqual(raced.map((r) => r.ok).sort(), [false, true]);
      assert.equal(refusal(raced.find((r) => !r.ok)!), BINDING_LIMIT_TEXT);
      assert.deepEqual(rec(await call({ verb: 'status' })).binding_slots, { used: 10, limit: 10 } as unknown as string);
    });
  });

  it('fences an unlinked chat: its old setup check and generation are refused after a relink', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const [a] = await roots(1);
      const id = await attachWatchOnly(call, a!);
      const g1 = rec(await linkChat(call, store, a!, 'c1')).binding_generation!;
      const old = (rec(await call(claimOf(store, 'c1', a!))) as unknown as { setup_check: { check_id: string } }).setup_check;
      assert.deepEqual(rec(await call({ verb: 'unlink', session_id: id })), { v: 1, ok: true, session_id: id, binding_generation: g1 });
      assert.equal(rec(await call({ verb: 'unlink', session_id: id })).already_unlinked, true);
      const orphan = await call({ verb: 'answer_question', ...chatOf('c1', a!), question_id: old.check_id, text: 'connected' });
      assert.equal(orphan.ok, false);
      const g2 = rec(await linkChat(call, store, a!, 'c1')).binding_generation!;
      assert.ok(BigInt(g2) > BigInt(g1));
      const replay = await call({ verb: 'answer_question', ...chatOf('c1', a!), question_id: old.check_id, text: 'connected' });
      assert.equal(replay.ok, false, 'a check from the old generation cannot connect the new link');
      assert.equal((await bindingOf(call, id))?.state, 'setup_pending');
      await connectAgent(call, claimOf(store, 'c1', a!));
      const stale = await call({ verb: 'begin_task', title: 'T', request_id: 'r', ...chatOf('c1', a!), binding_generation: g1 });
      assert.equal(stale.ok === false && stale.code, 'STALE_BINDING');
      const unlinked = (await readLog(store, id)).filter((e) => e.type === 'slipstream.agent.unlinked.v1');
      assert.deepEqual(unlinked.map((e) => [e.data.binding_generation, e.data.reason]), [[g1, 'unlinked']]);
    });
  });

  it('oldChatCannotAnswerWhileUnlinked: a waiting question moves to the next linked chat', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const [a] = await roots(1);
      const id = await attachWatchOnly(call, a!);
      await linkChat(call, store, a!, 'c1');
      await connectAgent(call, claimOf(store, 'c1', a!));
      const asked = rec(await call({ verb: 'ask', session_id: id, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT }));
      const offered = (c: ResponseEnvelope) => (rec(c).question as unknown as { question_id: string } | null)?.question_id;
      assert.equal(offered(await call(claimOf(store, 'c1', a!))), asked.question_id);
      assert.equal(rec(await call({ verb: 'unlink', session_id: id })).ok, true);
      const early = await call({ verb: 'answer_question', ...chatOf('c1', a!), question_id: asked.question_id, text: 'old' });
      assert.equal(early.ok === false && early.code, 'SESSION_NOT_SELECTED');
      await linkChat(call, store, a!, 'c2');
      await connectAgent(call, claimOf(store, 'c2', a!));
      assert.equal(offered(await call(claimOf(store, 'c2', a!))), asked.question_id);
      const answer = await call({ verb: 'answer_question', ...chatOf('c2', a!), question_id: asked.question_id, text: 'new' });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      const log = await readLog(store, id);
      const attempts = log.filter((e) => e.type === 'slipstream.question.dispatch_attempted.v1'
        && e.data.question_id === asked.question_id);
      assert.deepEqual(attempts.map((e) => (e.data.target as { harness_session_id: string }).harness_session_id), ['c1', 'c2']);
      const answered = log.filter((e) => e.type === 'slipstream.question.answered.v1' && e.data.question_id === asked.question_id);
      assert.deepEqual(answered.map((e) => [e.data.attempt_seq, e.data.text]), [[attempts[1]!.seq, 'new']]);
    });
  });

  it('does not acknowledge a task to a chat unlinked while it was being recorded', async () => {
    let release!: () => void;
    let held!: () => void;
    const isHeld = new Promise<void>((r) => { held = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const holdTasks: typeof createLog = async (o) => {
      const log = await createLog(o);
      return { ...log, append: async (input) => {
        if (input.type === 'slipstream.task.started.v1') { held(); await gate; }
        return log.append(input);
      } };
    };
    await withCaptures(async ({ store, call, roots, fake }) => {
      const [a] = await roots(1);
      const id = await attachWatchOnly(call, a!);
      await linkChat(call, store, a!, 'c1');
      await connectAgent(call, claimOf(store, 'c1', a!));
      const task = call({ verb: 'begin_task', title: 'T', request_id: 'r', ...chatOf('c1', a!) });
      let unlinking: Promise<ResponseEnvelope>;
      try {
        await isHeld;
        unlinking = call({ verb: 'unlink', session_id: id });
        await waitForRow(call, id, (r) => (r.binding as { state?: string } | null)?.state === 'unlinked', 'the unlink');
      } finally {
        release();
      }
      const res = await task;
      assert.equal(res.ok === false && res.code, 'STALE_BINDING');
      assert.equal((await unlinking).ok, true);
      await writeFile(join(a!, 'after.ts'), 'after unlink');
      fake.observe(a!, 'after.ts');
      const log = await waitForLog(store, id, (events) => events.some(e => e.data.path === 'after.ts'));
      assert.equal(log.find(e => e.data.path === 'after.ts')!.data.task_hint_id, undefined);
      assert.ok(log.findIndex(e => e.type === 'slipstream.task.started.v1')
        < log.findIndex(e => e.type === 'slipstream.agent.unlinked.v1'));
    }, { createLog: holdTasks });
  });

  it('records an unlink overlapping detach while an admitted task drains', async () => {
    let release!: () => void;
    let held!: () => void;
    const isHeld = new Promise<void>(r => { held = r; });
    const gate = new Promise<void>(r => { release = r; });
    const holdTasks: typeof createLog = async o => {
      const log = await createLog(o);
      return { ...log, append: async input => {
        if (input.type === 'slipstream.task.started.v1') { held(); await gate; }
        return log.append(input);
      } };
    };
    await withCaptures(async ({ store, call, roots }) => {
      const [a] = await roots(1);
      const id = await attachWatchOnly(call, a!);
      await linkChat(call, store, a!, 'c1');
      await connectAgent(call, claimOf(store, 'c1', a!));
      const task = call({ verb: 'begin_task', title: 'T', request_id: 'r', ...chatOf('c1', a!) });
      await isHeld;
      const detaching = call({ verb: 'detach', target: id });
      let unlinking!: Promise<ResponseEnvelope>;
      try {
        await waitForRow(call, id, r => r.reason === 'stop-unconfirmed');
        unlinking = call({ verb: 'unlink', session_id: id });
        await waitForRow(call, id, r => (r.binding as { state?: string })?.state === 'unlinked');
      } finally { release(); }
      await task;
      assert.equal((await unlinking).ok, true);
      assert.equal(rec(await detaching).state, 'stopped');
      const log = await readLog(store, id);
      assert.equal(log.filter(e => e.type === 'slipstream.agent.unlinked.v1').length, 1);
      assert.equal(log.at(-1)!.type, 'slipstream.capture.stopped.v1');
    }, { createLog: holdTasks });
  });

  it('records the stop of a capture whose baseline failed when it is detached', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const [a] = await roots(1);
      const admitted = await call({ verb: 'attach', mode: 'watch-only', worktree: a! });
      const id = rec(admitted).session_id!;
      await waitForRow(call, id, r => r.reason === 'baseline-failed');
      const detached = rec(await call({ verb: 'detach', target: id }));
      assert.deepEqual([detached.state, detached.reason], ['stopped', 'detached']);
      assert.deepEqual((await readLog(store, id)).slice(-3).map(e => e.type), [
        'slipstream.session.resumed.v1', 'slipstream.capture.gap.v1', 'slipstream.capture.stopped.v1',
      ]);
    }, { enumerate: async () => { throw new Error('baseline failed'); } });
  });

  it('routes tasks, questions and answers by chat identity across captures', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const [a, b] = await roots(2);
      const idA = await attachWatchOnly(call, a!);
      const idB = await attachWatchOnly(call, b!);
      await linkChat(call, store, a!, 'c1');
      await linkChat(call, store, b!, 'c2');
      await connectAgent(call, claimOf(store, 'c1', a!));
      await connectAgent(call, claimOf(store, 'c2', b!));
      assert.equal(rec(await call({ verb: 'begin_task', title: 'T', request_id: 'r', ...chatOf('c1', a!) })).session_id, idA);
      const wrongRoot = await call({ verb: 'begin_task', title: 'T', request_id: 'r2', ...chatOf('c1', b!) });
      assert.equal(wrongRoot.ok === false && wrongRoot.code, 'SESSION_NOT_SELECTED');
      assert.equal((await readLog(store, idB)).some((e) => e.type === 'slipstream.task.started.v1'), false);

      const asked = await call({ verb: 'ask', session_id: idA, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT });
      const questionId = rec(asked).question_id!;
      assert.equal(rec(await call(claimOf(store, 'c2', b!))).question, null, 'the other chat never receives it');
      const subagent = await call({ ...claimOf(store, 'c1', a!), agent_id: 'child', agent_type: 'general-purpose' });
      assert.equal(subagent.ok, false, 'a subagent callback never receives it');
      const claimed = rec(await call(claimOf(store, 'c1', a!))).question as unknown as { question_id: string };
      assert.equal(claimed.question_id, questionId);
      const crossChat = await call({ verb: 'answer_question', ...chatOf('c2', b!), question_id: questionId, text: 'mine' });
      assert.equal(crossChat.ok, false, 'another chat cannot answer it');
      const answered = await call({ verb: 'answer_question', ...chatOf('c1', a!), question_id: questionId, text: 'because' });
      assert.equal(rec(answered).session_id, idA);
    });
  });

  it('reports a capture whose store stops accepting events as not recording', async () => {
    const disk = fillableStore();
    await withCaptures(async ({ call, roots, fake }) => {
      const [a, b] = await roots(2);
      const idA = await attachWatchOnly(call, a!);
      const idB = await attachWatchOnly(call, b!);
      await writeFile(join(a!, 'x.ts'), 'x');
      disk.full = true;
      fake.observe(a!, 'x.ts');
      const row = await waitForRow(call, idA, (r) => r.state !== 'recording', 'the full store to be reported');
      assert.deepEqual([row.state, row.reason], ['not_recording', 'storage-unavailable']);
      disk.full = false;
      await waitForRow(call, idA, (r) => r.state === 'recording', 'recovery');
      assert.equal((await captureRow(call, idB)).state, 'recording');
    }, { createLog: disk.createLog });
  });

  it('never reports a detach as stopped when the stop could not be recorded', async () => {
    const disk = fillableStore();
    await withCaptures(async ({ store, call, roots, fake }) => {
      const [a] = await roots(1);
      const id = await attachWatchOnly(call, a!);
      await writeFile(join(a!, 'x.ts'), 'x');
      disk.full = true;
      fake.observe(a!, 'x.ts');
      await waitForRow(call, id, (r) => r.reason === 'storage-unavailable', 'the full store to be reported');
      const res = await call({ verb: 'detach', target: id });
      assert.equal(res.ok, false);
      assert.equal(res.ok === false ? res.code : '', 'STORAGE_UNAVAILABLE');
      const row = await captureRow(call, id);
      assert.deepEqual([row.state, row.reason], ['not_recording', 'stop-unconfirmed']);
      assert.ok(!(await readLog(store, id)).some((e) => e.type === 'slipstream.capture.stopped.v1'));
      disk.full = false;
      const retried = rec(await call({ verb: 'detach', target: id }));
      assert.deepEqual([retried.state, retried.reason], ['stopped', 'detached'], 'a later detach records the stop once storage is back');
      assert.equal((await readLog(store, id)).at(-1)!.type, 'slipstream.capture.stopped.v1');
    }, { createLog: disk.createLog });
  });

  it('acknowledges a retry after a durable stop when later log cleanup failed', async () => {
    let failClose = true;
    const closeAfterStopping: typeof createLog = async (options) => {
      const log = await createLog(options);
      return {
        ...log,
        close: async () => {
          await log.close();
          if (failClose) {
            failClose = false;
            throw new Error('log close failed');
          }
        },
      };
    };
    await withCaptures(async ({ store, call, roots }) => {
      const [a] = await roots(1);
      const id = await attachWatchOnly(call, a!);
      const failed = await call({ verb: 'detach', target: id });
      assert.equal(failed.ok, false);
      assert.equal((await readLog(store, id)).at(-1)!.type, 'slipstream.capture.stopped.v1');

      const retried = await call({ verb: 'detach', target: id });
      assert.deepEqual([retried.ok, rec(retried).state], [true, 'stopped']);
    }, { createLog: closeAfterStopping });
  });

  it('lets independent readers follow each capture and lists every capture', async () => {
    await withCaptures(async ({ store, daemon, call, roots, fake }) => {
      const [a, b] = await roots(2);
      const idA = await attachWatchOnly(call, a!);
      const idB = await attachWatchOnly(call, b!);
      await writeFile(join(a!, 'only-a.ts'), 'a');
      fake.observe(a!, 'only-a.ts');
      await waitForLog(store, idA, (log) => log.some((e) => e.data.path === 'only-a.ts'));
      const auth = { headers: { authorization: `Bearer ${daemon.readerToken}` } };
      const events = async (id: string) => (await (await fetch(`${daemon.readerUrl}/v1/sessions/${id}/events?after=0`, auth)).text())
        .split('\n').filter(Boolean).map((l) => JSON.parse(l) as LogRecord);
      // The reader publishes up to the durable boundary, which can trail the file.
      let seen = false;
      for (let i = 0; i < 100 && !seen; i++) {
        seen = (await events(idA)).some((e) => e.data.path === 'only-a.ts');
        if (!seen) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(seen, 'the reader serves capture A\'s change');
      assert.equal((await events(idB)).some((e) => e.data.path === 'only-a.ts'), false);
      const listed = await (await fetch(`${daemon.readerUrl}/v1/captures`, auth)).json() as { captures: Array<{ session_id: string; state: string }> };
      assert.deepEqual(listed.captures.map((r) => [r.session_id, r.state]).sort(), [[idA, 'recording'], [idB, 'recording']].sort());
    });
  });
});

it('shutdown reports a saved detach stop failure after releasing the store lock', async () => {
  const store = await mkdtemp(join(tmpdir(), 'slip-stop-fail-'));
  const worktree = await mkdtemp(join(tmpdir(), 'slip-stop-wt-'));
  const daemon = await startDaemon({ storeDir: store, captureDependencies: {
    platform: { watch: async () => ({ close: async () => { throw new Error('watcher close failed'); } }) },
    enumerate: async () => {},
  } });
  try {
    const call = controlCall(daemon.socketPath);
    const id = await attachWatchOnly(call, worktree);
    const detached = await call({ verb: 'detach', target: id });
    assert.equal(detached.ok, false);
    await assert.rejects(daemon.stop(), /watcher close failed/);
    await assert.rejects(stat(join(store, 'owner.lock')), { code: 'ENOENT' });
  } finally {
    await daemon.stop().catch(() => {});
    await rm(store, { recursive: true, force: true });
    await rm(worktree, { recursive: true, force: true });
  }
});

const COVERAGE = 'slipstream.enrichment.coverage.v1';

/** Config reading only the given harnesses from transcript homes under `home`. */
function configured(home: string, harnesses: Array<'claude-code' | 'codex'>): ResolvedConfig {
  const config = defaultConfig(home);
  for (const h of harnesses) config.policy.sources[h] = 'configured';
  return config;
}

/** A Claude chat transcript in `root`'s project dir that wrote one file, behind a
 * cwd-less preamble so discovery reads past the first line. */
async function claudeTranscript(home: string, root: string, chat: string): Promise<void> {
  const dir = join(home, '.claude', 'projects', claudeSlug(root));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${chat}.jsonl`), [
    { type: 'queue-operation', sessionId: chat },
    { type: 'user', sessionId: chat, cwd: root, timestamp: '2026-10-17T12:00:00.000Z' },
    { type: 'assistant', sessionId: chat, cwd: root, timestamp: '2026-10-17T12:00:01.000Z',
      message: { content: [{ type: 'tool_use', id: `tu-${chat}`, name: 'Write', input: { file_path: join(root, 'a.ts') } }] } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
}

/** A Codex rollout whose session ran in `cwd`. */
async function codexRollout(home: string, cwd: string, id: string): Promise<void> {
  const dir = join(home, '.codex', 'sessions', '2026', '10', '17');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `rollout-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id, cwd } }) + '\n');
}

/** The real discovery IO, counting each enumeration and header read by path. */
function countingDiscoveryIO() {
  const counts = { listDir: new Map<string, number>(), listTree: 0, firstLine: new Map<string, number>(), headLines: new Map<string, number>() };
  const bump = (m: Map<string, number>, k: string): void => { m.set(k, (m.get(k) ?? 0) + 1); };
  const io: DiscoveryIO = {
    ...nodeDiscoveryIO,
    listDir: (dir) => { bump(counts.listDir, dir); return nodeDiscoveryIO.listDir(dir); },
    listTreeJsonl: (dir, limit) => { counts.listTree += 1; return nodeDiscoveryIO.listTreeJsonl(dir, limit); },
    readFirstLine: (path) => { bump(counts.firstLine, path); return nodeDiscoveryIO.readFirstLine(path); },
    readHeadLines: (path) => { bump(counts.headLines, path); return nodeDiscoveryIO.readHeadLines(path); },
  };
  const reset = (): void => {
    counts.listDir.clear(); counts.firstLine.clear(); counts.headLines.clear(); counts.listTree = 0;
  };
  return { io, counts, reset };
}

describe('daemon transcript enrichment follows configuration, not chat linking', () => {
  it('reads transcripts for a configured harness while no chat is linked', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'slip-daemon-home-')));
    try {
      await withCaptures(async ({ store, call, roots }) => {
        const [a] = await roots(1);
        const id = await attachWatchOnly(call, a!);
        const log = await waitForLog(store, id, (records) => records.some((r) => r.type === COVERAGE));
        assert.deepEqual(log.filter((r) => r.type === COVERAGE).map((r) => r.data.harness), ['claude-code']);
      }, {}, undefined, { config: configured(home, ['claude-code']) });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('keeps reading after a chat links and unlinks', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'slip-daemon-home-')));
    const config = configured(home, ['claude-code']);
    const scheduler = createTranscriptScheduler({ harnesses: ['claude-code'], homes: config.transcript.homes,
      codexScanLimit: config.transcript.codexScanLimit, pollIntervalMs: 60_000 });
    try {
      await withCaptures(async ({ store, call, roots }) => {
        const [a] = await roots(1);
        const id = await attachWatchOnly(call, a!);
        await linkChat(call, store, a!, 'c1');
        assert.equal((await call({ verb: 'unlink', session_id: id })).ok, true);
        await scheduler.tick();
        const before = (await readLog(store, id)).filter((r) => r.type === COVERAGE).length;
        await claudeTranscript(home, a!, 'c1');
        await scheduler.tick();
        const after = (await readLog(store, id)).filter((r) => r.type === COVERAGE);
        assert.equal(after.length, before + 1, 'the new transcript changed coverage after unlink');
      }, {}, undefined, { config, transcriptScheduler: scheduler });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('reads no transcripts for a linked chat when no harness is configured, and Ask Agent still works', async () => {
    await withCaptures(async ({ store, call, roots }) => {
      const [a] = await roots(1);
      const id = rec(await linkChat(call, store, a!, 'c1')).session_id!;
      await connectAgent(call, claimOf(store, 'c1', a!));
      const ask = await call({ verb: 'ask', session_id: id, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT });
      assert.equal(ask.ok, true, JSON.stringify(ask));
      assert.equal((await readLog(store, id)).filter((r) => r.type === COVERAGE).length, 0);
    });
  });

  it('enumerates each transcript directory once per cycle across several linked chats', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'slip-daemon-home-')));
    const config = configured(home, ['claude-code', 'codex']);
    const counted = countingDiscoveryIO();
    const scheduler = createTranscriptScheduler({ harnesses: ['claude-code', 'codex'], homes: config.transcript.homes,
      codexScanLimit: config.transcript.codexScanLimit, pollIntervalMs: 60_000, discoveryIO: counted.io });
    try {
      await withCaptures(async ({ store, call, roots }) => {
        const ws = await roots(3);
        for (const [i, root] of ws.entries()) {
          await claudeTranscript(home, root, `c${i}`);
          await codexRollout(home, root, `x${i}`);
          assert.equal((await linkChat(call, store, root, `c${i}`)).ok, true);
        }
        await scheduler.tick();
        counted.reset();
        await codexRollout(home, ws[0]!, 'x-new');
        await scheduler.tick();
        assert.equal(counted.counts.listTree, 1, 'one Codex sessions scan for three captures');
        assert.deepEqual([...counted.counts.listDir.keys()].sort(),
          ws.map((root) => join(home, '.claude', 'projects', claudeSlug(root))).sort());
        assert.deepEqual([...counted.counts.listDir.values()], [1, 1, 1]);
        assert.deepEqual([...counted.counts.firstLine.entries()],
          [[join(home, '.codex', 'sessions', '2026', '10', '17', 'rollout-x-new.jsonl'), 1]],
          'only the new rollout is read; unchanged transcripts are not reopened');
        assert.equal(counted.counts.headLines.size, 0, 'no unchanged Claude header is reread');
      }, {}, undefined, { config, transcriptScheduler: scheduler });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('daemon record_question_exchange', () => {
  const EXCHANGE_REQUEST = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const CONVERSATION = { harness: 'claude-code', parent_session_id: 'parent-1', fork_session_id: 'fork-1' };
  const EXCHANGE_TYPE = 'slipstream.question.exchange_recorded.v1';

  /** A watch-only daemon whose single capture holds one real observed change. */
  async function withSeededCapture(
    fn: (ctx: { daemon: Daemon; store: string; call: Call; id: string; exchange: (extra?: Record<string, unknown>) => CallRequest }) => Promise<void>,
    deps: Parameters<typeof startDaemon>[0]['captureDependencies'] = {},
  ): Promise<void> {
    await withCaptures(async ({ store, call, daemon, roots, fake }) => {
      const [root] = await roots(1);
      const id = await attachWatchOnly(call, root!);
      await writeFile(join(root!, 'a.ts'), 'one\ntwo\n');
      fake.observe(root!, 'a.ts');
      const changed = (await waitForLog(store, id, (log) => log.some((e) => e.type === 'slipstream.file.changed.v1')))
        .find((e) => e.type === 'slipstream.file.changed.v1')!;
      for (let i = 0; i < 300; i++) {
        const row = (await sessionsJson(daemon)).find((s) => s.id === id);
        if (row && BigInt(row.durable_seq) >= BigInt(changed.seq)) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const reached = (await sessionsJson(daemon)).find((s) => s.id === id);
      assert.ok(reached && BigInt(reached.durable_seq) >= BigInt(changed.seq),
        `durable_seq never reached the change at ${changed.seq}: ${reached?.durable_seq}`);
      const context = { change_seq: changed.seq, path: 'a.ts',
        snapshot_sha256: (changed.data.after as { sha256: string }).sha256, line_start: 1, line_end: 1 };
      const exchange = (extra: Record<string, unknown> = {}): CallRequest => ({ verb: 'record_question_exchange',
        session_id: id, request_id: EXCHANGE_REQUEST, text: 'Why?', context, answer_text: 'Because.',
        conversation: CONVERSATION, ...extra });
      await fn({ daemon, store, call, id, exchange });
    }, { readQuestionContext, ...deps });
  }

  it('succeeds on a watch-only capture and appends exactly one event', async () => {
    await withSeededCapture(async ({ store, call, id, exchange }) => {
      const before = (await readLog(store, id)).map((e) => e.seq);
      const res = await call(exchange());
      assert.equal(res.ok, true, JSON.stringify(res));
      const after = await readLog(store, id);
      const added = after.filter((e) => !before.includes(e.seq) && e.type !== 'slipstream.change.attribution.v1');
      assert.deepEqual(added.map((e) => e.type), [EXCHANGE_TYPE]);
      const forbidden = ['slipstream.question.dispatch_attempted.v1', 'slipstream.agent.binding.v1',
        'slipstream.agent.connection.v1', 'slipstream.file.changed.v1'];
      assert.deepEqual(after.filter((e) => !before.includes(e.seq) && forbidden.includes(e.type)), []);
      assert.deepEqual([rec(res).session_id, rec(res).request_id, rec(res).question_id, rec(res).seq, (res as unknown as { duplicate: boolean }).duplicate],
        [id, EXCHANGE_REQUEST, added[0]!.data.question_id, added[0]!.seq, false]);
      assert.equal((added[0]!.data.context as { selected_text: string }).selected_text, 'one');
    });
  });

  it('is CAPTURE_NOT_READY before the capture records and SESSION_NOT_SELECTED for an unknown session', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      await withCaptures(async ({ call, roots }) => {
        const [root] = await roots(1);
        const attached = await call({ verb: 'attach', mode: 'watch-only', worktree: root });
        assert.equal(attached.ok, true);
        const id = rec(attached).session_id!;
        assert.notEqual((await captureRow(call, id)).state, 'recording');
        const req = { verb: 'record_question_exchange', request_id: EXCHANGE_REQUEST, text: 'Why?', context: ASK_CONTEXT,
          answer_text: 'Because.', conversation: CONVERSATION };
        const early = await call({ ...req, session_id: id });
        assert.equal(early.ok === false && early.code, 'CAPTURE_NOT_READY');
        const unknown = await call({ ...req, session_id: ASK_ID });
        assert.equal(unknown.ok === false && unknown.code, 'SESSION_NOT_SELECTED');
        release();
      }, { enumerate: () => gate });
    } finally { release(); }
  });

  it('round-trips a 200 KiB answer byte-identical through the log and HTTP replay', async () => {
    await withSeededCapture(async ({ daemon, store, call, id, exchange }) => {
      const answer = 'é\r\n\t"quoted" \\ line\n'.repeat(Math.ceil((200 * 1024) / 20)).slice(0, 200 * 1024);
      assert.ok(Buffer.byteLength(answer) >= 200 * 1024);
      const res = await call(exchange({ answer_text: answer }));
      assert.equal(res.ok, true, JSON.stringify(res));
      const logged = (await readLog(store, id)).find((e) => e.type === EXCHANGE_TYPE)!;
      assert.equal(logged.data.answer_text, answer);
      let replayed: LogRecord | undefined;
      for (let i = 0; i < 300 && !replayed; i++) {
        const text = await (await fetch(`${daemon.readerUrl}/v1/sessions/${id}/events?after=0`,
          { headers: { authorization: `Bearer ${daemon.readerToken}` } })).text();
        replayed = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as LogRecord).find((e) => e.type === EXCHANGE_TYPE);
        if (!replayed) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(replayed?.data.answer_text, answer);
    });
  });

  it('serves the exchange schema over HTTP', async () => {
    await withCaptures(async ({ daemon }) => {
      const res = await fetch(`${daemon.readerUrl}/v1/schemas/slipstream.question.exchange_recorded.v1`,
        { headers: { authorization: `Bearer ${daemon.readerToken}` } });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { properties: { type: { const: string } } };
      assert.equal(body.properties.type.const, EXCHANGE_TYPE);
    });
  });

  it('refuses a request over the control message cap and appends nothing', async () => {
    const { MAX_MESSAGE_BYTES } = await import('./control-protocol.ts');
    await withSeededCapture(async ({ daemon, store, call, id, exchange }) => {
      const before = (await readLog(store, id)).length;
      const outcome = await sendControlRequest({ socketPath: daemon.socketPath, responseTimeoutMs: 5000,
        request: { v: 1, ...exchange({ answer_text: 'x'.repeat(MAX_MESSAGE_BYTES + 1) }) } })
        .then((res) => (res.ok ? 'accepted' : res.code), (err: Error) => err.constructor.name);
      assert.match(outcome, /^(PROTOCOL|OutcomeUnknownError)$/, `observed ${outcome}`);
      assert.equal((await readLog(store, id)).length, before, 'nothing is appended');
      assert.equal((await call({ verb: 'status' })).ok, true, 'the daemon still answers a new connection');
    });
  });

  it('answers a retry after a daemon restart with duplicate true and the original question_id', async () => {
    const fake = createRootsPlatform();
    await withResumeDaemon(async ({ store, worktree, call, restart }) => {
      const root = await realpath(worktree);
      const id = await attachWatchOnly(call, worktree);
      await writeFile(join(root, 'a.ts'), 'one\ntwo\n');
      fake.observe(root, 'a.ts');
      const changed = (await waitForLog(store, id, (log) => log.some((e) => e.type === 'slipstream.file.changed.v1')))
        .find((e) => e.type === 'slipstream.file.changed.v1')!;
      const req: CallRequest = { verb: 'record_question_exchange', session_id: id, request_id: EXCHANGE_REQUEST, text: 'Why?',
        context: { change_seq: changed.seq, path: 'a.ts', snapshot_sha256: (changed.data.after as { sha256: string }).sha256, line_start: 1, line_end: 1 },
        answer_text: 'Because.', conversation: CONVERSATION };
      const first = await call(req);
      assert.equal(first.ok, true, JSON.stringify(first));
      await restart();
      assert.equal(await attachWatchOnly(call, worktree), id);
      const retry = await call(req);
      assert.equal(retry.ok, true, JSON.stringify(retry));
      assert.equal((retry as unknown as { duplicate: boolean }).duplicate, true);
      assert.equal(rec(retry).question_id, rec(first).question_id);
      assert.equal((await readLog(store, id)).filter((e) => e.type === EXCHANGE_TYPE).length, 1);
    }, { captureDependencies: { platform: fake.platform, enumerate: async () => {}, readQuestionContext: async () => 'selected' } });
  });

  it('detach drains an exchange that is mid-append', async () => {
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reachedAppend = new Promise<void>((resolve) => { entered = resolve; });
    try {
      await withSeededCapture(async ({ daemon, store, call, id, exchange }) => {
        const pending = sendControlRequest({ socketPath: daemon.socketPath, request: { v: 1, ...exchange() } });
        void pending.catch(() => {});
        await reachedAppend;
        const order: string[] = [];
        const settled = pending.then((res) => { order.push('exchange'); return res; });
        const detach = call({ verb: 'detach', target: id }).then((res) => { order.push('detach'); return res; });
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(order, [], 'neither has settled while the append is held');
        release();
        const res = await settled;
        assert.equal((await detach).ok, true);
        assert.deepEqual(order, ['exchange', 'detach'], 'detach resolved after the exchange settled');
        const log = await readLog(store, id);
        const exchanges = log.filter((e) => e.type === EXCHANGE_TYPE);
        assert.equal(exchanges.length, res.ok ? 1 : 0, 'ok means the event is logged; an error means it is not');
        if (res.ok) {
          const stopped = log.find((e) => e.type === 'slipstream.capture.stopped.v1')!;
          assert.ok(BigInt(exchanges[0]!.seq) < BigInt(stopped.seq), 'the exchange is logged before the capture stopped');
        }
      }, { createLog: async (opts) => {
        const log = await createLog(opts);
        return { ...log, append: async (input) => {
          if (input.type === EXCHANGE_TYPE) { entered(); await gate; }
          return log.append(input);
        } };
      } });
    } finally { release(); }
  });

  describe('record_question_relay_update', () => {
    const RELAY_TYPE = 'slipstream.question.relay_updated.v1';
    const RELAY = { relay_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', chat_session_id: '5896f28c-f4a9-46c2-b481-7ca57e8714a8' };
    const UPDATE_REQUEST = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const REPORT_REQUEST = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const relayUpdate = (id: string, questionId: string, requestId: string, update: Record<string, unknown>): CallRequest =>
      ({ verb: 'record_question_relay_update', session_id: id, request_id: requestId, question_id: questionId, relay_id: RELAY.relay_id, update });

    it('watchOnlyCaptureAccepts: records each step with the documented reply and nothing else', async () => {
      await withSeededCapture(async ({ store, call, id, exchange }) => {
        const recorded = await call(exchange({ relay: RELAY }));
        assert.equal(recorded.ok, true, JSON.stringify(recorded));
        const questionId = rec(recorded).question_id!;
        const before = (await readLog(store, id)).map((e) => e.seq);
        const picked = await call(relayUpdate(id, questionId, UPDATE_REQUEST, { kind: 'picked_up' }));
        const done = await call(relayUpdate(id, questionId, REPORT_REQUEST, { kind: 'reported', outcome: 'done', text: 'Done.' }));
        const after = await readLog(store, id);
        const added = after.filter((e) => !before.includes(e.seq) && e.type !== 'slipstream.change.attribution.v1');
        assert.deepEqual(added.map((e) => e.type), [RELAY_TYPE, RELAY_TYPE]);
        assert.deepEqual(picked, { v: 1, ok: true, session_id: id, request_id: UPDATE_REQUEST, question_id: questionId,
          relay_id: RELAY.relay_id, seq: added[0]!.seq, duplicate: false });
        assert.deepEqual(done, { v: 1, ok: true, session_id: id, request_id: REPORT_REQUEST, question_id: questionId,
          relay_id: RELAY.relay_id, seq: added[1]!.seq, duplicate: false });
        assert.equal((added[1] as unknown as { subject: string }).subject, `question/${questionId}`);
        const schema = await loadSchema(RELAY_TYPE);
        for (const event of added) assert.deepEqual(validate(schema, event), []);
        const unknown = await call({ ...relayUpdate(id, questionId, randomUUID(), { kind: 'picked_up' }), relay_id: randomUUID() });
        assert.equal(unknown.ok === false && unknown.code, 'INVALID_RELAY_UPDATE');
      });
    });

    it('bodilessRequestIsProtocol: the capability probe is PROTOCOL whatever the capture state', async () => {
      await withSeededCapture(async ({ store, call, id }) => {
        const before = (await readLog(store, id)).length;
        for (const sessionId of [id, ASK_ID]) {
          const res = await call({ verb: 'record_question_relay_update', session_id: sessionId });
          assert.equal(res.ok === false && res.code, 'PROTOCOL', JSON.stringify(res));
        }
        assert.equal((await readLog(store, id)).length, before);
      });
    });

    it('is CAPTURE_NOT_READY before the capture records and SESSION_NOT_SELECTED for an unknown session', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      try {
        await withCaptures(async ({ call, roots }) => {
          const [root] = await roots(1);
          const attached = await call({ verb: 'attach', mode: 'watch-only', worktree: root });
          assert.equal(attached.ok, true);
          const id = rec(attached).session_id!;
          const early = await call(relayUpdate(id, ASK_REQUEST, UPDATE_REQUEST, { kind: 'picked_up' }));
          assert.equal(early.ok === false && early.code, 'CAPTURE_NOT_READY');
          const unknown = await call(relayUpdate(ASK_ID, ASK_REQUEST, UPDATE_REQUEST, { kind: 'picked_up' }));
          assert.equal(unknown.ok === false && unknown.code, 'SESSION_NOT_SELECTED');
          release();
        }, { enumerate: () => gate });
      } finally { release(); }
    });

    it('idempotencySurvivesRestart: a retried update after a daemon restart is a duplicate; a changed body conflicts', async () => {
      const fake = createRootsPlatform();
      await withResumeDaemon(async ({ store, worktree, call, restart }) => {
        const root = await realpath(worktree);
        const id = await attachWatchOnly(call, worktree);
        await writeFile(join(root, 'a.ts'), 'one\ntwo\n');
        fake.observe(root, 'a.ts');
        const changed = (await waitForLog(store, id, (log) => log.some((e) => e.type === 'slipstream.file.changed.v1')))
          .find((e) => e.type === 'slipstream.file.changed.v1')!;
        const recorded = await call({ verb: 'record_question_exchange', session_id: id, request_id: EXCHANGE_REQUEST, text: 'Why?',
          context: { change_seq: changed.seq, path: 'a.ts', snapshot_sha256: (changed.data.after as { sha256: string }).sha256, line_start: 1, line_end: 1 },
          answer_text: 'On it.', conversation: CONVERSATION, relay: RELAY });
        assert.equal(recorded.ok, true, JSON.stringify(recorded));
        const req = relayUpdate(id, rec(recorded).question_id!, UPDATE_REQUEST, { kind: 'picked_up' });
        const first = await call(req);
        assert.equal(first.ok, true, JSON.stringify(first));
        await restart();
        assert.equal(await attachWatchOnly(call, worktree), id);
        assert.deepEqual(await call(req), { ...first, duplicate: true });
        const conflict = await call({ ...req, update: { kind: 'not_delivered' } });
        assert.equal(conflict.ok === false && conflict.code, 'REQUEST_CONFLICT');
        const resend = await call({ ...req, request_id: randomUUID(), update: { kind: 'sent', chat_session_id: RELAY.chat_session_id } });
        assert.equal(resend.ok === false && resend.code, 'INVALID_RELAY_UPDATE', 'the relay registry is rebuilt from the log');
        assert.equal((await readLog(store, id)).filter((e) => e.type === RELAY_TYPE).length, 1);
      }, { captureDependencies: { platform: fake.platform, enumerate: async () => {}, readQuestionContext: async () => 'selected' } });
    });
  });

  it('leaves ask on a watch-only capture as AGENT_NOT_CONNECTED', async () => {
    await withSeededCapture(async ({ call, id }) => {
      const res = await call({ verb: 'ask', session_id: id, request_id: ASK_REQUEST, text: 'Why?', context: ASK_CONTEXT });
      assert.equal(res.ok === false && res.code, 'AGENT_NOT_CONNECTED');
    });
  });
});

/** Holds a name write under the metadata lock until the test releases it. */
function nameWriteGate() {
  let entered!: () => void;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { entered = resolve; });
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { held, release, wait: async () => { entered(); await opened; } };
}

describe('daemon workspace names', () => {
  const NAMED = '0f8c2a4e-5b1d-4c3e-9a7f-2d6b8e1c4a90';
  const readName = async (store: string, id: string) => JSON.parse(await readFile(namePath(store, id), 'utf8')) as unknown;
  const seedName = (store: string, id: string, naming: { agent_name: string | null; user_name: string | null }) =>
    writeFile(namePath(store, id), JSON.stringify({ version: 1, ...naming }));

  it('rename_session sets user_name and keeps agent_name', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      await seedName(store, NAMED, { agent_name: 'Agent picked', user_name: null });
      const res = await call({ verb: 'rename_session', session_id: NAMED, name: '  Mine  ' });
      assert.deepEqual(res, { v: 1, ok: true });
      assert.deepEqual(await readName(store, NAMED), { version: 1, agent_name: 'Agent picked', user_name: 'Mine' });
    });
  });

  it('rename_session null clears user_name', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      await seedName(store, NAMED, { agent_name: 'Agent picked', user_name: 'Mine' });
      assert.equal((await call({ verb: 'rename_session', session_id: NAMED, name: null })).ok, true);
      assert.deepEqual(await readName(store, NAMED), { version: 1, agent_name: 'Agent picked', user_name: null });
    });
  });

  it('rename_session requires the name key', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      const res = await call({ verb: 'rename_session', session_id: NAMED });
      assert.equal(res.ok === false && res.code, 'PROTOCOL');
      const wrongType = await call({ verb: 'rename_session', session_id: NAMED, name: 7 });
      assert.equal(wrongType.ok === false && wrongType.code, 'PROTOCOL');
    });
  });

  it('rename_session rejects a non-UUID id with PROTOCOL', async () => {
    await withDaemon(async ({ call }) => {
      for (const session_id of ['../escape', NAMED.toUpperCase(), undefined]) {
        const res = await call({ verb: 'rename_session', session_id, name: 'Mine' });
        assert.equal(res.ok === false && res.code, 'PROTOCOL', String(session_id));
      }
    });
  });

  it('rename_session rejects an invalid name with INVALID_NAME', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      const res = await call({ verb: 'rename_session', session_id: NAMED, name: 'two\nlines' });
      assert.equal(res.ok === false && res.code, 'INVALID_NAME');
      assert.equal(await exists(namePath(store, NAMED)), false);
    });
  });

  it('rename_session on an unknown or deleted session is SESSION_NOT_FOUND', async () => {
    await withDaemon(async ({ store, call }) => {
      const missing = await call({ verb: 'rename_session', session_id: ABSENT_ID, name: 'Mine' });
      assert.equal(missing.ok === false && missing.code, 'SESSION_NOT_FOUND');
      await seedSession(store, NAMED, HEX_LIVE);
      assert.equal((await call({ verb: 'delete_session', session_id: NAMED })).ok, true);
      const deleted = await call({ verb: 'rename_session', session_id: NAMED, name: 'Mine' });
      assert.equal(deleted.ok === false && deleted.code, 'SESSION_NOT_FOUND');
      assert.match(deleted.ok === false ? deleted.message : '', /deleted/);
      assert.equal(await exists(namePath(store, NAMED)), false);
    });
  });

  it('rename_session works on a stopped (archived) session', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      const id = await attachWatchOnly(call, worktree);
      assert.equal((await call({ verb: 'detach', target: worktree })).ok, true);
      assert.equal((await call({ verb: 'rename_session', session_id: id, name: 'Archived work' })).ok, true);
      assert.deepEqual(await readName(store, id), { version: 1, agent_name: null, user_name: 'Archived work' });
    });
  });

  it('rename_session replaces a malformed name.json', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      await writeFile(namePath(store, NAMED), 'not json');
      const logged = mock.method(console, 'error', () => {});
      try {
        assert.equal((await call({ verb: 'rename_session', session_id: NAMED, name: 'Mine' })).ok, true);
      } finally { logged.mock.restore(); }
      assert.deepEqual(await readName(store, NAMED), { version: 1, agent_name: null, user_name: 'Mine' });
      assert.ok(logged.mock.calls.some((c) => String(c.arguments[0]).includes(NAMED)));
    });
  });

  it('rename_session on an unreadable name.json is STORAGE_UNAVAILABLE', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      await mkdir(namePath(store, NAMED));
      const res = await call({ verb: 'rename_session', session_id: NAMED, name: 'Mine' });
      assert.equal(res.ok === false && res.code, 'STORAGE_UNAVAILABLE', JSON.stringify(res));
    });
  });

  it('concurrent renames serialize', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      const first = call({ verb: 'rename_session', session_id: NAMED, name: 'First' });
      const second = call({ verb: 'rename_session', session_id: NAMED, name: 'Second' });
      assert.deepEqual([(await first).ok, (await second).ok], [true, true]);
      assert.deepEqual(await readName(store, NAMED), { version: 1, agent_name: null, user_name: 'Second' });
    });
  });

  it('teardown waits for a queued rename', async () => {
    const gate = nameWriteGate();
    await withDaemon(async ({ daemon, store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      const renaming = call({ verb: 'rename_session', session_id: NAMED, name: 'Mine' }).catch((err: Error) => err);
      await gate.held;
      let stopped = false;
      const stopping = daemon.stop().then(() => { stopped = true; });
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(stopped, false, 'teardown is waiting for the rename');
      assert.equal(await exists(join(store, 'owner.lock')), true, 'the store lock is still held');
      gate.release();
      await stopping;
      await renaming;
      assert.equal(await exists(join(store, 'owner.lock')), false);
      assert.equal(await exists(namePath(store, NAMED)), false, 'a rename that runs after teardown starts writes nothing');
    }, { metadataWriteGate: gate.wait });
  });

  const nameOf = (worktree: string, name: string, extra: Record<string, unknown> = {}) =>
    ({ verb: 'name_workspace', worktree, ...IDENTITY, name, ...extra });

  it('name_workspace sets agent_name once', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      const res = await call(nameOf(worktree, '  Workspace rename menu '));
      assert.deepEqual(res, { v: 1, ok: true, changed: true });
      assert.deepEqual(await readName(store, id), { version: 1, agent_name: 'Workspace rename menu', user_name: null });
    });
  });

  it('secondNameKeepsFirst', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      assert.equal((await call(nameOf(worktree, 'First name'))).ok, true);
      const before = await readFile(namePath(store, id), 'utf8');
      assert.deepEqual(await call(nameOf(worktree, 'Second name')), { v: 1, ok: true, changed: false });
      assert.equal(await readFile(namePath(store, id), 'utf8'), before);
    });
  });

  it('replace_existing replaces; same name is changed:false', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      assert.equal((await call(nameOf(worktree, 'First name'))).ok, true);
      assert.deepEqual(await call(nameOf(worktree, 'New direction', { replace_existing: true })), { v: 1, ok: true, changed: true });
      assert.deepEqual(await call(nameOf(worktree, ' New direction ', { replace_existing: true })), { v: 1, ok: true, changed: false });
      assert.deepEqual(await readName(store, id), { version: 1, agent_name: 'New direction', user_name: null });
    });
  });

  it('name_workspace never touches user_name', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      await seedName(store, id, { agent_name: null, user_name: 'Mine' });
      assert.equal((await call(nameOf(worktree, 'Agent picked'))).ok, true);
      assert.deepEqual(await readName(store, id), { version: 1, agent_name: 'Agent picked', user_name: 'Mine' });
    });
  });

  it('interleaved name_workspace and rename_session keep both fields', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      const naming = call(nameOf(worktree, 'Agent picked'));
      const renaming = call({ verb: 'rename_session', session_id: id, name: 'Mine' });
      assert.deepEqual([(await naming).ok, (await renaming).ok], [true, true]);
      assert.deepEqual(await readName(store, id), { version: 1, agent_name: 'Agent picked', user_name: 'Mine' });
    });
  });

  it('non-boolean replace_existing is PROTOCOL', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      for (const replace_existing of ['true', 1, null]) {
        const res = await call(nameOf(worktree, 'Agent picked', { replace_existing }));
        assert.equal(res.ok === false && res.code, 'PROTOCOL', String(replace_existing));
      }
      assert.equal(await exists(namePath(store, id)), false);
    });
  });

  it('name_workspace validates identity before the name', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      await attachConnected(call, worktree, store);
      const anonymous = await call({ verb: 'name_workspace', worktree, name: 'Agent picked' });
      assert.equal(anonymous.ok === false && anonymous.code, 'IDENTITY_UNRESOLVED');
      const invalid = await call(nameOf(worktree, 'two\nlines'));
      assert.equal(invalid.ok === false && invalid.code, 'INVALID_NAME');
    });
  });

  it('store lock loss before publication publishes nothing', async () => {
    const gate = nameWriteGate();
    await withDaemon(async ({ daemon, store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      const naming = call(nameOf(worktree, 'Agent picked')).catch((err: Error) => err);
      await gate.held;
      const thief = join(store, 'thief');
      await writeFile(thief, JSON.stringify({ pid: process.pid, nonce: 'thief' }));
      await rename(thief, join(store, 'owner.lock'));
      // Teardown after the loss waits on the held write; release it once the
      // control socket is gone, which shows the loss was seen.
      for (let i = 0; i < 300 && await exists(join(store, 'control.sock')); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      gate.release();
      const res = await naming;
      assert.ok(res instanceof Error || (res.ok === false && res.code === 'STORAGE_UNAVAILABLE'), JSON.stringify(res));
      await daemon.stop().catch(() => {});
      assert.equal(await exists(namePath(store, id)), false);
      assert.deepEqual((await readdir(join(store, 'sessions', id))).filter((f) => f.startsWith('name.json')), []);
    }, { metadataWriteGate: gate.wait });
  });

  it('capture lock loss before publication publishes nothing and replies STORAGE_UNAVAILABLE', async () => {
    const gate = nameWriteGate();
    await withDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      const naming = call(nameOf(worktree, 'Agent picked'));
      await gate.held;
      const lockPath = join(store, 'sessions', id, 'owner.lock');
      await writeFile(`${lockPath}.thief`, JSON.stringify({ pid: process.pid, nonce: 'thief-nonce' }));
      await rename(`${lockPath}.thief`, lockPath);
      try {
        await waitForRow(call, id, (r) => r.state === 'not_recording', 'not_recording');
      } finally { gate.release(); }
      const res = await naming;
      assert.equal(res.ok === false && res.code, 'STORAGE_UNAVAILABLE');
      assert.equal(await exists(namePath(store, id)), false);
    }, { metadataWriteGate: gate.wait });
  });

  it('unlink drains an in-flight name', async () => {
    const gate = nameWriteGate();
    await withDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      const naming = call(nameOf(worktree, 'Agent picked'));
      await gate.held;
      let unlinked = false;
      const unlinking = call({ verb: 'unlink', session_id: id }).then((res) => { unlinked = true; return res; });
      try {
        await waitForRow(call, id, (r) => (r.binding as { state?: string } | null)?.state === 'unlinked', 'the unlink');
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(unlinked, false, 'unlink is waiting for the name');
      } finally { gate.release(); }
      assert.deepEqual(await naming, { v: 1, ok: true, changed: true });
      assert.equal((await unlinking).ok, true);
      assert.deepEqual(await readName(store, id), { version: 1, agent_name: 'Agent picked', user_name: null });
    }, { metadataWriteGate: gate.wait });
  });

  const nameSession = (session_id: unknown, name: unknown) => ({ verb: 'name_session', session_id, name });

  it('name_session sets an absent agent_name, trimmed, and the session list shows it', async () => {
    await withDaemon(async ({ daemon, store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      assert.deepEqual(await call(nameSession(NAMED, '  Fix login bug ')), { v: 1, ok: true, changed: true });
      assert.deepEqual(await readName(store, NAMED), { version: 1, agent_name: 'Fix login bug', user_name: null });
      const listed = (await sessionsJson(daemon) as Array<{ id: string; naming?: unknown }>).find((s) => s.id === NAMED);
      assert.deepEqual(listed?.naming, { agent_name: 'Fix login bug', user_name: null });
    });
  });

  it('name_session keeps an existing agent_name', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      await seedName(store, NAMED, { agent_name: 'Agent picked', user_name: null });
      const before = await readFile(namePath(store, NAMED), 'utf8');
      assert.deepEqual(await call(nameSession(NAMED, 'App picked')), { v: 1, ok: true, changed: false });
      assert.equal(await readFile(namePath(store, NAMED), 'utf8'), before);
    });
  });

  it('name_session writes agent_name beside a user_name and leaves it untouched', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      await seedName(store, NAMED, { agent_name: null, user_name: 'Mine' });
      assert.deepEqual(await call(nameSession(NAMED, 'App picked')), { v: 1, ok: true, changed: true });
      assert.deepEqual(await readName(store, NAMED), { version: 1, agent_name: 'App picked', user_name: 'Mine' });
    });
  });

  it('name_session rejects a malformed request with PROTOCOL', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      for (const session_id of ['../escape', NAMED.toUpperCase(), undefined]) {
        const res = await call(nameSession(session_id, 'App picked'));
        assert.equal(res.ok === false && res.code, 'PROTOCOL', String(session_id));
      }
      for (const name of [undefined, null, 7]) {
        const res = await call(nameSession(NAMED, name));
        assert.equal(res.ok === false && res.code, 'PROTOCOL', String(name));
      }
      assert.equal(await exists(namePath(store, NAMED)), false);
    });
  });

  it('name_session rejects an invalid name with INVALID_NAME', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      const res = await call(nameSession(NAMED, 'two\nlines'));
      assert.equal(res.ok === false && res.code, 'INVALID_NAME');
      assert.equal(await exists(namePath(store, NAMED)), false);
    });
  });

  it('name_session on an unknown or deleted session is SESSION_NOT_FOUND', async () => {
    await withDaemon(async ({ store, call }) => {
      const missing = await call(nameSession(ABSENT_ID, 'App picked'));
      assert.equal(missing.ok === false && missing.code, 'SESSION_NOT_FOUND');
      await seedSession(store, NAMED, HEX_LIVE);
      assert.equal((await call({ verb: 'delete_session', session_id: NAMED })).ok, true);
      const deleted = await call(nameSession(NAMED, 'App picked'));
      assert.equal(deleted.ok === false && deleted.code, 'SESSION_NOT_FOUND');
      assert.match(deleted.ok === false ? deleted.message : '', /deleted/);
      assert.equal(await exists(namePath(store, NAMED)), false);
    });
  });

  it('name_session on an unreadable name.json is STORAGE_UNAVAILABLE', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      await mkdir(namePath(store, NAMED));
      const res = await call(nameSession(NAMED, 'App picked'));
      assert.equal(res.ok === false && res.code, 'STORAGE_UNAVAILABLE', JSON.stringify(res));
    });
  });

  it('name_session works on a stopped (archived) session', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      const id = await attachWatchOnly(call, worktree);
      assert.equal((await call({ verb: 'detach', target: worktree })).ok, true);
      assert.deepEqual(await call(nameSession(id, 'Archived work')), { v: 1, ok: true, changed: true });
      assert.deepEqual(await readName(store, id), { version: 1, agent_name: 'Archived work', user_name: null });
    });
  });

  it('interleaved name_session and rename_session keep both fields', async () => {
    await withDaemon(async ({ store, call }) => {
      await seedSession(store, NAMED, HEX_LIVE);
      const naming = call(nameSession(NAMED, 'App picked'));
      const renaming = call({ verb: 'rename_session', session_id: NAMED, name: 'Mine' });
      assert.deepEqual([(await naming).ok, (await renaming).ok], [true, true]);
      assert.deepEqual(await readName(store, NAMED), { version: 1, agent_name: 'App picked', user_name: 'Mine' });
    });
  });

  it('interleaved name_session and name_workspace keep the first agent name', async () => {
    await withDaemon(async ({ store, worktree, call }) => {
      const id = rec(await attachConnected(call, worktree, store)).session_id!;
      const replies = await Promise.all([call(nameSession(id, 'App picked')), call(nameOf(worktree, 'Agent picked'))]);
      const changed = replies.map((r) => r.ok && r.changed);
      assert.equal(changed.filter(Boolean).length, 1, JSON.stringify(replies));
      const winner = changed[0] ? 'App picked' : 'Agent picked';
      assert.deepEqual(await readName(store, id), { version: 1, agent_name: winner, user_name: null });
    });
  });
});
