import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import { PreviewViews } from '../dist/engine/browser/preview-views.js';
import { DraftService } from '../dist/engine/drafts/draft.service.js';
import { RESULT_MARKER } from '../dist/engine/drafts/sync-result.js';
import { treeId } from '../dist/engine/versions/tree.js';

Logger.overrideLogger(false);

const DATA = '/_studio/kaboo/data';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

function fakePage() {
  const handlers = {};
  let finishData;
  const dataDone = new Promise(resolve => (finishData = resolve));
  let waits = 0;
  const page = {
    on: (event, handler) => (handlers[event] = handler),
    setDefaultTimeout: () => undefined,
    emulateMedia: async () => undefined,
    goto: async () => null,
    waitForFunction: async () => {
      waits += 1;
      if (waits === 2) await dataDone;
    },
    evaluate: async fn => {
      const source = String(fn);
      if (source.includes('scrollHeight')) return 900;
      if (source.includes('__studio')) return { last: null, later: { errors: [], failed: [], thrown: [] } };
      return null;
    },
  };
  const request = (query, status = 200) => ({
    url: () => `http://preview.localhost${DATA}/token/${encodeURIComponent(query)}?params=%7B%7D`,
    response: async () => ({ status: () => status, text: async () => JSON.stringify({ message: 'relation "payments" does not exist' }) }),
    failure: () => null,
  });
  return { page, handlers, request, finishData };
}

function views(fake, opened) {
  const context = { addInitScript: async () => undefined, newPage: async () => fake.page, close: async () => (context.closed = true) };
  const browsers = {
    withFreshContext: async (_store, _draft, device, work) => {
      opened.push(device);
      return work(context);
    },
  };
  const service = new PreviewViews(
    { get: async () => ({}) },
    {},
    { sign: () => ({ token: 't' }), url: (design, token, path) => `http://preview.localhost/d/${design}/${token}${path}` },
    browsers,
    { stableScreenshot: async () => ({ jpeg: JPEG, stable: true }) },
    { run: async () => [{ check: 'widgets-fit', ok: false, detail: 'Content is taller than its card in offers.' }] },
    { previewConfig: async () => ({ hints: { api: { path: DATA } } }) },
  );
  return { service, context };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('health draws the page once at desktop width and names a query still running instead of waiting for it', async () => {
  const fake = fakePage();
  const opened = [];
  const { service } = views(fake, opened);
  service.prepareHealth('north', 'd1', 'tree-1');
  await tick();
  const query = fake.request('queries/sql/loans.py');
  fake.handlers.request(query);

  const early = await service.health('north', 'd1', 'tree-1');

  assert.equal(early.render, null);
  assert.deepEqual(early.loading, ['queries/sql/loans.py (1 s)']);
  fake.handlers.requestfinished(query);
  fake.finishData();
  await tick();
  const ready = await service.health('north', 'd1', 'tree-1');
  assert.deepEqual(opened, ['desktop']);
  assert.deepEqual(ready.loading, []);
  assert.deepEqual(ready.render.outcomes, [{ check: 'widgets-fit', ok: false, detail: 'Content is taller than its card in offers.' }]);
  assert.equal(ready.render.image.url, `data:image/jpeg;base64,${JPEG.toString('base64')}`);
});

test('a drawing answers one health call, and the next draws the page again so data fixed elsewhere shows', async () => {
  const pages = [fakePage(), fakePage()];
  const opened = [];
  const service = new PreviewViews(
    { get: async () => ({}) },
    {},
    { sign: () => ({ token: 't' }), url: () => 'http://preview.localhost/d/d1/t/' },
    {
      withFreshContext: async (_store, _draft, device, work) => {
        const fake = pages.shift();
        opened.push(device);
        fake.finishData();
        return work({ addInitScript: async () => undefined, newPage: async () => fake.page, close: async () => undefined });
      },
    },
    { stableScreenshot: async () => ({ jpeg: JPEG, stable: true }) },
    { run: async () => [] },
    { previewConfig: async () => ({ hints: {} }) },
  );

  await service.health('north', 'd1', 'tree-1');
  await service.health('north', 'd1', 'tree-1');

  assert.equal(opened.length, 2);
});

test('a query that failed is named at once, even while another still runs', async () => {
  const fake = fakePage();
  const { service } = views(fake, []);
  service.prepareHealth('north', 'd1', 'tree-1');
  await tick();
  const failed = fake.request('queries/sql/payments.py', 500);
  fake.handlers.request(failed);
  fake.handlers.request(fake.request('queries/sql/loans.py'));
  fake.handlers.requestfinished(failed);
  await tick();

  const answer = await service.health('north', 'd1', 'tree-1');

  assert.deepEqual(answer.loading, ['queries/sql/loans.py (1 s)']);
  assert.deepEqual(answer.failed, ['Query queries/sql/payments.py failed (500): relation "payments" does not exist']);
});

test('a newer change replaces a drawing still running, and health answers for the newer one', async () => {
  const first = fakePage();
  const second = fakePage();
  const pages = [first, second];
  const opened = [];
  const service = new PreviewViews(
    { get: async () => ({}) },
    {},
    { sign: () => ({ token: 't' }), url: () => 'http://preview.localhost/d/d1/t/' },
    {
      withFreshContext: async (_store, _draft, device, work) => {
        const fake = pages.shift();
        opened.push(device);
        return work({ addInitScript: async () => undefined, newPage: async () => fake.page, close: async () => fake.finishData() });
      },
    },
    { stableScreenshot: async () => ({ jpeg: JPEG, stable: true }) },
    { run: async () => [] },
    { previewConfig: async () => ({ hints: {} }) },
  );
  service.prepareHealth('north', 'd1', 'tree-1');
  await tick();
  const waiting = service.health('north', 'd1', 'tree-1');
  service.prepareHealth('north', 'd1', 'tree-2');
  await tick();
  second.finishData();

  const answer = await waiting;

  assert.equal(answer.render.tree, 'tree-2');
  assert.equal(opened.length, 2);
});

function drafting(actor, { types = [] } = {}) {
  const path = 'app/routes/home.tsx';
  const tree = treeId({ [path]: 'h1' });
  const result = { tree, previousTree: 'tree-1', changed: [{ path, hash: 'h1', size: 1, text: 'x' }], deleted: [], refused: [], modules: {}, compileErrors: [], types, lint: [], css: null, cssAssets: [], command: null, timings: {} };
  const session = { draftId: 'draft-1', workspace: { exec: async () => ({ stdout: `${RESULT_MARKER}${JSON.stringify(result)}`, stderr: '', exitCode: 0 }), alive: async () => true } };
  const published = [];
  const prepared = [];
  const service = new DraftService(
    { get: async () => ({ design: { id: 'd1', store: 'north' }, draft: { id: 'draft-1', tree: 'tree-1', problems: null } }), touch: async () => undefined },
    { tree: async () => ({}), putBlobs: async () => undefined, putTree: async () => undefined, advance: async () => undefined, recordProblems: async () => undefined, touchRun: async () => undefined },
    { forDraft: async () => session, touch: async () => undefined, discard: async () => undefined },
    { claim: async () => undefined, exclusive: async (_id, work) => work(), release: async () => undefined },
    {
      publish: async (_design, _tree, _sync, _session, _compileAll, options) => {
        published.push(options);
        return { status: 'published', tree, route: null, ms: null, errors: [], faults: [] };
      },
    },
    { prepareHealth: (_store, _design, drawn) => prepared.push(drawn) },
    { live: async () => undefined },
  );
  const change = () => service.change('d1', 'north', actor, { kind: 'files', write: new Map([[path, Buffer.from('x')]]), delete: [] }, { owner: 'o', diagnose: true });
  return { change, published, prepared, tree };
}

test("an assistant's clean change starts health's drawing and does not wait for the preview", async () => {
  const { change, published, prepared, tree } = drafting({ kind: 'assistant', name: 'builder', chatId: 'c1', runId: 'r1' });
  await change();
  assert.deepEqual(published, [{ wait: false, quiet: false }]);
  assert.deepEqual(prepared, [tree]);
});

test("a change with type errors draws nothing, and a person's save still waits for their preview", async () => {
  const typed = drafting({ kind: 'assistant', name: 'builder', chatId: 'c1', runId: 'r1' }, { types: [{ file: 'app/routes/home.tsx', line: 1, column: 1, rule: 'TS2322', message: 'nope' }] });
  await typed.change();
  assert.deepEqual(typed.prepared, []);

  const person = drafting({ kind: 'person', name: 'Pat', personId: 'u1' });
  await person.change();
  assert.deepEqual(person.published, [{ wait: true, quiet: false }]);
  assert.deepEqual(person.prepared, []);
});
