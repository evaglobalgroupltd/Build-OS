-- 0007: sending withdrawals through Paystack transfers.
-- We never keep a full bank account number. Paystack turns it into an opaque "recipient code" that only works
-- through our own Paystack account, and that code is all we store.
ALTER TABLE payouts ADD COLUMN bank_code TEXT;
ALTER TABLE payouts ADD COLUMN recipient_code TEXT;
ALTER TABLE payouts ADD COLUMN transfer_reference TEXT;
ALTER TABLE payouts ADD COLUMN transfer_code TEXT;
ALTER TABLE payouts ADD COLUMN sent_by TEXT REFERENCES users(id);
ALTER TABLE payouts ADD COLUMN sent_at TEXT;

-- One Paystack transfer per payout, ever. This is what stops the same withdrawal being paid twice.
CREATE UNIQUE INDEX idx_payouts_transfer_reference ON payouts(transfer_reference) WHERE transfer_reference IS NOT NULL;
