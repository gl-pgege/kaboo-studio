import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSyncOutput } from '../dist/engine/drafts/sync-result.js';
import { SandboxController } from '../dist/engine/terminal/sandbox.controller.js';
import { UsageError } from '../dist/engine/terminal/studio-commands.js';
import { LONE_STUDIO } from '../dist/engine/terminal/terminal.service.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sync = path.resolve(here, '../toolchain/sync.mjs');
let dir;
let server;
let url;
const calls = [];

// A stand-in for the engine's /_studio/sandbox/command: `check` fails, `status` passes, anything else echoes.
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'studio-sandbox-'));
  await mkdir(path.join(dir, '.studio/state'), { recursive: true });
  await mkdir(path.join(dir, '.studio/toolchain'), { recursive: true });
  await copyFile(path.resolve(here, '../toolchain/studio-client.mjs'), path.join(dir, '.studio/toolchain/studio-client.mjs'));
  await writeFile(path.join(dir, 'app.tsx'), 'one');
  server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => (body += chunk));
    request.on('end', () => {
      const { args } = JSON.parse(body);
      calls.push({ args, auth: request.headers.authorization });
      const answer = args[0] === 'check' ? { text: 'Checks failed: 1 problem: /: color-contrast (serious)\nsecond line', exitCode: 1 } : { text: `ran ${args.join(' ')}`, exitCode: 0 };
      response.setHeader('content-type', 'application/json').end(JSON.stringify(answer));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

async function run(command, env = { KABOO_STUDIO_URL: url, KABOO_STUDIO_TOKEN: 'tok' }, whole = false) {
  await writeFile(path.join(dir, '.studio/state/step.json'), JSON.stringify({ noCompile: true, run: command }));
  // Asynchronously: the stand-in engine answers from this same process.
  const { stdout: out } = await promisify(execFile)('node', [sync, '--step', '.studio/state/step.json'], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
  const result = parseSyncOutput(out, '');
  return whole ? result : result.command;
}

test('studio after a heredoc runs, and the heredoc is written', async () => {
  calls.length = 0;
  const result = await run("cat > NOTES.md <<'EOF'\nstudio status is just text here\nEOF\nstudio status", undefined, true);
  const { command } = result;
  assert.equal(command.exitCode, 0);
  assert.match(command.output, /ran status/);
  assert.deepEqual(calls.map(call => call.args), [['status']]);
  assert.equal(calls[0].auth, 'Bearer tok');
  // The program the shell finds is the toolchain's, never a file of the design.
  const changed = result.changed.map(entry => entry.path);
  assert.ok(changed.includes('NOTES.md'));
  assert.deepEqual(changed.filter(file => file.startsWith('.studio/')), []);
});

test('studio output goes through pipes, and its exit code drives || and &&', async () => {
  const piped = await run('studio check | grep -c contrast');
  assert.equal(piped.output.trim(), '1');
  const fallback = await run('studio check || echo fix-it');
  assert.match(fallback.output, /fix-it/);
  const stopped = await run('studio check && echo not-here');
  assert.doesNotMatch(stopped.output, /not-here/);
  assert.notEqual(stopped.exitCode, 0);
});

test('studio works in loops, subshells and scripts, as a program on the PATH', async () => {
  calls.length = 0;
  await writeFile(path.join(dir, 'look.sh'), 'studio open "$1" --phone\n');
  const command = await run("for p in / /cart; do studio open $p; done; bash -c 'studio versions'; bash look.sh /about");
  assert.equal(command.exitCode, 0);
  assert.deepEqual(calls.map(call => call.args), [['open', '/'], ['open', '/cart'], ['versions'], ['open', '/about', '--phone']]);
});

test('without a token from the engine, studio is not there', async () => {
  const command = await run('studio status', {});
  assert.equal(command.exitCode, 127);
});

test('only a lone studio command skips the shell', () => {
  for (const line of ['studio status', 'studio check', 'studio open / --phone --desktop --screenshot', 'studio save "New hero"', "studio inspect 'Our story'"]) assert.ok(LONE_STUDIO.test(line), line);
  for (const line of ['studio check | grep contrast', 'studio check || echo x', 'sed -i s/a/b/ x && studio check', "cat > x <<'EOF'\nEOF\nstudio check", 'studio open $PAGE', 'studio check > out.txt', 'studio status; ls']) assert.ok(!LONE_STUDIO.test(line), line);
});

function controller({ call, answer, error }) {
  const seen = { checkpoints: 0, images: [], within: null };
  const calls = { get: async token => (token === 'good' ? call : null), addImages: async (_, images) => seen.images.push(...images) };
  const writers = { within: async (draftId, lockToken, work) => ((seen.within = [draftId, lockToken]), work()) };
  const drafts = { checkpoint: async () => void seen.checkpoints++ };
  const studio = { run: async () => { if (error) throw error; return answer; } };
  return { seen, controller: new SandboxController(calls, writers, drafts, studio) };
}
const request = token => ({ header: name => (name === 'authorization' ? `Bearer ${token}` : undefined) });
const call = { caller: { store: 's', designId: 'd', actor: { kind: 'assistant', name: 'A' } }, draftId: 'draft-1', lockToken: 'lock-1' };

test('the engine route works as the running command: its lock, its changes saved first, its pictures kept', async () => {
  const { seen, controller: route } = controller({ call, answer: { text: 'Checks failed', result: null, exitCode: 1, images: [Buffer.from('png')] } });
  assert.deepEqual(await route.command(request('good'), { args: ['check'] }), { text: 'Checks failed', exitCode: 1 });
  assert.deepEqual(seen.within, ['draft-1', 'lock-1']);
  assert.equal(seen.checkpoints, 1);
  assert.equal(seen.images.length, 1);
  const reading = controller({ call, answer: { text: 'v1', result: null } });
  await reading.controller.command(request('good'), { args: ['versions'] });
  assert.equal(reading.seen.checkpoints, 0);
});

test('the engine route refuses a token that is unknown or whose command has ended', async () => {
  const { controller: route } = controller({ call, answer: { text: '', result: null } });
  await assert.rejects(route.command(request('ended'), { args: ['status'] }), /not valid/);
});

test('usage mistakes and failures come back as exit codes, not crashes', async () => {
  const usage = controller({ call, error: new UsageError('Say which version: studio restore 12') });
  assert.deepEqual(await usage.controller.command(request('good'), { args: ['restore'] }), { text: 'Say which version: studio restore 12', exitCode: 2 });
  const broken = controller({ call, error: new Error('boom') });
  assert.equal((await broken.controller.command(request('good'), { args: ['status'] })).exitCode, 1);
});
