import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { MAX_IMAGE_SIDE, PageInspector } from '../dist/engine/browser/page-inspector.js';
import { imageOf } from '../dist/engine/graph/images.js';

// Models refuse a picture with a side over 8000 px; a phone renders at 2 pixels per CSS pixel.
let browser;
let page;
const inspector = new PageInspector(null);

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
  await page.setContent('<meta name="viewport" content="width=device-width"><body style="margin:0"><main style="height:9000px;background:linear-gradient(#fff,#000)">Tall</main><p id="short">Short</p></body>');
});
after(() => browser?.close());

test('a whole-page shot of a tall page stays within the size a model accepts', async () => {
  const shot = imageOf(await inspector.screenshot(page, null, true));
  assert.ok(shot.height <= MAX_IMAGE_SIDE && shot.width <= MAX_IMAGE_SIDE, `${shot.width}×${shot.height}`);
  assert.equal(shot.width, 390);
});

test('a shot of a tall element does too, and a small one keeps the screen’s sharpness', async () => {
  const tall = imageOf(await inspector.screenshot(page, page.locator('main'), false));
  assert.ok(tall.height <= MAX_IMAGE_SIDE, `${tall.width}×${tall.height}`);
  const small = imageOf(await inspector.screenshot(page, page.locator('#short'), false));
  assert.equal(small.width, 780);
});
