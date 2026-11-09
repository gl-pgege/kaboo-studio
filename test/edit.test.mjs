import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const edit = path.resolve(here, '../toolchain/edit.mjs');
const cases = JSON.parse(readFileSync(path.resolve(here, '../toolchain/edit-cases.json'), 'utf8'));

for (const item of cases) {
  test(`edit ${item.name}`, () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'studio-edit-'));
    try {
      const file = path.join(dir, 'page.tsx');
      if (item.file !== null) writeFileSync(file, item.file);
      const run = spawnSync('node', [edit, 'page.tsx'], { cwd: dir, input: item.input, encoding: 'utf8' });
      assert.equal(run.status, item.exit);
      assert.equal(run.stdout.trimEnd(), item.stdout);
      assert.equal(run.stderr.trimEnd(), item.stderr);
      assert.equal(existsSync(file) ? readFileSync(file, 'utf8') : null, item.result);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('edit runs when its path goes through a symlink', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'studio-edit-link-'));
  try {
    const link = path.join(dir, 'edit.mjs');
    symlinkSync(edit, link);
    const run = spawnSync('node', [link], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /^edit: give one file to change\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importing edit runs nothing', () => {
  const run = spawnSync('node', ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(edit).href)}); console.log(process.exitCode ?? 'unset')`], { encoding: 'utf8' });
  assert.equal(run.stdout.trim(), 'unset');
  assert.equal(run.stderr, '');
});
