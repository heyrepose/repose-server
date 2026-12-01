import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { Order, OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ChatGateway } from '../chat/chat.gateway';
import {
  OrderInvalidTransitionException,
  OrderNotFoundException,
} from './orders.errors';

/** Allow-list of legal status transitions. Only this service writes Order.status. */
export const ORDER_TRANSITIONS: Readonly<
  Record<OrderStatus, readonly OrderStatus[]>
> = {
  PENDING_PAYMENT: [OrderStatus.PAID_HELD, OrderStatus.CANCELLED],
  PAID_HELD: [
    OrderStatus.SHIPPED,
    OrderStatus.CANCELLED,
    OrderStatus.DISPUTED,
    OrderStatus.REFUNDED,
  ],
  SHIPPED: [OrderStatus.DELIVERED, OrderStatus.DISPUTED, OrderStatus.REFUNDED],
  DELIVERED: [OrderStatus.RELEASED, OrderStatus.DISPUTED],
  DISPUTED: [OrderStatus.RELEASED, OrderStatus.REFUNDED],
  RELEASED: [],
  CANCELLED: [],
  REFUNDED: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

@Injectable()
export class OrderStateMachine {
  private readonly logger = new Logger(OrderStateMachine.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => ChatGateway))
    private readonly chatGateway: ChatGateway,
  ) {}

  /**
   * Atomically updates Order.status and appends OrderStatusHistory.
   * Never call prisma.order.update({ status }) outside this method.
   * `alongside` runs in the same transaction, so writes that must happen exactly
   * once with a status change (crediting a seller, say) can't be half done.
   */
  async transition(
    orderId: string,
    toStatus: OrderStatus,
    actorId: string | null,
    note?: string,
    extra?: Prisma.OrderUpdateInput,
    alongside?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<Order> {
    const updated = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({ where: { id: orderId } });
      if (!order) throw new OrderNotFoundException();
      if (!canTransition(order.status, toStatus)) {
        throw new OrderInvalidTransitionException(order.status, toStatus);
      }

      // Conditional on the status just read: of two callers, only one wins.
      const claimed = await tx.order.updateMany({
        where: { id: orderId, status: order.status },
        data: {
          status: toStatus,
          ...(extra as Prisma.OrderUpdateManyMutationInput),
        },
      });
      if (claimed.count === 0) {
        throw new OrderInvalidTransitionException(order.status, toStatus);
      }
      const next = await tx.order.findUniqueOrThrow({ where: { id: orderId } });

      await tx.orderStatusHistory.create({
        data: {
          orderId,
          status: toStatus,
          actorId,
          note,
        },
      });

      await alongside?.(tx);

      return next;
    });

    await this.emitStatusChanged(updated);
    return updated;
  }

  private async emitStatusChanged(order: Order): Promise<void> {
    try {
      const items = await this.prisma.orderItem.findMany({
        where: { orderId: order.id },
        select: { sellerId: true },
      });
      const recipients = new Set<string>([
        order.buyerId,
        ...items.map((i) => i.sellerId),
      ]);
      const payload = {
        orderId: order.id,
        status: order.status,
        updatedAt: order.updatedAt.toISOString(),
      };
      for (const userId of recipients) {
        this.chatGateway.emitToUser(userId, 'order:status_changed', payload);
      }
    } catch (err) {
      this.logger.warn(
        `order:status_changed emit failed: ${(err as Error).message}`,
      );
    }
  }
}
