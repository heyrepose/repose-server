-- Last line of defence: the database refuses values no correct code path can produce.
-- (Listing price, review rating and order totals are already covered by the init migration.)
ALTER TABLE "seller_wallets"
  ADD CONSTRAINT "seller_wallets_balance_not_negative" CHECK ("balanceAed" >= 0),
  ADD CONSTRAINT "seller_wallets_pending_not_negative" CHECK ("pendingAed" >= 0);

-- Ledger rows may be signed (older debits are negative), but never empty.
ALTER TABLE "wallet_transactions"
  ADD CONSTRAINT "wallet_transactions_amount_not_zero" CHECK ("amountAed" <> 0);

ALTER TABLE "order_items"
  ADD CONSTRAINT "order_items_price_positive" CHECK ("priceAed" > 0);

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_amount_positive" CHECK ("amountAed" > 0);
