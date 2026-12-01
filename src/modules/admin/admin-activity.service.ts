import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

export interface ActivityEntry {
  actorId: string;
  /** Verb in dot form, e.g. `user.status`, `dispute.resolve`. */
  action: string;
  targetType:
    | 'user'
    | 'listing'
    | 'category'
    | 'order'
    | 'report'
    | 'staff'
    | 'role';
  targetId?: string;
  details?: Record<string, unknown>;
}

/** The record of what staff did. Entries are only ever added. */
@Injectable()
export class AdminActivityService {
  private readonly logger = new Logger(AdminActivityService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(entry: ActivityEntry): Promise<void> {
    try {
      await this.prisma.adminActivity.create({
        data: {
          ...entry,
          details: entry.details as Prisma.InputJsonValue | undefined,
        },
      });
    } catch (err) {
      // The action has already happened; report it loudly rather than fail it.
      this.logger.error(
        `Activity not recorded (${entry.action} by ${entry.actorId} on ${entry.targetId}): ${(err as Error).message}`,
      );
    }
  }

  async list(query: { cursor?: string; limit?: number }) {
    const limit = query.limit ?? 30;
    const rows = await this.prisma.adminActivity.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);

    const actors = await this.prisma.staff.findMany({
      where: { id: { in: [...new Set(page.map((r) => r.actorId))] } },
      select: { id: true, fullName: true },
    });
    const byId = new Map(actors.map((a) => [a.id, a]));

    return {
      data: page.map((r) => ({
        id: r.id,
        action: r.action,
        targetType: r.targetType,
        targetId: r.targetId,
        details: r.details,
        actor: byId.get(r.actorId) ?? { id: r.actorId, fullName: 'Unknown' },
        createdAt: r.createdAt.toISOString(),
      })),
      meta: {
        nextCursor: rows.length > limit ? page[page.length - 1].id : null,
      },
    };
  }
}
