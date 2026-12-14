import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PreviewToken, renewingFetch } from '../src/token.ts';

/** A stand-in for the host bridge: records what the page posts and lets the test answer as the host. */
function host({ embedded = true } = {}) {
  const handlers = [];
  const posted = [];
  return {
    posted,
    bridge: {
      embedded: () => embedded,
      onMessage: handler => handlers.push(handler),
      post: type => posted.push(type),
    },
    send: message => handlers.forEach(handler => handler(message)),
  };
}

const DATA = (token, query = 'q.py') => `/_studio/kaboo/data/${token}/${query}?params=%7B%7D`;

function server(valid) {
  const seen = [];
  const fetch = async url => {
    seen.push(url);
    return new Response('{}', { status: url.includes(`/${valid()}/`) ? 200 : 403 });
  };
  return { seen, fetch };
}

test('a request refused for an expired token is sent again with a fresh one from the host', async () => {
  let valid = 'old.sig';
  const { seen, fetch } = server(() => valid);
  const { bridge, posted, send } = host();
  const changed = [];
  const token = new PreviewToken('old.sig', fresh => changed.push(fresh));
  token.attach(bridge);
  send({ type: 'renews-token' });
  const renewing = renewingFetch(token, fetch);

  valid = 'new.sig';
  const pending = renewing(DATA('old.sig'));
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(posted, ['token-expired']);
  send({ type: 'token', token: 'new.sig' });
  const response = await pending;

  assert.equal(response.status, 200);
  assert.deepEqual(seen, [DATA('old.sig'), DATA('new.sig')]);
  assert.deepEqual(changed, ['new.sig']);
  // Later requests built with the old token go out with the new one at once.
  await renewing(DATA('old.sig', 'other.py'));
  assert.equal(seen.at(-1), DATA('new.sig', 'other.py'));
});

test('requests refused together ask the host once', async () => {
  let valid = 'old.sig';
  const { fetch } = server(() => valid);
  const { bridge, posted, send } = host();
  const token = new PreviewToken('old.sig', () => undefined);
  token.attach(bridge);
  send({ type: 'renews-token' });
  const renewing = renewingFetch(token, fetch);
  valid = 'new.sig';
  const both = Promise.all([renewing(DATA('old.sig', 'a.py')), renewing(DATA('old.sig', 'b.py'))]);
  await new Promise(resolve => setImmediate(resolve));
  send({ type: 'token', token: 'new.sig' });
  const responses = await both;
  assert.deepEqual(posted, ['token-expired']);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
});

test('without a host that renews tokens the refusal stands, and nothing waits', async () => {
  const { fetch } = server(() => 'new.sig');
  for (const { bridge, send } of [host(), host({ embedded: false })]) {
    const token = new PreviewToken('old.sig', () => undefined);
    token.attach(bridge);
    if (!bridge.embedded()) send({ type: 'renews-token' });
    const response = await renewingFetch(token, fetch)(DATA('old.sig'));
    assert.equal(response.status, 403);
  }
});

test('a refusal that is not about the token is returned as it is, without asking', async () => {
  const { bridge, posted, send } = host();
  const token = new PreviewToken('t.sig', () => undefined);
  token.attach(bridge);
  send({ type: 'renews-token' });
  const fetch = async () => new Response('{}', { status: 403 });
  assert.equal((await renewingFetch(token, fetch)('https://elsewhere.test/api')).status, 403);
  assert.deepEqual(posted, []);
});

test('a host that could not get a token lets the refusal stand', async () => {
  const { fetch } = server(() => 'new.sig');
  const { bridge, send } = host();
  const token = new PreviewToken('old.sig', () => undefined);
  token.attach(bridge);
  send({ type: 'renews-token' });
  const pending = renewingFetch(token, fetch)(DATA('old.sig'));
  await new Promise(resolve => setImmediate(resolve));
  send({ type: 'token', token: null });
  assert.equal((await pending).status, 403);
});
