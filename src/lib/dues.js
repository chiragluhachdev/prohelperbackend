import crypto from 'node:crypto';
import { LedgerEntry } from '../models/index.js';
import { asId, DUES_MATCH, helperDues, SIGNED_DUES } from './wallet.js';
import { newTxnId } from './ledger.js';

const round2 = (n) => Math.round((n || 0) * 100) / 100;

/** The dues limit in rupees; 0 or less means there is none. */
export const duesLimit = (settings) => Math.max(0, Number(settings.dues_limit) || 0);

/** Where a helper stands against the limit. */
export async function duesStatus(helperId, settings) {
  const owed = await helperDues(helperId);
  const limit = duesLimit(settings);
  return { owed, limit, overLimit: limit > 0 && owed > limit };
}

/**
 * Helpers who owe more than the limit — left out of new job requests. One
 * aggregate for the whole matching round rather than one query per helper.
 */
export async function overLimitHelperIds(settings) {
  const limit = duesLimit(settings);
  if (!limit) return [];
  const rows = await LedgerEntry.aggregate([
    { $match: DUES_MATCH },
    { $group: { _id: '$userId', owed: { $sum: SIGNED_DUES } } },
    { $match: { owed: { $gt: limit } } },
    { $project: { _id: 1 } },
  ]);
  return rows.map((r) => r._id);
}

/**
 * Records money a helper paid toward their dues (confirmed by an admin).
 * Writes one DUES_PAYMENT row; when that brings the dues to zero, every open
 * dues row is closed together, as the referral settlement does.
 */
export async function recordDuesPayment(helperId, amount, { source = 'ADMIN', note = 'Paid to Pro Helper', ref } = {}) {
  const owed = await helperDues(helperId);
  const paid = round2(Math.min(amount, owed));
  if (!(paid > 0)) return { entry: null, paid: 0, owedAfter: owed };
  const entry = await LedgerEntry.create({
    userId: asId(helperId), type: 'DUES_PAYMENT', direction: 'CREDIT', amount: paid,
    ref: ref || `dues-payment:${crypto.randomUUID()}`, txnId: newTxnId(), source, note,
  });
  const owedAfter = await helperDues(helperId);
  if (owedAfter <= 0) {
    await LedgerEntry.updateMany({ userId: asId(helperId), ...DUES_MATCH }, { $set: { settled: true, status: 'SETTLED' } });
  }
  return { entry, paid, owedAfter: Math.max(0, owedAfter) };
}
