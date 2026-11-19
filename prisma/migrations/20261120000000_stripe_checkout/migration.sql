-- Stripe Checkout: payments are now keyed by Checkout Session; the PaymentIntent id is
-- only known after the buyer completes payment.

-- AlterTable
ALTER TABLE "payments" ADD COLUMN "providerSessionId" TEXT;
ALTER TABLE "payments" ALTER COLUMN "providerIntentId" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "payments_providerSessionId_key" ON "payments"("providerSessionId");
