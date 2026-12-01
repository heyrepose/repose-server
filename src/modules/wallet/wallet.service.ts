import {
  forwardRef,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, WalletTxStatus, WalletTxType } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import type { AppConfig } from '../../config/configuration';
import { PrismaService } from '../../prisma/prisma.service';
import {
  PaymentNotConfiguredException,
  PaymentRejectedException,
} from '../payments/payments.errors';
import { PaymentsService } from '../payments/payments.service';
import {
  WalletInsufficientBalanceException,
  WalletOnboardingIncompleteException,
} from './wallet.errors';

/** Stripe forgets an idempotency key after 24 hours; stay inside that. */
const RESEND_WINDOW_MS = 23 * 60 * 60_000;

const payoutReference = (transactionId: string) =>
  `withdrawal_${transactionId}`;

/** True only when it is certain the provider moved no money. */
function isDefinitelyNotSent(err: unknown): boolean {
  return (
    err instanceof PaymentRejectedException ||
    err instanceof PaymentNotConfiguredException
  );
}

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfig, true>,
    @Inject(forwardRef(() => PaymentsService))
    private readonly payments: PaymentsService,
  ) {}

  async getWallet(userId: string) {
    const wallet = await this.ensureWallet(userId);
    const ledger = await this.prisma.walletTransaction.findMany({
      where: { walletId: wallet.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return {
      balanceAed: wallet.balanceAed.toFixed(2),
      pendingAed: wallet.pendingAed.toFixed(2),
      onboardingComplete: wallet.onboardingComplete,
      ledger: ledger.map((tx) => ({
        id: tx.id,
        type: tx.type,
        amountAed: tx.amountAed.toFixed(2),
        status: tx.status,
        referenceOrderId: tx.referenceOrderId,
        note: tx.note,
        availableAt: tx.availableAt?.toISOString() ?? null,
        createdAt: tx.createdAt.toISOString(),
      })),
    };
  }

  async startOnboarding(userId: string) {
    const wallet = await this.ensureWallet(userId);
    const origins = this.config.get('CORS_ORIGINS', { infer: true }).split(',');
    const base = (origins[0] ?? 'http://localhost:4001').replace(/\/$/, '');
    const returnUrl = `${base}/profile/wallet?onboarded=1`;
    const refreshUrl = `${base}/profile/wallet?refresh=1`;

    const { onboardingUrl, stripeAccountId } =
      await this.payments.createConnectOnboardingLink({
        userId,
        existingAccountId: wallet.stripeAccountId,
        returnUrl,
        refreshUrl,
      });

    if (!wallet.stripeAccountId && stripeAccountId) {
      await this.prisma.sellerWallet.update({
        where: { id: wallet.id },
        data: { stripeAccountId },
      });
    }

    return { onboardingUrl };
  }

  async withdraw(userId: string, amountAedRaw: string) {
    const amount = new Decimal(amountAedRaw);
    if (amount.lte(0)) throw new WalletInsufficientBalanceException();

    const wallet = await this.ensureWallet(userId);
    if (!wallet.onboardingComplete || !wallet.stripeAccountId) {
      throw new WalletOnboardingIncompleteException();
    }
    if (wallet.balanceAed.lt(amount)) {
      throw new WalletInsufficientBalanceException();
    }

    // Take the money out of the balance and record the attempt together.
    const withdrawal = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.sellerWallet.updateMany({
        where: { id: wallet.id, balanceAed: { gte: amount } },
        data: { balanceAed: { decrement: amount } },
      });
      if (updated.count === 0) throw new WalletInsufficientBalanceException();

      return tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: WalletTxType.WITHDRAWAL,
          status: WalletTxStatus.PENDING,
          amountAed: amount,
          note: 'Withdrawal to bank via Stripe Connect',
        },
      });
    });

    try {
      const payout = await this.payments.createPayout({
        stripeAccountId: wallet.stripeAccountId,
        amountAed: amount,
        reference: payoutReference(withdrawal.id),
      });
      await this.completeWithdrawal(withdrawal.id, payout.id);
    } catch (err) {
      if (isDefinitelyNotSent(err)) {
        await this.returnWithdrawal(withdrawal.id);
        throw err;
      }
      // Unknown outcome: keep it pending and let the reconciliation settle it.
      this.logger.warn(
        `Withdrawal ${withdrawal.id} unconfirmed: ${(err as Error).message}`,
      );
      return { status: 'PENDING' as const };
    }

    return { status: 'PROCESSING' as const };
  }

  private async completeWithdrawal(id: string, providerRef: string) {
    await this.prisma.walletTransaction.updateMany({
      where: { id, status: WalletTxStatus.PENDING },
      data: { status: WalletTxStatus.COMPLETED, providerRef },
    });
  }

  /** Puts the money back, once: only a still-pending withdrawal qualifies. */
  private async returnWithdrawal(id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.walletTransaction.updateMany({
        where: { id, status: WalletTxStatus.PENDING },
        data: {
          status: WalletTxStatus.FAILED,
          note: 'Withdrawal failed, amount returned to your balance',
        },
      });
      if (claimed.count === 0) return;
      const row = await tx.walletTransaction.findUniqueOrThrow({
        where: { id },
      });
      await tx.sellerWallet.update({
        where: { id: row.walletId },
        data: { balanceAed: { increment: row.amountAed } },
      });
    });
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async cronReconcileWithdrawals(): Promise<void> {
    try {
      await this.reconcileWithdrawals();
    } catch (err) {
      this.logger.warn(
        `Withdrawal reconciliation failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Settles withdrawals whose outcome was unknown. Asks the provider what it
   * has; if nothing, sends again under the same reference (which cannot pay
   * twice) while that protection lasts, and otherwise returns the money.
   */
  async reconcileWithdrawals(olderThanMs = 5 * 60_000): Promise<void> {
    const pending = await this.prisma.walletTransaction.findMany({
      where: {
        type: WalletTxType.WITHDRAWAL,
        status: WalletTxStatus.PENDING,
        createdAt: { lte: new Date(Date.now() - olderThanMs) },
      },
      include: { wallet: true },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });

    for (const row of pending) {
      const reference = payoutReference(row.id);
      try {
        const existing = await this.payments.findPayout(reference);
        if (existing) {
          await this.completeWithdrawal(row.id, existing.id);
        } else if (
          Date.now() - row.createdAt.getTime() < RESEND_WINDOW_MS &&
          row.wallet.stripeAccountId
        ) {
          const payout = await this.payments.createPayout({
            stripeAccountId: row.wallet.stripeAccountId,
            amountAed: row.amountAed,
            reference,
          });
          await this.completeWithdrawal(row.id, payout.id);
        } else {
          await this.returnWithdrawal(row.id);
        }
      } catch (err) {
        if (err instanceof PaymentRejectedException) {
          await this.returnWithdrawal(row.id);
        } else {
          this.logger.warn(
            `Withdrawal ${row.id} still unconfirmed: ${(err as Error).message}`,
          );
        }
      }
    }
  }

  /**
   * Credit seller proceeds as pending (clears to available after
   * WALLET_CLEARANCE_DAYS). Runs inside the caller's transaction, and does
   * nothing if this seller was already credited for the order.
   */
  async creditPending(
    tx: Prisma.TransactionClient,
    sellerId: string,
    amountAed: Decimal,
    orderId: string,
  ): Promise<void> {
    if (amountAed.lte(0)) return;

    const wallet = await tx.sellerWallet.upsert({
      where: { userId: sellerId },
      create: { userId: sellerId },
      update: {},
    });
    const already = await tx.walletTransaction.findFirst({
      where: {
        walletId: wallet.id,
        type: WalletTxType.SALE_CREDIT,
        referenceOrderId: orderId,
      },
      select: { id: true },
    });
    if (already) return;

    const clearanceDays = this.config.get('WALLET_CLEARANCE_DAYS', {
      infer: true,
    });
    const availableAt = new Date();
    availableAt.setUTCDate(availableAt.getUTCDate() + clearanceDays);

    await tx.sellerWallet.update({
      where: { id: wallet.id },
      data: { pendingAed: { increment: amountAed } },
    });
    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: WalletTxType.SALE_CREDIT,
        amountAed,
        referenceOrderId: orderId,
        note: 'Sale credit (pending clearance)',
        availableAt,
      },
    });
  }

  /** Move cleared SALE_CREDIT rows from pendingAed → balanceAed. */
  async releasePendingToAvailable(): Promise<number> {
    const due = await this.prisma.walletTransaction.findMany({
      where: {
        type: WalletTxType.SALE_CREDIT,
        availableAt: { lte: new Date() },
      },
      take: 200,
    });

    let released = 0;
    for (const tx of due) {
      await this.prisma.$transaction(async (db) => {
        // Clearing the date is the claim: a second run finds nothing to update.
        const claimed = await db.walletTransaction.updateMany({
          where: { id: tx.id, availableAt: { lte: new Date() } },
          data: { availableAt: null, note: 'Sale credit (available)' },
        });
        if (claimed.count === 0) return;

        await db.sellerWallet.update({
          where: { id: tx.walletId },
          data: {
            pendingAed: { decrement: tx.amountAed },
            balanceAed: { increment: tx.amountAed },
          },
        });
        released += 1;
      });
    }
    return released;
  }

  async markOnboardingComplete(stripeAccountId: string): Promise<void> {
    await this.prisma.sellerWallet.updateMany({
      where: { stripeAccountId },
      data: { onboardingComplete: true },
    });
  }

  async requireOnboardingComplete(userId: string): Promise<void> {
    const wallet = await this.ensureWallet(userId);
    if (!wallet.onboardingComplete) {
      throw new WalletOnboardingIncompleteException();
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async cronReleasePending(): Promise<void> {
    try {
      const n = await this.releasePendingToAvailable();
      if (n > 0) this.logger.log(`Released ${n} pending wallet credits`);
    } catch (err) {
      this.logger.warn(
        `Wallet clearance cron failed: ${(err as Error).message}`,
      );
    }
  }

  async ensureWallet(userId: string) {
    const existing = await this.prisma.sellerWallet.findUnique({
      where: { userId },
    });
    if (existing) return existing;
    return this.prisma.sellerWallet.create({
      data: { userId },
    });
  }
}
