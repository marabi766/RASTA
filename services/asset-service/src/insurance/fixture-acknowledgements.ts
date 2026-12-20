import { constants } from 'node:fs';
import { lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { RastaError } from '@rasta/nest-common';
import { hashRequest } from '../asset/idempotency';
import type { FixtureAcknowledgementStore, FixtureReply } from './new-sale-issuance';

const maxReplies = 1024;
const maxBytes = 192 * 1024;
const writerRetries = 50;
const retryMs = 10;
const bindingSchema = z.string().regex(/^[0-9a-f]{64}$/);
const replySchema = z.strictObject({
  source: z.literal('FIXTURE'),
  binding: bindingSchema,
  reference: z.uuidv4(),
});
const snapshotSchema = z.strictObject({
  replies: z.array(replySchema).min(1).max(maxReplies),
  checksum: bindingSchema,
});

function unavailable(): RastaError {
  return RastaError.upstreamUnavailable('insurance-fixture');
}

// Opt in only with a dedicated, trusted private local directory. The checksum
// detects accidental damage or misplaced snapshots, not a malicious local writer.
// Refuse overflow: eviction could turn a retry into a second acknowledgement.
export class LocalFixtureAcknowledgements implements FixtureAcknowledgementStore {
  private readonly directory: string;
  private readonly snapshot: string;
  private readonly pending: string;

  constructor(
    directory: string,
    private readonly capacity = maxReplies,
  ) {
    if (!directory.trim() || !Number.isInteger(capacity) || capacity < 1 || capacity > maxReplies) {
      throw RastaError.validation([], 'Invalid fixture store configuration');
    }
    this.directory = resolve(directory);
    this.snapshot = join(this.directory, 'acknowledgements.json');
    this.pending = this.snapshot + '.pending';
  }

  async lookup(binding: string): Promise<FixtureReply | undefined> {
    if (!bindingSchema.safeParse(binding).success) return undefined;
    try {
      await this.checkDirectory();
      return (await this.read()).find((reply) => reply.binding === binding);
    } catch {
      throw unavailable();
    }
  }

  async recordIfAbsent(candidate: FixtureReply): Promise<FixtureReply> {
    const { data: reply } = replySchema.safeParse(candidate);
    if (!reply) throw RastaError.validation([], 'Invalid fixture acknowledgement');
    try {
      await this.checkDirectory();
      const writer = await this.acquire();
      let published = false;
      try {
        const existing = await this.stageIfAbsent(writer, reply);
        if (existing) return existing;
        // Only a complete snapshot becomes visible. Rename also releases the
        // exclusive writer slot. Never unlink it after a successor can own it.
        await rename(this.pending, this.snapshot);
        published = true;
        return Object.freeze(reply);
      } finally {
        if (!published) await unlink(this.pending);
      }
    } catch {
      throw unavailable();
    }
  }

  private async stageIfAbsent(
    writer: FileHandle,
    reply: FixtureReply,
  ): Promise<FixtureReply | undefined> {
    try {
      const replies = await this.read();
      const existing = replies.find((item) => item.binding === reply.binding);
      if (existing) return existing;
      if (replies.length >= this.capacity) throw unavailable();
      replies.push(reply);
      await writer.writeFile(this.encode(replies));
      await writer.sync();
      return undefined;
    } finally {
      await writer.close();
    }
  }

  private async checkDirectory(): Promise<void> {
    const directory = await lstat(this.directory);
    if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) throw unavailable();
  }

  // Never take over an abandoned pending file after a crash. Existing receipts
  // remain readable until the fixture owner can inspect the directory offline.
  private async acquire(): Promise<FileHandle> {
    for (let retry = 0; ; retry++) {
      try {
        return await open(this.pending, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || retry >= writerRetries) {
          throw error;
        }
        await sleep(retryMs);
      }
    }
  }

  private encode(replies: FixtureReply[]): string {
    const checksum = hashRequest({ snapshot: this.snapshot, replies });
    return JSON.stringify({ replies, checksum });
  }

  private async read(): Promise<FixtureReply[]> {
    let file: FileHandle;
    try {
      file = await open(
        this.snapshot,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes || (stat.mode & 0o077) !== 0) throw unavailable();
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== stat.size) throw unavailable();
      const raw = bytes.toString('utf8');
      const { replies } = snapshotSchema.parse(JSON.parse(raw));
      if (
        this.encode(replies) !== raw ||
        new Set(replies.map((reply) => reply.binding)).size !== replies.length
      ) {
        throw unavailable();
      }
      return replies;
    } finally {
      await file.close();
    }
  }
}
