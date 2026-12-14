import { type Boot, PreviewApp } from './app.ts';
import { type Hints, instrument } from './instrument.ts';
import { parsePreviewPath } from './resolve.ts';
import { PreviewToken, renewingFetch } from './token.ts';

function fatal(message: string) {
  const root = document.getElementById('studio-root')!;
  root.innerHTML = '';
  const box = document.createElement('main');
  box.style.cssText = 'font:15px/1.5 system-ui,sans-serif;max-width:36rem;margin:20vh auto;padding:0 24px;color:#111827';
  const title = document.createElement('h1');
  title.style.cssText = 'font-size:20px;margin:0 0 8px';
  title.textContent = 'This preview could not be opened';
  const detail = document.createElement('p');
  detail.style.color = '#4b5563';
  detail.textContent = message;
  box.append(title, detail);
  root.append(box);
}

function connect(api: (path: string) => string, app: PreviewApp, token: PreviewToken, opened = false) {
  const source = new EventSource(api('events'));
  const data = (event: Event) => (JSON.parse((event as MessageEvent).data) as { data: Record<string, unknown> }).data;
  source.addEventListener('open', () => {
    if (opened) void app.reload();
    opened = true;
  });
  // The browser retries a dropped stream by itself; a refused one (an expired token) closes for good, so it opens
  // again with a fresh token from the host.
  source.addEventListener('error', () => {
    if (source.readyState !== EventSource.CLOSED) return;
    void token.renew().then(fresh => {
      if (fresh) connect(api, app, token, true);
    });
  });
  source.addEventListener('update', event => void app.update(data(event) as never));
  source.addEventListener('compile-error', event => {
    const detail = data(event) as { tree: string; errors: Array<{ file: string; line: number | null; message: string }> };
    app.compileError(detail.tree, detail.errors);
  });
  source.addEventListener('session', event => app.bridge.post('session', data(event)));
}

async function main() {
  const place = parsePreviewPath(location.pathname);
  if (!place) return fatal('This address is not a preview. Open the preview from the studio.');
  const config: { preview?: { token: string } } = {};
  const token = new PreviewToken(place.token, fresh => {
    if (config.preview) config.preview.token = fresh;
  });
  const api = (path: string) => `/_studio/preview/${token.current}/${path}`;
  const response = await fetch(api('manifest'));
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    return fatal(body?.message ?? `The studio answered ${response.status}.`);
  }
  const boot = (await response.json()) as Boot;
  const brand = boot.brand ?? 'studio';
  const log = instrument(place.basename, typeof boot.config.assetOrigin === 'string' ? [boot.config.assetOrigin] : [], (boot.config.hints ?? {}) as Hints);
  window.fetch = renewingFetch(token, window.fetch.bind(window));
  Object.assign(config, boot.config, { preview: { token: place.token } });
  Object.assign(globalThis, {
    [`__${brand.toUpperCase()}__`]: config,
    process: { env: { NODE_ENV: 'production', STUDIO_BLOCKS: '1' } },
  });
  const app = new PreviewApp(api, place.basename, boot, log);
  token.attach(app.bridge);
  await app.start();
  if (boot.live) connect(api, app, token);
}

main().catch(error => fatal(error instanceof Error ? error.message : String(error)));
