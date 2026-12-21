import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Design, Draft, Session } from '../../generated/prisma/client';
import { SiteDirectory } from '../ports';
import { config } from '../config';
import { WritersService } from '../drafts/writers.service';
import { PreviewChannel } from '../preview/preview-channel.service';
import { PrismaService } from '../prisma/prisma.service';
import { SessionAdmission } from '../scaling/admission';
import { metrics } from '../scaling/metrics';
import { sha256 } from '../versions/tree';
import { VersionStore } from '../versions/version-store.service';
import { ToolchainService } from './toolchain.service';
import { type CommandResult, type Workspace, type WorkspaceFile, WorkspaceGoneError, WorkspaceProvider, envFile } from './workspace';

export interface OpenSession {
  id: string;
  draftId: string | null;
  store: string;
  workspace: Workspace;
}

const TOUCH_EVERY_MS = 30_000;

/**
 * The workspace handed out for a draft or a store's renders. When the provider says it has ended (AgentCore stopped or
 * reclaimed it, or it outlived its session), the call never ran there: a fresh workspace is opened through `reopen`
 * and the call runs once more in it. Callers holding the session, and the cached session itself, move to the new one,
 * so an ended workspace can't be handed out again.
 */
class HealingWorkspace implements Workspace {
  private healing?: Promise<Workspace>;

  constructor(
    private inner: Workspace,
    private readonly reopen: (gone: Workspace) => Promise<Workspace>,
  ) {}

  get provider() {
    return this.inner.provider;
  }

  get id() {
    return this.inner.id;
  }

  private async call<T>(work: (workspace: Workspace) => Promise<T>): Promise<T> {
    const current = this.inner;
    try {
      return await work(current);
    } catch (error) {
      if (!(error instanceof WorkspaceGoneError)) throw error;
      if (this.inner === current) {
        // Calls failing together share one replacement.
        this.healing ??= this.reopen(current)
          .then(next => (this.inner = next))
          .finally(() => (this.healing = undefined));
        await this.healing;
      }
      return work(this.inner);
    }
  }

  exec(command: string, timeoutMs?: number): Promise<CommandResult> {
    return this.call(workspace => workspace.exec(command, timeoutMs));
  }

  background(command: string): Promise<void> {
    return this.call(workspace => workspace.background(command));
  }

  write(files: WorkspaceFile[]): Promise<void> {
    return this.call(workspace => workspace.write(files));
  }

  read(paths: string[]): Promise<Map<string, Buffer>> {
    return this.call(workspace => workspace.read(paths));
  }

  extract(archive: { url: string | null; localPath: string | null; bytes: () => Promise<Buffer> }): Promise<void> {
    return this.call(workspace => workspace.extract(archive));
  }

  upload(file: string, target: { url: string | null; localPath: string | null }): Promise<void> {
    return this.call(workspace => workspace.upload(file, target));
  }

  alive(): Promise<boolean> {
    return this.inner.alive();
  }

  stop(): Promise<void> {
    return this.inner.stop();
  }
}

@Injectable()
export class WorkspaceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkspaceService.name);
  private readonly open = new Map<string, Promise<OpenSession>>();
  private readonly touched = new Map<string, number>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: WorkspaceProvider,
    private readonly versions: VersionStore,
    private readonly toolchain: ToolchainService,
    private readonly sites: SiteDirectory,
    private readonly admission: SessionAdmission,
    private readonly writers: WritersService,
    private readonly channel: PreviewChannel,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.stopIdle().catch(error => this.logger.warn(`Stopping idle sessions failed: ${String(error)}`)), 60_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  forDraft(design: Design, draft: Draft): Promise<OpenSession> {
    let pending = this.open.get(draft.id);
    if (!pending) {
      pending = this.resolve(design, draft)
        .then(session => this.healing(session, () => this.reopenDraft(draft.id)))
        .catch(error => {
          this.open.delete(draft.id);
          throw error;
        });
      this.open.set(draft.id, pending);
    }
    return pending;
  }

  async touch(session: OpenSession): Promise<void> {
    const now = Date.now();
    if (now - (this.touched.get(session.id) ?? 0) < TOUCH_EVERY_MS) return;
    this.touched.set(session.id, now);
    await this.prisma.session.update({ where: { id: session.id }, data: { lastUsedAt: new Date() } });
  }

  async discard(draftId: string): Promise<void> {
    this.open.delete(draftId);
    const sessions = await this.prisma.session.findMany({ where: { draftId, status: { in: ['starting', 'ready'] } } });
    await Promise.all(sessions.map(session => this.stopSession(session)));
  }

  async active(store: string): Promise<number> {
    return this.prisma.session.count({ where: { store, status: { in: ['starting', 'ready'] } } });
  }

  async stopIdle(): Promise<void> {
    const idle = await this.prisma.session.findMany({ where: { status: { in: ['starting', 'ready'] }, lastUsedAt: { lt: new Date(Date.now() - config.sessionIdleMs) } } });
    await Promise.all(idle.map(session => this.stopSession(session)));
  }

  renderSession(store: string): Promise<OpenSession> {
    const key = `render:${store}`;
    let pending = this.open.get(key);
    if (!pending) {
      pending = this.writers
        .lock(
          `studio:session:${key}`,
          async () => this.healing(await this.openRender(store), () => this.openRender(store)),
          config.sessionWaitMs + 5 * 60_000,
        )
        .catch(error => {
          this.open.delete(key);
          throw error;
        });
      this.open.set(key, pending);
    }
    return pending;
  }

  private async openRender(store: string): Promise<OpenSession> {
    const existing = await this.prisma.session.findFirst({ where: { store, purpose: 'render', status: 'ready', provider: this.provider.name }, orderBy: { startedAt: 'desc' } });
    if (existing) {
      const workspace = this.provider.attach(existing.externalId);
      if (await workspace.alive()) return { id: existing.id, draftId: null, store, workspace };
      await this.markStopped(existing.id);
    }
    return this.startBuild(store, 'render');
  }

  /** Wraps a session's workspace so an ended one is replaced on first use (HealingWorkspace). */
  private healing(session: OpenSession, reopen: () => Promise<OpenSession>): OpenSession {
    const healed: OpenSession = { ...session };
    healed.workspace = new HealingWorkspace(session.workspace, async gone => {
      this.logger.warn(`The ${this.provider.name} workspace ${gone.id} (session ${healed.id}) has ended; opening a fresh one`);
      metrics.count('WorkspacesReplaced');
      this.touched.delete(healed.id);
      await this.markEnded(healed.id);
      const next = await reopen();
      healed.id = next.id;
      return next.workspace;
    });
    return healed;
  }

  /** A fresh workspace for the draft as it is now, after its last one ended. */
  private async reopenDraft(draftId: string): Promise<OpenSession> {
    const { design, ...draft } = await this.prisma.draft.findUniqueOrThrow({ where: { id: draftId }, include: { design: true } });
    return this.resolve(design, draft);
  }

  freshSession(store: string, purpose: 'deploy'): Promise<OpenSession> {
    return this.startBuild(store, purpose);
  }

  async prepare(session: OpenSession, store: string, tree: string, env: string): Promise<void> {
    const files = await this.versions.files(store, tree);
    const lockfile = files.get('package-lock.json') ?? null;
    const marker = lockfile ? sha256(lockfile) : 'none';
    await session.workspace.exec('find . -mindepth 1 -maxdepth 1 ! -name node_modules ! -name .studio -exec rm -rf {} + && mkdir -p .studio/state');
    await session.workspace.write([
      ...[...files].map(([file, bytes]) => ({ path: file, bytes })),
      ...(await this.toolchain.files()),
      { path: '.studio/state/env.sh', bytes: Buffer.from(`${env}\nNODE_OPTIONS="--max-old-space-size=${config.buildMemoryMb}"\n`) },
    ]);
    const installed = (await session.workspace.exec('cat .studio/state/lockfile.sha 2>/dev/null; true')).stdout.trim();
    if (installed !== marker) {
      await session.workspace.exec('rm -rf node_modules .studio/state/lockfile.sha', 120_000);
      await this.toolchain.install(session.workspace, lockfile);
      await session.workspace.exec(`echo ${marker} > .studio/state/lockfile.sha`);
    }
    await this.touch(session);
  }

  async stopFresh(session: OpenSession): Promise<void> {
    await session.workspace.stop().catch(() => undefined);
    await this.markStopped(session.id);
  }

  async has(draftId: string): Promise<boolean> {
    return (await this.prisma.session.count({ where: { draftId, status: 'ready', provider: this.provider.name } })) > 0;
  }

  private resolve(design: Design, draft: Draft): Promise<OpenSession> {
    return this.writers.lock(
      `studio:session:${draft.id}`,
      async () => {
        const existing = await this.prisma.session.findFirst({ where: { draftId: draft.id, status: 'ready', provider: this.provider.name }, orderBy: { startedAt: 'desc' } });
        if (existing) {
          const workspace = this.provider.attach(existing.externalId);
          if (await workspace.alive()) {
            // A sandbox can outlive an engine release (E2B keeps them paused for a day): give it this release's scripts.
            await workspace.write(await this.toolchain.scripts());
            return { id: existing.id, draftId: draft.id, store: design.store, workspace };
          }
          await this.markStopped(existing.id);
        }
        return this.start(design, draft);
      },
      config.sessionWaitMs + 5 * 60_000,
    );
  }

  private async start(design: Design, draft: Draft): Promise<OpenSession> {
    if (design.status === 'archived') throw new BadRequestException('This design is archived. Unarchive it to work on it.');
    await this.makeRoom(design.store);
    await this.admission.admit('sandbox', design.id);
    const record = await this.prisma.session.create({ data: { draftId: draft.id, store: design.store, provider: this.provider.name, externalId: '' } });
    let workspace: Workspace | undefined;
    try {
      const started = Date.now();
      workspace = await this.provider.start(`studio-${design.store}`);
      await this.prisma.session.update({ where: { id: record.id }, data: { externalId: workspace.id } });
      const [files, tree, env] = await Promise.all([
        this.versions.files(design.store, draft.tree),
        this.versions.tree(design.store, draft.tree),
        this.sites.buildEnv(design.store, design.id).then(envFile, error => {
          this.logger.warn(`No store settings for the session: ${String(error)}`);
          return '';
        }),
      ]);
      await workspace.write([
        ...[...files].map(([file, bytes]) => ({ path: file, bytes })),
        ...(await this.toolchain.files()),
        { path: '.studio/state/known.json', bytes: Buffer.from(JSON.stringify({ tree: draft.tree, files: tree })) },
        { path: '.studio/state/env.sh', bytes: Buffer.from(`${env}\nNODE_OPTIONS="--max-old-space-size=${config.buildMemoryMb}"\n`) },
      ]);
      const source = await this.toolchain.install(workspace, files.get('package-lock.json') ?? null);
      await this.toolchain.startDaemons(workspace);
      const readied = await this.prisma.session.updateMany({ where: { id: record.id, status: 'starting' }, data: { status: 'ready', lastUsedAt: new Date() } });
      if (!readied.count) throw new Error('The session was stopped while it started, because the design was archived or another design needed the room.');
      metrics.stage('session-start', Date.now() - started);
      await this.channel.publishSession(design.id, 'ready').catch(() => undefined);
      this.logger.log(`Started a ${this.provider.name} session for design ${design.id} in ${Date.now() - started} ms (packages from ${source})`);
      return { id: record.id, draftId: draft.id, store: design.store, workspace };
    } catch (error) {
      await workspace?.stop();
      await this.markStopped(record.id);
      throw error;
    }
  }

  private async startBuild(store: string, purpose: 'deploy' | 'render'): Promise<OpenSession> {
    await this.admission.admit('sandbox', null);
    const record = await this.prisma.session.create({ data: { store, purpose, provider: this.provider.name, externalId: '' } });
    let workspace: Workspace | undefined;
    try {
      const started = Date.now();
      workspace = await this.provider.start(`studio-${store}-${purpose}`);
      await this.prisma.session.update({ where: { id: record.id }, data: { externalId: workspace.id, status: 'ready', lastUsedAt: new Date() } });
      metrics.stage(`${purpose}-session-start`, Date.now() - started);
      return { id: record.id, draftId: null, store, workspace };
    } catch (error) {
      await workspace?.stop();
      await this.markStopped(record.id);
      throw error;
    }
  }

  private async makeRoom(store: string): Promise<void> {
    const active = await this.prisma.session.findMany({ where: { store, purpose: 'edit', status: { in: ['starting', 'ready'] } }, orderBy: { lastUsedAt: 'asc' } });
    for (const session of active.slice(0, Math.max(0, active.length - config.sessionsPerStore + 1))) await this.stopSession(session);
  }

  private async stopSession(session: Session): Promise<void> {
    // Stopped in the database first: a request arriving while the workspace stops must not find the session ready and
    // cache it again (it would then be handed out after the provider ended it).
    await this.markEnded(session.id);
    this.open.delete(session.draftId ?? `render:${session.store}`);
    this.touched.delete(session.id);
    if (session.externalId && session.provider === this.provider.name) await this.provider.attach(session.externalId).stop();
  }

  /** Marks a session stopped unless it already is (another task may have stopped it). */
  private async markEnded(id: string): Promise<void> {
    await this.prisma.session.updateMany({ where: { id, status: { in: ['starting', 'ready'] } }, data: { status: 'stopped', stoppedAt: new Date() } });
  }

  private async markStopped(id: string): Promise<void> {
    await this.prisma.session.update({ where: { id }, data: { status: 'stopped', stoppedAt: new Date() } });
  }
}
