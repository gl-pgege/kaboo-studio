#!/usr/bin/env node
// `studio` inside a design's sandbox: sends the command to the studio engine, which runs it as the shell command
// it was called from (same design, caller and approvals), prints the answer and exits with its code. So studio
// commands work like any program: in pipes, with || and &&, in loops and scripts, after heredocs.
// KABOO_STUDIO_URL and KABOO_STUDIO_TOKEN are set by the engine for the one command it is running.
import http from 'node:http';
import https from 'node:https';

const url = process.env.KABOO_STUDIO_URL;
const token = process.env.KABOO_STUDIO_TOKEN;
if (!url || !token) {
  process.stderr.write('studio: studio commands only work inside a command the studio runs (no KABOO_STUDIO_URL / KABOO_STUDIO_TOKEN)\n');
  process.exit(127);
}

const target = new URL('/_studio/sandbox/command', url.endsWith('/') ? url : `${url}/`);
const body = JSON.stringify({ args: process.argv.slice(2) });
const request = (target.protocol === 'https:' ? https : http).request(
  target,
  { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${token}` } },
  response => {
    let text = '';
    response.setEncoding('utf8');
    response.on('data', chunk => (text += chunk));
    response.on('end', () => {
      let answer;
      try {
        answer = JSON.parse(text);
      } catch {
        answer = null;
      }
      if (response.statusCode === 200 && answer && typeof answer.text === 'string') {
        process.stdout.write(answer.text.endsWith('\n') ? answer.text : `${answer.text}\n`);
        process.exit(Number.isInteger(answer.exitCode) ? answer.exitCode : 0);
      }
      process.stderr.write(`studio: the studio answered ${response.statusCode}: ${(answer?.message ?? text).toString().slice(0, 500)}\n`);
      process.exit(1);
    });
  },
);
request.on('error', error => {
  process.stderr.write(`studio: couldn't reach the studio (${error.message})\n`);
  process.exit(1);
});
request.end(body);
