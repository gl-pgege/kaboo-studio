import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Logger } from '@nestjs/common';
import { NotFoundError, Sandbox, SandboxNotFoundError } from 'e2b';
import { isIP } from 'node:net';
import { config } from '../config';
import { SandboxError } from '../drafts/sync-result';
import { type CommandResult, parseReadOutput, READ_SCRIPT, shellQuote, type Workspace, type WorkspaceFile, WorkspaceGoneError, WorkspaceProvider } from './workspace';

const ROOT = '/workspace/design';
/** The hosts a new sandbox may reach, as one comparable string. */
const allowed = () => [...config.e2bAllowOut].sort().join(',');
/** How often a busy workspace pushes its pause deadline back (one API call). */
const EXTEND_EVERY_MS = 30_000;

/**
 * Whether the sandbox itself has ended, asked of E2B rather than read from the error: a missing file inside a live
 * sandbox is also a NotFoundError, and treating it as an ended sandbox would replace a working one.
 */
async function ended(id: string, error: unknown): Promise<boolean> {
  if (error instanceof SandboxNotFoundError) return true;
  if (!(error instanceof NotFoundError) && !/sandbox|connect|ECONNRESET|socket|502|503/i.test(String((error as Error)?.message ?? error))) return false;
  try {
    const info = await Sandbox.getInfo(id);
    return info.state !== 'running' && info.state !== 'paused';
  } catch (lookup) {
    return lookup instanceof SandboxNotFoundError || lookup instanceof NotFoundError;
  }
}

/**
 * A design's sandbox on E2B (self-hosted Firecracker microVMs). An idle sandbox is paused with its memory rather than
 * stopped (lifecycle onTimeout: pause, autoResume), so the type checker, the lint daemon and node_modules survive, and
 * the next call resumes it in about 0.3 s. Network: nothing but the package registry.
 */
class E2BWorkspace implements Workspace {
  readonly provider = 'e2b';
  private connected?: Promise<Sandbox>;
  private extended = 0;

  constructor(readonly id: string, sandbox?: Sandbox) {
    if (sandbox) {
      this.connected = Promise.resolve(sandbox);
      this.extended = Date.now();
    }
  }

  /** The sandbox, resumed if it was paused, with its pause deadline pushed back while it's in use. */
  private async sandbox(): Promise<Sandbox> {
    this.connected ??= Sandbox.connect(this.id, { timeoutMs: config.e2bIdleMs }).catch(async error => {
      this.connected = undefined;
      throw (await ended(this.id, error)) ? new WorkspaceGoneError(this.id, error) : error;
    });
    const sandbox = await this.connected;
    if (Date.now() - this.extended > EXTEND_EVERY_MS) {
      this.extended = Date.now();
      await sandbox.setTimeout(config.e2bIdleMs).catch(async error => {
        if (await ended(this.id, error)) {
          this.connected = undefined;
          throw new WorkspaceGoneError(this.id, error);
        }
      });
    }
    return sandbox;
  }

  private async call<T>(work: (sandbox: Sandbox) => Promise<T>): Promise<T> {
    const sandbox = await this.sandbox();
    try {
      return await work(sandbox);
    } catch (error) {
      if (await ended(this.id, error)) {
        this.connected = undefined;
        throw new WorkspaceGoneError(this.id, error);
      }
      throw error;
    }
  }

  exec(command: string, timeoutMs = 15 * 60_000): Promise<CommandResult> {
    return this.call(async sandbox => {
      try {
        // The command travels as one process argument, which Linux caps at 128 KB; a long one (a restore carries the
        // whole design) goes in as a script file instead.
        let line = `bash -s <<'__KABOO_EOF__'\n${command}\n__KABOO_EOF__`;
        if (Buffer.byteLength(command) > 64 * 1024) {
          const script = `/tmp/kaboo-${randomUUID()}.sh`;
          await sandbox.files.write(script, command);
          line = `bash ${script}; code=$?; rm -f ${script}; exit $code`;
        }
        const result = await sandbox.commands.run(line, { cwd: ROOT, timeoutMs, requestTimeoutMs: timeoutMs + 30_000 });
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
      } catch (error) {
        // A non-zero exit is a result, not an error.
        const failed = error as { stdout?: string; stderr?: string; exitCode?: number };
        if (typeof failed?.exitCode === 'number') return { stdout: failed.stdout ?? '', stderr: failed.stderr ?? '', exitCode: failed.exitCode };
        if (await ended(sandbox.sandboxId, error)) throw error;
        return { stdout: '', stderr: String((error as Error)?.message ?? error), exitCode: 124 };
      }
    });
  }

  async background(command: string): Promise<void> {
    await this.call(sandbox => sandbox.commands.run(`bash -lc ${shellQuote(command)}`, { cwd: ROOT, background: true }));
  }

  async write(files: WorkspaceFile[]): Promise<void> {
    if (!files.length) return;
    for (const file of files) {
      const target = path.posix.resolve(ROOT, file.path);
      if (!target.startsWith(`${ROOT}/`)) throw new Error(`outside ${file.path}`);
    }
    await this.call(sandbox =>
      sandbox.files.write(
        files.map(file => ({
          path: path.posix.resolve(ROOT, file.path),
          data: file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + file.bytes.byteLength) as ArrayBuffer,
        })),
      ),
    );
  }

  async read(paths: string[]): Promise<Map<string, Buffer>> {
    const result = await this.exec(`node -e ${shellQuote(READ_SCRIPT)} ${shellQuote(JSON.stringify(paths))}`, 120_000);
    return parseReadOutput(result.stdout);
  }

  async extract(archive: { url: string | null; localPath: string | null; bytes: () => Promise<Buffer> }): Promise<void> {
    if (archive.url && !archive.localPath) {
      const fetched = await this.exec(`curl -sSf -o /tmp/studio-archive.tgz ${shellQuote(archive.url)}`, 300_000);
      if (fetched.exitCode !== 0) throw new Error(`Downloading the archive failed: ${fetched.stderr.slice(0, 500)}`);
    } else {
      const bytes = archive.localPath ? await readFile(archive.localPath) : await archive.bytes();
      await this.call(sandbox => sandbox.files.write('/tmp/studio-archive.tgz', bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer));
    }
    const result = await this.exec('tar -xzf /tmp/studio-archive.tgz -C . && rm -f /tmp/studio-archive.tgz', 300_000);
    if (result.exitCode !== 0) throw new Error(`Extracting the archive failed: ${result.stderr.slice(0, 500)}`);
  }

  async upload(file: string, target: { url: string | null; localPath: string | null }): Promise<void> {
    if (target.localPath) {
      const bytes = await this.call(sandbox => sandbox.files.read(path.posix.resolve(ROOT, file), { format: 'bytes' }));
      await mkdir(path.dirname(target.localPath), { recursive: true });
      await writeFile(target.localPath, bytes);
      return;
    }
    const result = await this.exec(`curl -sSf -X PUT --upload-file ${shellQuote(file)} ${shellQuote(target.url ?? '')}`, 600_000);
    if (result.exitCode !== 0) throw new Error(`Uploading ${file} failed: ${result.stderr.slice(0, 500)}`);
  }

  /**
   * Running or paused (a paused sandbox resumes on its next call, so it still counts), and made with today's
   * network rules: one that can't reach what the studio now gives its commands (a new registry or studio address)
   * is stopped, and the studio opens a fresh one, rebuilt from the draft's files.
   */
  async alive(): Promise<boolean> {
    try {
      const info = await Sandbox.getInfo(this.id);
      if (info.state !== 'running' && info.state !== 'paused') return false;
      if ((info.metadata?.allowOut ?? allowed()) !== allowed()) {
        await Sandbox.kill(this.id).catch(() => undefined);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async stop(): Promise<void> {
    this.connected = undefined;
    await Sandbox.kill(this.id).catch(() => undefined);
  }
}

/**
 * E2B_SANDBOX_URL sends every sandbox's traffic to one address and names the sandbox in headers, which E2B's proxy
 * reads only when the address is localhost or an IP (a tunnel on a laptop). Any other hostname is read as
 * <port>-<sandbox>.<domain> and refused, so every command would fail: a deployment gives E2B_DOMAIN instead (a
 * wildcard name and certificate per environment), and the studio refuses to start with the wrong one.
 */
export function checkSandboxAddress(sandboxUrl = process.env.E2B_SANDBOX_URL): void {
  if (!sandboxUrl) return;
  const host = new URL(sandboxUrl).hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || isIP(host)) return;
  throw new Error(`E2B_SANDBOX_URL (${sandboxUrl}) only works with localhost or an IP address; E2B's proxy refuses every request sent to ${host}. Set E2B_DOMAIN (sandboxes are reached at <port>-<sandbox>.<domain>) and leave E2B_SANDBOX_URL unset.`);
}

export class E2BProvider extends WorkspaceProvider {
  readonly name = 'e2b';
  private readonly logger = new Logger('E2BProvider');

  constructor() {
    super();
    checkSandboxAddress();
  }

  /**
   * A sandbox that was made but can't be reached is stopped at once (it would hold its memory until it timed out),
   * and the caller is told plainly: an agent can't fix the sandbox service, so it shouldn't keep retrying.
   */
  async start(label: string): Promise<Workspace> {
    const sandbox = await this.create(label);
    try {
      await sandbox.commands.run(`mkdir -p ${ROOT}`);
    } catch (error) {
      await Sandbox.kill(sandbox.sandboxId).catch(() => undefined);
      this.logger.error(`E2B made sandbox ${sandbox.sandboxId} for ${label} but couldn't reach it: ${String((error as Error)?.message ?? error)}`);
      throw new SandboxError("The design's sandbox couldn't be reached, so nothing ran. This is a problem with the studio's sandbox service, not with the design: stop and tell the person, rather than trying again.");
    }
    return new E2BWorkspace(sandbox.sandboxId, sandbox);
  }

  /**
   * A full machine (every running sandbox's memory taken) answers 503 "not enough capacity": idle sandboxes pause
   * within STUDIO_E2B_IDLE_MS and free theirs, so wait and try again rather than fail the person's command.
   */
  private async create(label: string): Promise<Sandbox> {
    const deadline = Date.now() + config.e2bCapacityWaitMs;
    for (let attempt = 0; ; attempt++) {
      try {
        return await Sandbox.create(config.e2bTemplate, {
          timeoutMs: config.e2bIdleMs,
          lifecycle: { onTimeout: 'pause', autoResume: true },
          // The network rules it was made with: a sandbox whose rules are out of date is replaced (see alive).
          metadata: { app: config.brandId, label, allowOut: allowed() },
          // Storefront sandboxes have no internet: only the package registry (and the studio, for `studio`).
          network: config.e2bAllowOut.length ? { denyOut: ['0.0.0.0/0'], allowOut: config.e2bAllowOut } : undefined,
        });
      } catch (error) {
        if (!/capacity/i.test(String((error as Error)?.message ?? error)) || Date.now() > deadline) throw error;
        if (await this.makeRoom()) continue;
        this.logger.warn(`E2B is full; waiting for room to start ${label} (attempt ${attempt + 1})`);
        await new Promise(resolve => setTimeout(resolve, Math.min(15_000, 2_000 * 2 ** attempt)));
      }
    }
  }

  /**
   * Pause this studio's least recently used running sandbox, if it has gone unused for at least 30 s: it keeps
   * its memory and files and resumes in about 0.3 s on its next command, and its memory goes to the new one. A
   * running sandbox's pause deadline moves on every use, so the earliest deadline is the one used longest ago.
   */
  private async makeRoom(): Promise<boolean> {
    try {
      const listing = Sandbox.list({ query: { state: ['running'], metadata: { app: config.brandId } }, limit: 100 });
      const running = [];
      while (listing.hasNext) running.push(...(await listing.nextItems()));
      const unusedSince = (info: { endAt: Date }) => new Date(info.endAt).getTime() - config.e2bIdleMs;
      const idlest = running.filter(info => Date.now() - unusedSince(info) >= 30_000).sort((a, b) => new Date(a.endAt).getTime() - new Date(b.endAt).getTime())[0];
      if (!idlest) return false;
      await Sandbox.pause(idlest.sandboxId);
      this.logger.log(`E2B was full: paused ${idlest.metadata?.label ?? idlest.sandboxId} (unused for ${Math.round((Date.now() - unusedSince(idlest)) / 1000)} s) to make room`);
      return true;
    } catch (error) {
      this.logger.warn(`Making room on E2B failed: ${String(error)}`);
      return false;
    }
  }

  attach(id: string): Workspace {
    return new E2BWorkspace(id);
  }
}
