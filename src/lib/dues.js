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
 * Records money a helper paid Pro Helper (confirmed by an admin). The part
 * that covers their dues is one DUES_PAYMENT row; when that brings the dues to
 * zero, every open dues row is closed together, as the referral settlement
 * does. Anything paid beyond what they owe is not lost: it is written as an
 * ADJUSTMENT credit, so Pro Helper owes it back (they can withdraw it).
 */
export async function recordDuesPayment(helperId, amount, { source = 'ADMIN', note = 'Paid to Pro Helper', ref } = {}) {
  const owed = await helperDues(helperId);
  const total = round2(amount);
  const paid = round2(Math.min(total, owed));
  const extra = round2(total - paid);
  const key = ref || `dues-payment:${crypto.randomUUID()}`;
  let entry = null;
  if (paid > 0) {
    entry = await LedgerEntry.create({
      userId: asId(helperId), type: 'DUES_PAYMENT', direction: 'CREDIT', amount: paid,
      ref: key, txnId: newTxnId(), source, note,
    });
  }
  let extraEntry = null;
  if (extra > 0) {
    extraEntry = await LedgerEntry.create({
      userId: asId(helperId), type: 'ADJUSTMENT', direction: 'CREDIT', amount: extra,
      ref: `${key}:extra`, txnId: newTxnId(), source,
      note: 'Paid more than you owed — Pro Helper owes you this back',
    });
  }
  const owedAfter = await helperDues(helperId);
  if (paid > 0 && owedAfter <= 0) {
    await LedgerEntry.updateMany({ userId: asId(helperId), ...DUES_MATCH }, { $set: { settled: true, status: 'SETTLED' } });
  }
  return { entry: entry || extraEntry, paid, extra, owedAfter: Math.max(0, owedAfter) };
}
