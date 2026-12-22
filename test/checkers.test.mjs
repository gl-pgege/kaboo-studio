import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const here = path.dirname(fileURLToPath(import.meta.url));
const sync = path.resolve(here, '../toolchain/sync.mjs');
let dir;

// Stand-ins: a "tsc --watch" that reports a pass and stays up, and a lint daemon that writes its pid and stays up.
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'studio-checkers-'));
  await mkdir(path.join(dir, 'node_modules/typescript/bin'), { recursive: true });
  await mkdir(path.join(dir, 'node_modules/eslint'), { recursive: true });
  await mkdir(path.join(dir, '.studio/toolchain'), { recursive: true });
  await mkdir(path.join(dir, '.studio/state'), { recursive: true });
  await writeFile(path.join(dir, 'node_modules/typescript/bin/tsc'), "console.log('Starting compilation in watch mode...');\nconsole.log('Found 0 errors. Watching for file changes.');\nsetInterval(() => {}, 1000);\n");
  await writeFile(path.join(dir, '.studio/toolchain/lint-daemon.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('.studio/state/lint-daemon.pid', String(process.pid));\nsetInterval(() => {}, 1000);\n");
});

after(async () => {
  for (const file of ['tsc.pid', 'lint-daemon.pid']) {
    const pid = Number(await readFile(path.join(dir, '.studio/state', file), 'utf8').catch(() => ''));
    if (pid) try { process.kill(pid); } catch {}
  }
  await rm(dir, { recursive: true, force: true });
});

const checkers = async () => JSON.parse((await promisify(execFile)('node', [sync, '--checkers'], { cwd: dir, encoding: 'utf8' })).stdout);
const pidOf = async file => Number(await readFile(path.join(dir, '.studio/state', file), 'utf8'));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('dead checkers are started with their own pids, and outlive the script that started them', async () => {
  await writeFile(path.join(dir, '.studio/state/tsc.pid'), '999999');
  assert.deepEqual((await checkers()).started, ['types', 'lint']);
  assert.ok(alive(await pidOf('tsc.pid')));
  assert.ok(alive(await pidOf('lint-daemon.pid')));
});

test('running checkers are left alone', async () => {
  assert.deepEqual((await checkers()).started, []);
});

test('a checker that died is brought back', async () => {
  process.kill(await pidOf('lint-daemon.pid'));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual((await checkers()).started, ['lint']);
  assert.ok(alive(await pidOf('lint-daemon.pid')));
});

test('a design with TypeScript 7 (as typescript7) gets its native checker, replacing the old one', async () => {
  await mkdir(path.join(dir, 'node_modules/typescript7/bin'), { recursive: true });
  await writeFile(path.join(dir, 'node_modules/typescript7/bin/tsc'), "console.log('Starting compilation in watch mode...');\nconsole.log('Found 0 errors. Watching for file changes.');\nsetInterval(() => {}, 1000);\n");
  const before = await pidOf('tsc.pid');
  assert.deepEqual((await checkers()).started, ['types']);
  assert.match(await readFile(path.join(dir, '.studio/state/tsc.bin'), 'utf8'), /typescript7\/bin\/tsc$/);
  assert.notEqual(await pidOf('tsc.pid'), before);
  assert.deepEqual((await checkers()).started, []);
});
