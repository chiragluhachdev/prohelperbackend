import mongoose from 'mongoose';

/**
 * A helper says "I've paid what I owe" — by UPI to Pro Helper's ID, or in
 * cash to the team. Nothing comes off their dues until an admin checks the
 * money arrived and approves it; approving writes a DUES_PAYMENT ledger row
 * for exactly the amount confirmed, so part-payments work too.
 */
const duesPaymentRequestSchema = new mongoose.Schema(
  {
    helperId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    amount: { type: Number, required: true },
    method: { type: String, enum: ['UPI', 'CASH'], default: 'UPI' },
    /** UPI transaction / UTR number, or a note for cash. */
    reference: { type: String, default: '' },
    // PROCESSING_LOCK: an admin is approving it right now (held for a moment).
    status: { type: String, enum: ['PENDING', 'PROCESSING_LOCK', 'APPROVED', 'REJECTED'], default: 'PENDING', index: true },
    /** What the admin actually confirmed — may be less than claimed. */
    approvedAmount: { type: Number },
    ledgerEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'LedgerEntry' },
    processedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    processedAt: { type: Date },
    rejectionReason: { type: String, default: '' },
  },
  { timestamps: true },
);

duesPaymentRequestSchema.index({ helperId: 1, createdAt: -1 });

export const DuesPaymentRequest = mongoose.model('DuesPaymentRequest', duesPaymentRequestSchema);
