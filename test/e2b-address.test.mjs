import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSandboxAddress } from '../dist/engine/workspaces/e2b.provider.js';

// E2B's proxy names the sandbox from headers only for localhost or an IP; any other hostname is read as
// <port>-<sandbox>.<domain> and every request is refused (dev's internal load balancer name was).
test('a tunnel address on localhost or an IP is accepted', () => {
  for (const url of [undefined, '', 'http://localhost:13002', 'http://127.0.0.1:3002', 'http://10.0.2.70:3002', 'http://[::1]:3002']) {
    assert.doesNotThrow(() => checkSandboxAddress(url), String(url));
  }
});

test('a hostname is refused before any sandbox is made, pointing to E2B_DOMAIN', () => {
  for (const url of ['http://endofs-LoadB-qWVINm26mPP8-62753e5da402d236.elb.us-east-1.amazonaws.com:3002', 'https://sandboxes.dev.example.com']) {
    assert.throws(() => checkSandboxAddress(url), /E2B_DOMAIN/, url);
  }
});
