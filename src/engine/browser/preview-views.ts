import { BadRequestException, Injectable } from '@nestjs/common';
import type { Request } from 'playwright-core';
import { DesignService } from '../designs/design.service';
import { imageOf, type StudioImage } from '../graph/images';
import { CheckPack, type CheckOutcome, SiteDirectory } from '../ports';
import { PreviewTokens } from '../preview/preview-tokens';
import { withoutTokens } from '../terminal/output';
import { VersionStore } from '../versions/version-store.service';
import { BrowserSessions } from './browser-sessions.service';
import { type AuditDevice, loadForAudit, type PageAudit, prepare } from './page-audit';
import { MAX_SHOT_HEIGHT, PageInspector } from './page-inspector';
import { captureOutline, formatOutline } from './page-outline';

export type PreviewDevice = 'phone' | 'desktop';

export interface HealthRender {
  tree: string;
  errors: string[];
  faults: string[];
  outcomes: CheckOutcome[];
  image: StudioImage | null;
}

export interface HealthAnswer {
  render: HealthRender | null;
  loading: string[];
  failed: string[];
}

interface Render {
  tree: string;
  drawn: boolean;
  pending: Map<Request, { query: string; at: number }>;
  failed: string[];
  result: HealthRender | null;
  used: boolean;
  superseded: boolean;
  stop: () => Promise<void>;
  watchers: Set<() => void>;
}

const AUDIT_DEVICE: Record<PreviewDevice, AuditDevice> = { phone: 'mobile', desktop: 'desktop' };
const MAX_OUTLINE_LINES = 400;
const MAX_RENDERS = 50;
const DRAWN_MS = 45_000;
const DATA_MS = 15 * 60_000;

function reasonOf(body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed?.message === 'string') return parsed.message.slice(0, 300);
  } catch {}
  return body.trim().slice(0, 300) || 'no reason given';
}

function loadingOf(render: Render): string[] {
  const now = Date.now();
  return [...new Set([...render.pending.values()].map(({ query, at }) => `${query} (${Math.max(1, Math.round((now - at) / 1000))} s)`))];
}

@Injectable()
export class PreviewViews {
  private readonly renders = new Map<string, Render>();

  constructor(
    private readonly designs: DesignService,
    private readonly versions: VersionStore,
    private readonly tokens: PreviewTokens,
    private readonly browsers: BrowserSessions,
    private readonly inspector: PageInspector,
    private readonly checkPack: CheckPack,
    private readonly sites: SiteDirectory,
  ) {}

  async shot(store: string, design: string, version: number | null, path: string | null, device: PreviewDevice, fullPage: boolean): Promise<StudioImage> {
    const { url } = await this.link(store, design, version, path);
    const { jpeg, notes } = await this.browsers.withFreshContext(store, null, device, async context => {
      const page = await prepare(context, AUDIT_DEVICE[device], false);
      const { unsettled } = await loadForAudit(page, new URL(url));
      const { jpeg, stable } = await this.inspector.stableScreenshot(page, fullPage);
      const total = fullPage ? await page.evaluate(() => document.documentElement.scrollHeight) : 0;
      return {
        jpeg,
        notes: [
          ...unsettled,
          ...(stable ? [] : ['The page kept changing, so the picture may catch it mid-change.']),
          ...(total > MAX_SHOT_HEIGHT ? [`The page is ${total} px tall; the screenshot shows the top ${MAX_SHOT_HEIGHT} px.`] : []),
        ],
      };
    });
    return imageOf(jpeg, notes.map(withoutTokens));
  }

  async outline(store: string, design: string, version: number | null, path: string | null, device: PreviewDevice): Promise<string> {
    const { url, basename } = await this.link(store, design, version, path);
    const { outline, unsettled } = await this.browsers.withFreshContext(store, null, device, async context => {
      const page = await prepare(context, AUDIT_DEVICE[device], false);
      const { unsettled } = await loadForAudit(page, new URL(url));
      return { outline: await captureOutline(page, basename), unsettled };
    });
    const lines = [...unsettled.map(withoutTokens), ...formatOutline(outline, device).split('\n')];
    return lines.length > MAX_OUTLINE_LINES ? `${lines.slice(0, MAX_OUTLINE_LINES).join('\n')}\n… ${lines.length - MAX_OUTLINE_LINES} more lines` : lines.join('\n');
  }

  async audit(store: string, design: string, version: number | null, path: string | null, devices: PreviewDevice[]): Promise<PageAudit> {
    const { url } = await this.link(store, design, version, path);
    return this.inspector.audit(url, devices.map(device => AUDIT_DEVICE[device]), store, null);
  }

  prepareHealth(store: string, design: string, tree: string): void {
    this.renderOf(store, design, tree);
  }

  health(store: string, design: string, tree: string): Promise<HealthAnswer> {
    const render = this.renderOf(store, design, tree);
    return new Promise(resolve => {
      const answer = () => {
        if (render.superseded) resolve(this.health(store, design, this.renders.get(`${store}/${design}`)?.tree ?? tree));
        else if (render.result) {
          render.used = true;
          resolve({ render: render.result, loading: [], failed: [] });
        } else if (render.drawn && render.pending.size) resolve({ render: null, loading: loadingOf(render), failed: [...render.failed] });
        else return;
        render.watchers.delete(answer);
      };
      render.watchers.add(answer);
      answer();
    });
  }

  private renderOf(store: string, design: string, tree: string): Render {
    const key = `${store}/${design}`;
    const current = this.renders.get(key);
    if (current?.tree === tree && !current.used) return current;
    const render: Render = { tree, drawn: false, pending: new Map(), failed: [], result: null, used: false, superseded: false, stop: () => Promise.resolve(), watchers: new Set() };
    this.renders.delete(key);
    this.renders.set(key, render);
    if (this.renders.size > MAX_RENDERS) this.renders.delete(this.renders.keys().next().value!);
    if (current) {
      current.superseded = true;
      if (!current.result) void current.stop().catch(() => undefined);
      [...current.watchers].forEach(watch => watch());
    }
    const changed = () => [...render.watchers].forEach(watch => watch());
    void this.draw(store, design, render, changed)
      .catch((error: unknown) => ({
        tree,
        errors: [],
        faults: [`The page couldn't be drawn: ${withoutTokens(error instanceof Error ? error.message : String(error)).split('\n')[0]}`],
        outcomes: [],
        image: null,
      }))
      .then(result => {
        render.result = result;
        changed();
      });
    return render;
  }

  private async draw(store: string, design: string, render: Render, changed: () => void): Promise<HealthRender> {
    const { url } = await this.link(store, design, null, '/', render.tree);
    const hints = (await this.sites.previewConfig(store, design)).hints as { api?: { path?: string } } | undefined;
    const api = hints?.api?.path ?? null;
    return this.browsers.withFreshContext(store, null, 'desktop', async context => {
      render.stop = () => context.close();
      if (render.superseded) throw new Error('A newer change replaced this render');
      const page = await prepare(context, AUDIT_DEVICE.desktop, false);
      const thrown = new Set<string>();
      page.on('pageerror', error => thrown.add(error.message.slice(0, 500)));
      if (api) {
        const queryOf = (request: Request) => {
          const path = new URL(request.url()).pathname;
          return path.includes(api) ? decodeURIComponent(path.slice(path.lastIndexOf('/') + 1)) : null;
        };
        page.on('request', request => {
          const query = queryOf(request);
          if (!query) return;
          render.pending.set(request, { query, at: Date.now() });
          changed();
        });
        page.on('requestfinished', request => {
          const entry = render.pending.get(request);
          if (!entry) return;
          void request
            .response()
            .then(async response => {
              if (response && response.status() >= 400) render.failed.push(`Query ${entry.query} failed (${response.status()}): ${reasonOf(await response.text().catch(() => ''))}`);
            })
            .catch(() => undefined)
            .finally(() => {
              render.pending.delete(request);
              changed();
            });
        });
        page.on('requestfailed', request => {
          const entry = render.pending.get(request);
          if (!entry) return;
          render.failed.push(`Query ${entry.query} could not be fetched: ${request.failure()?.errorText ?? 'no reason given'}`);
          render.pending.delete(request);
          changed();
        });
      }
      await page.goto(url, { waitUntil: 'load', timeout: DRAWN_MS });
      await page.waitForFunction(() => Boolean(document.querySelector('#studio-root')?.childElementCount), null, { timeout: DRAWN_MS, polling: 100 });
      render.drawn = true;
      changed();
      await page.waitForFunction(
        () =>
          (window as unknown as { __studio?: { pending: number } }).__studio?.pending === 0 && !document.querySelector('[aria-busy="true"]'),
        null,
        { timeout: DATA_MS, polling: 100 },
      );
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(null)))));
      const log = await page.evaluate(() => {
        const studio = (window as unknown as { __studio?: { last?: { errors: string[]; faults: string[] } | null; take?: () => { errors: string[]; failed: string[]; thrown?: string[] } } }).__studio;
        return { last: studio?.last ?? null, later: studio?.take?.() ?? { errors: [], failed: [], thrown: [] } };
      });
      const errors = [...new Set([...(log.last?.errors ?? []), ...(log.later.thrown ?? []), ...thrown].map(withoutTokens))];
      const logged = log.later.errors.filter(message => !errors.some(error => error.includes(message) || message.includes(error)));
      const faults = [...new Set([...(log.last?.faults ?? []), ...log.later.failed, ...logged.map(message => `Console error: ${message}`)].map(withoutTokens))];
      const outcomes = await this.checkPack.run(page, url).catch((error: unknown) => [
        { check: 'checks', ok: false, detail: `The page's checks couldn't run: ${error instanceof Error ? error.message : String(error)}` },
      ]);
      const { jpeg, stable } = await this.inspector.stableScreenshot(page, true);
      const total = await page.evaluate(() => document.documentElement.scrollHeight);
      const notes = [
        ...(stable ? [] : ['The page kept changing, so the picture may catch it mid-change.']),
        ...(total > MAX_SHOT_HEIGHT ? [`The page is ${total} px tall; the screenshot shows the top ${MAX_SHOT_HEIGHT} px.`] : []),
      ];
      return { tree: render.tree, errors: errors.slice(0, 10), faults: faults.slice(0, 12), outcomes, image: imageOf(jpeg, notes) };
    });
  }

  private async link(store: string, design: string, version: number | null, path: string | null, tree: string | null = null): Promise<{ url: string; basename: string }> {
    await this.designs.get(design, store);
    if (path && !path.startsWith('/')) throw new BadRequestException('A preview path starts with /');
    const row = version ? await this.versions.version(design, version) : null;
    if (version && !row) throw new BadRequestException(`There is no version ${version} of this design.`);
    const { token } = this.tokens.sign({ design, store, tree: row?.tree ?? tree, agent: true }, 600);
    return { url: this.tokens.url(design, token, path ?? '/'), basename: new URL(this.tokens.url(design, token, '/')).pathname.replace(/\/$/, '') };
  }
}
