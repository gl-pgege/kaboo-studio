import { Body, Controller, HttpCode, Logger, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { DraftService } from '../drafts/draft.service';
import { WritersService } from '../drafts/writers.service';
import { metrics } from '../scaling/metrics';
import { SandboxCalls } from './sandbox-calls';
import { StudioCommands, UsageError } from './studio-commands';

/** Commands that only read: no need to save the running command's changes first. */
const READ_ONLY = new Set(['help', 'versions', 'bg-status']);

/**
 * The `studio` program inside a sandbox calls this while a shell command runs. It works as that command: same
 * design, same caller (so the same permissions, approvals and activity log), inside the command's change lock,
 * after saving what the command has changed so far.
 */
@Controller('_studio/sandbox')
export class SandboxController {
  private readonly logger = new Logger(SandboxController.name);

  constructor(
    private readonly calls: SandboxCalls,
    private readonly writers: WritersService,
    private readonly drafts: DraftService,
    private readonly studio: StudioCommands,
  ) {}

  @Post('command')
  @HttpCode(200)
  async command(@Req() request: Request, @Body() body: { args?: unknown }): Promise<{ text: string; exitCode: number }> {
    const token = (request.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const call = await this.calls.get(token);
    if (!call) throw new UnauthorizedException('This studio token is not valid: studio commands only work inside a command the studio is running.');
    const args = Array.isArray(body?.args) ? body.args.map(String) : [];
    const { caller } = call;
    try {
      return await this.writers.within(call.draftId, call.lockToken, async () => {
        if (!READ_ONLY.has(args[0] ?? 'help')) await this.drafts.checkpoint(caller.designId, caller.store, caller.actor);
        const answer = await metrics.time('studio-command', () => this.studio.run(caller, args));
        await this.calls.addImages(token, answer.images ?? []);
        return { text: answer.text, exitCode: answer.exitCode ?? 0 };
      });
    } catch (error) {
      if (error instanceof UsageError) return { text: error.message, exitCode: 2 };
      this.logger.warn(`studio ${args[0] ?? ''} from a sandbox failed: ${String(error)}`);
      return { text: `studio ${args[0] ?? ''} failed: ${(error as Error)?.message ?? String(error)}`, exitCode: 1 };
    }
  }
}
