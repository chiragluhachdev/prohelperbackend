import mongoose from 'mongoose';

const redemptionRequestSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    amount: { type: Number, required: true },
    /** E.g., 'UPI: 9999999999@ybl' */
    paymentDetails: { type: String, required: true },
    status: {
      type: String,
      // PROCESSING_LOCK: an admin is answering it right now.
      enum: ['PROCESSING', 'PROCESSING_LOCK', 'PAID', 'REJECTED'],
      default: 'PROCESSING',
      index: true,
    },
    /** Which role asked: customers, helpers and partners can all withdraw. */
    role: { type: String, default: 'partner' },
    /** How much came out of referral balance, and how much out of what Pro Helper owed a helper. */
    referralAmount: { type: Number },
    payoutAmount: { type: Number, default: 0 },
    /** The ReferralEntry row that took the referral part off their balance. */
    referralEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'ReferralEntry' },
    /** The PAYOUT ledger row holding the helper's part until it is sent. */
    payoutEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'LedgerEntry' },
    /** Who processed this request. */
    processedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    processedAt: { type: Date },
    rejectionReason: { type: String, default: '' },
  },
  { timestamps: true },
);

redemptionRequestSchema.index({ userId: 1, createdAt: -1 });

export const RedemptionRequest = mongoose.model('RedemptionRequest', redemptionRequestSchema);
