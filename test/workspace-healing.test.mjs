import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSessionGone } from '../dist/engine/workspaces/code-interpreter.provider.js';
import { WorkspaceGoneError } from '../dist/engine/workspaces/workspace.js';
import { WorkspaceService } from '../dist/engine/workspaces/workspace.service.js';

// A provider whose workspaces can be ended from outside, as AgentCore ends a session: calls on an ended one throw
// WorkspaceGoneError without running.
class FakeProvider {
  name = 'fake';
  workspaces = new Map();
  started = 0;
  stopDelay = 0;

  async start() {
    const id = `ws-${++this.started}`;
    this.workspaces.set(id, { ended: false, ran: [] });
    return this.attach(id);
  }

  attach(id) {
    const provider = this;
    const state = () => provider.workspaces.get(id);
    const gone = () => {
      if (!state() || state().ended) throw new WorkspaceGoneError(id);
    };
    return {
      provider: 'fake',
      id,
      async exec(command) {
        gone();
        if (state().failWith) throw state().failWith;
        state().ran.push(command);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async background() {
        gone();
      },
      async write() {
        gone();
      },
      async read() {
        gone();
        return new Map();
      },
      async extract() {
        gone();
      },
      async upload() {
        gone();
      },
      async alive() {
        return !!state() && !state().ended;
      },
      async stop() {
        await new Promise(resolve => setTimeout(resolve, provider.stopDelay));
        if (state()) state().ended = true;
      },
    };
  }
}

function matches(row, where = {}) {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if ('in' in value) return value.in.includes(row[key]);
      if ('lt' in value) return row[key] < value.lt;
    }
    return row[key] === value;
  });
}

function fakePrisma(design, draft) {
  const sessions = [];
  return {
    sessions,
    session: {
      async create({ data }) {
        const row = { id: `s-${sessions.length + 1}`, status: 'starting', purpose: 'edit', draftId: null, startedAt: new Date(), lastUsedAt: new Date(), stoppedAt: null, ...data };
        sessions.push(row);
        return { ...row };
      },
      async update({ where, data }) {
        const row = sessions.find(item => item.id === where.id);
        Object.assign(row, data);
        return { ...row };
      },
      async updateMany({ where, data }) {
        const rows = sessions.filter(item => matches(item, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
      async findFirst({ where }) {
        const row = sessions.filter(item => matches(item, where)).at(-1);
        return row ? { ...row } : null;
      },
      async findMany({ where }) {
        return sessions.filter(item => matches(item, where)).map(row => ({ ...row }));
      },
      async count({ where }) {
        return sessions.filter(item => matches(item, where)).length;
      },
    },
    draft: {
      async findUniqueOrThrow({ where }) {
        assert.equal(where.id, draft.id);
        return { ...draft, design };
      },
    },
  };
}

function service() {
  const design = { id: 'design-1', store: 'shop', status: 'active' };
  const draft = { id: 'draft-1', designId: design.id, tree: 'tree-1' };
  const prisma = fakePrisma(design, draft);
  const provider = new FakeProvider();
  const workspaces = new WorkspaceService(
    prisma,
    provider,
    { files: async () => new Map([['app/page.tsx', Buffer.from('x')]]), tree: async () => ({}) },
    { files: async () => [], install: async () => 'cache', startDaemons: async () => undefined },
    { buildEnv: async () => ({}) },
    { admit: async () => undefined },
    { lock: (_key, work) => work() },
    { publishSession: async () => undefined },
  );
  return { workspaces, prisma, provider, design, draft };
}

test('AgentCore refusals for an ended session are recognised', () => {
  const refused = Object.assign(new Error('Code interpreter session 01M9ZTXA6EG06NG7SS9TWQ2PJB is not active'), { name: 'ValidationException' });
  assert.equal(isSessionGone(refused), true);
  assert.equal(isSessionGone(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' })), true);
  assert.equal(isSessionGone(Object.assign(new Error('Value at arguments failed to satisfy constraint'), { name: 'ValidationException' })), false);
  assert.equal(isSessionGone(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })), false);
});

test('a command on an ended workspace runs in a fresh one, and the ended one is never handed out again', async () => {
  const { workspaces, prisma, provider, design, draft } = service();
  const first = await workspaces.forDraft(design, draft);
  assert.equal(first.workspace.id, 'ws-1');

  // AgentCore ends the session behind the studio's back.
  provider.workspaces.get('ws-1').ended = true;

  const result = await first.workspace.exec('npm run build');
  assert.equal(result.exitCode, 0);
  assert.equal(first.workspace.id, 'ws-2');
  assert.deepEqual(provider.workspaces.get('ws-2').ran, ['npm run build']);
  assert.equal(prisma.sessions.find(row => row.externalId === 'ws-1').status, 'stopped');
  assert.equal(prisma.sessions.find(row => row.externalId === 'ws-2').status, 'ready');

  // The next command for the design uses the new workspace straight away.
  const again = await workspaces.forDraft(design, draft);
  assert.equal(again.workspace.id, 'ws-2');
  assert.equal(again.id, prisma.sessions.find(row => row.externalId === 'ws-2').id);
  await again.workspace.exec('ls');
  assert.equal(provider.started, 2);
});

test('commands failing together on an ended workspace share one replacement', async () => {
  const { workspaces, provider, design, draft } = service();
  const session = await workspaces.forDraft(design, draft);
  provider.workspaces.get('ws-1').ended = true;
  await Promise.all([session.workspace.exec('a'), session.workspace.exec('b'), session.workspace.read(['x'])]);
  assert.equal(provider.started, 2);
  assert.deepEqual(provider.workspaces.get('ws-2').ran.sort(), ['a', 'b']);
});

test('a request arriving while an idle session stops gets a fresh session, not the one being stopped', async () => {
  const { workspaces, prisma, provider, design, draft } = service();
  await workspaces.forDraft(design, draft);
  prisma.sessions[0].lastUsedAt = new Date(Date.now() - 24 * 3600_000);
  provider.stopDelay = 50;

  const stopping = workspaces.stopIdle();
  await new Promise(resolve => setTimeout(resolve, 10));
  const during = await workspaces.forDraft(design, draft);
  await stopping;

  assert.equal(provider.workspaces.get('ws-1').ended, true);
  assert.equal(during.workspace.id, 'ws-2');
  assert.equal(await during.workspace.alive(), true);
});

test('errors other than an ended workspace are not retried', async () => {
  const { workspaces, provider, design, draft } = service();
  const session = await workspaces.forDraft(design, draft);
  provider.workspaces.get('ws-1').failWith = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
  await assert.rejects(session.workspace.exec('ls'), /Rate exceeded/);
  assert.equal(session.workspace.id, 'ws-1');
  assert.equal(provider.started, 1);
});
