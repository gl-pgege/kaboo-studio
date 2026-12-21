import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { createHash, randomBytes } from 'node:crypto';
import type { TerminalCaller } from '../ports';
import { config } from '../config';

/** What a `studio` command run inside a sandbox acts as: the shell command it runs within, and nothing more. */
export interface SandboxCall {
  caller: TerminalCaller;
  draftId: string;
  /** The change lock the shell command holds; the `studio` command works inside it. */
  lockToken: string;
}

const key = (token: string) => `studio:sandbox-call:${createHash('sha256').update(token).digest('hex')}`;

/**
 * Tokens for the `studio` program inside sandboxes. A shell command gets one while it runs, as an environment
 * variable: valid for that command's design and caller only, and gone when the command ends, so nothing left
 * in the sandbox can use it later. Kept in Redis, so any studio task can answer the call.
 */
@Injectable()
export class SandboxCalls implements OnModuleDestroy {
  private readonly redis = new Redis({ ...config.redis, maxRetriesPerRequest: 2 });

  async open(call: SandboxCall, ttlMs: number): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.redis.set(key(token), JSON.stringify(call), 'PX', ttlMs);
    return token;
  }

  async get(token: string): Promise<SandboxCall | null> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const value = await this.redis.get(key(token));
    return value ? (JSON.parse(value) as SandboxCall) : null;
  }

  /** Pictures a `studio` command inside the shell command took (screenshots), for the shell command's answer. */
  async addImages(token: string, images: Buffer[]): Promise<void> {
    if (!images.length) return;
    const list = `${key(token)}:images`;
    await this.redis.rpush(list, ...images.map(image => image.toString('base64')));
    await this.redis.pexpire(list, 30 * 60_000);
  }

  /** Ends the token and hands back the pictures taken under it. */
  async close(token: string): Promise<Buffer[]> {
    const list = `${key(token)}:images`;
    const [, [, images]] = (await this.redis.multi().del(key(token)).lrange(list, 0, -1).del(list).exec()) as [unknown, [unknown, string[]], unknown];
    return (images ?? []).map(image => Buffer.from(image, 'base64'));
  }

  async onModuleDestroy() {
    await this.redis.quit().catch(() => undefined);
  }
}
