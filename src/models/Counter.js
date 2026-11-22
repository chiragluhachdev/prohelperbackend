import mongoose from 'mongoose';

/**
 * Named sequences ("referral_code" → 1, 2, 3 …). One atomic $inc per number,
 * so two sign-ups at the same instant can never be handed the same one.
 */
const counterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, default: 0 },
  },
  { versionKey: false },
);

export const Counter = mongoose.model('Counter', counterSchema);

/** The next number in a sequence, starting at 1. */
export async function nextSequence(name) {
  const row = await Counter.findOneAndUpdate({ _id: name }, { $inc: { seq: 1 } }, { new: true, upsert: true }).lean();
  return row.seq;
}
