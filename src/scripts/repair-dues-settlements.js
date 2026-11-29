/*
 * One-off repair: "settle dues with referral balance" used to take the
 * referral money and then fail to record the dues payment (the ledger row had
 * no transaction id and hit a unique index). Each tap took the money again.
 *
 * This finds every DUES_SETTLEMENT referral row with no matching DUES_PAYMENT
 * ledger row and removes it, which gives the helper their referral balance
 * back. Their dues were never reduced, so nothing else changes. They can then
 * settle again, which now works.
 *
 *   npm run repair:dues            # dry run: lists what it would undo
 *   npm run repair:dues -- --apply # does it
 */
import mongoose from 'mongoose';
import '../lib/env.js';
import { LedgerEntry, ReferralEntry, User } from '../models/index.js';

const apply = process.argv.includes('--apply');
await mongoose.connect(process.env.MONGO_URI);

const rows = await ReferralEntry.find({ type: 'DUES_SETTLEMENT' }).lean();
const orphans = [];
for (const r of rows) {
  const id = String(r.ref || '').replace(/^settle:/, '');
  if (!(await LedgerEntry.exists({ ref: `referral-settle:${id}` }))) orphans.push(r);
}

const names = new Map(
  (await User.find({ _id: { $in: orphans.map((o) => o.userId) } }).select('name phone').lean()).map((u) => [String(u._id), u]),
);
const byUser = new Map();
for (const o of orphans) byUser.set(String(o.userId), (byUser.get(String(o.userId)) || 0) + Math.abs(o.amount));
for (const [uid, total] of byUser) {
  const u = names.get(uid);
  console.log(`${u?.name || uid} (${u?.phone || '?'}): ${orphans.filter((o) => String(o.userId) === uid).length} failed settlement(s), ₹${Math.round(total * 100) / 100} to give back`);
}
if (!orphans.length) console.log('Nothing to repair.');

if (apply && orphans.length) {
  const { deletedCount } = await ReferralEntry.deleteMany({ _id: { $in: orphans.map((o) => o._id) } });
  console.log(`Removed ${deletedCount} row(s). Referral balances restored.`);
} else if (orphans.length) {
  console.log('\nDry run — nothing changed. Run with --apply to repair.');
}
await mongoose.disconnect();
