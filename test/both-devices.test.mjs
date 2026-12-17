import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserCommands } from '../dist/engine/browser/browser-commands.js';

// The page itself is faked: each device answers with its name, so the test sees which screens were opened, in order.
function commands() {
  const opened = [];
  const browsers = {
    withAgentPage: async (_design, _draft, options) => {
      opened.push(options.device);
      return { text: `opened on ${options.device}`, images: [Buffer.from(options.device)], result: null };
    },
  };
  const designs = { get: async () => ({ design: { id: 'design-1' }, draft: { id: 'draft-1' } }) };
  const browser = new BrowserCommands(browsers, null, designs, null, null, null);
  return { browser, opened };
}

test('open with --phone --desktop looks at the page on both screens in one call', async () => {
  const { browser, opened } = commands();
  const answer = await browser.run({ designId: 'design-1', store: 'shop' }, 'open', ['/', '--phone', '--desktop', '--screenshot'], 'owner');
  assert.deepEqual(opened, ['phone', 'desktop']);
  assert.match(answer.text, /opened on phone[\s\S]*opened on desktop/);
  assert.deepEqual(answer.images.map(String), ['phone', 'desktop']);
  await browser.onModuleDestroy();
});

test('one device flag still opens just that screen', async () => {
  const { browser, opened } = commands();
  await browser.run({ designId: 'design-1', store: 'shop' }, 'open', ['/', '--desktop', '--screenshot'], 'owner');
  assert.deepEqual(opened, ['desktop']);
  await browser.onModuleDestroy();
});
