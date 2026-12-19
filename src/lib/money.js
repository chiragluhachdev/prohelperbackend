import crypto from 'node:crypto';
import { DuesPaymentRequest, LedgerEntry, RedemptionRequest, ReferralEntry, User } from '../models/index.js';
import { ROLES } from '../config.js';
import { badRequest, conflict } from './http.js';
import { newTxnId } from './ledger.js';
import { asId, DUES_MATCH, openPayoutEntries, rawDues, rawPayoutDue } from './wallet.js';
import { personAccountIds, referralBalance, settleDuesFromReferral } from './referral.js';

const round2 = (n) => Math.round((n || 0) * 100) / 100;
const EPS = 0.004;

/*
 * Money between a person and Pro Helper: one wallet, one figure.
 *
 *   balance = what Pro Helper owes them (online jobs, admin credits, jobs where
 *             Pro Helper gave the customer more than its own share)
 *           + their bonuses (referral rewards and joining bonuses)
 *           − what they owe Pro Helper (its share of cash they collected)
 *
 * Above zero they can withdraw it; below zero they pay it. Nobody has to
 * "settle up": the two sides are netted here as soon as money moves
 * (`netWallet`), so the books never show someone both owing and being owed.
 *
 * Customers and partners only ever have referral balance, so for them it is
 * just a balance to withdraw.
 */

/** Dues payments a helper has reported that an admin has not looked at yet. */
export async function pendingDuesPayments(helperId) {
  const rows = await DuesPaymentRequest.find({ helperId, status: { $in: ['PENDING', 'PROCESSING_LOCK'] } })
    .select('amount')
    .lean();
  return round2(rows.reduce((t, r) => t + r.amount, 0));
}

/** Withdrawals waiting for an admin, for every account this person holds. */
export async function pendingWithdrawals(user) {
  const ids = await personAccountIds(user);
  return RedemptionRequest.find({ userId: { $in: ids }, status: 'PROCESSING' }).lean();
}

/**
 * The two sides of a helper's wallet, netted: what Pro Helper owes them pays
 * off what they owe first, then their bonuses do.
 */
function netSides({ payout, owed, referral }) {
  const fromPayout = round2(Math.max(0, Math.min(payout, owed)));
  const fromReferral = round2(Math.max(0, Math.min(referral, owed - fromPayout)));
  return {
    fromPayout,
    fromReferral,
    payoutDue: round2(payout - fromPayout),
    referral: round2(referral - fromReferral),
    owed: round2(owed - fromPayout - fromReferral),
  };
}

async function walletSides(helperId) {
  const [payout, owed, referral] = await Promise.all([rawPayoutDue(helperId), rawDues(helperId), referralBalance(helperId)]);
  return { payout, owed, referral };
}

/**
 * Where someone stands and what they can do next:
 *   next = PAY | WITHDRAW | WAIT | NONE
 * `balance` is the one figure their wallet shows, negative when they owe.
 */
export async function moneyPosition(user) {
  const pendingWithdrawal = round2((await pendingWithdrawals(user)).reduce((t, r) => t + r.amount, 0));

  if (user.role !== ROLES.HELPER) {
    const referral = await referralBalance(user._id);
    return {
      balance: referral,
      referralBalance: referral,
      payoutDue: 0,
      owed: 0,
      pendingPayment: 0,
      pendingWithdrawal,
      settle: null,
      payable: 0,
      withdrawable: Math.max(0, referral),
      next: referral > 0 ? 'WITHDRAW' : 'NONE',
    };
  }

  const [sides, pendingPayment] = await Promise.all([walletSides(user._id), pendingDuesPayments(user._id)]);
  // Added up from the raw sides, so it is right even in the instant a netting is being written.
  const balance = round2(sides.payout + sides.referral - sides.owed);
  const net = netSides(sides);
  const withdrawable = Math.max(0, balance);
  // What they have already said they paid is not asked for again.
  const payable = Math.max(0, round2(-balance - pendingPayment));

  let next = 'NONE';
  if (withdrawable > 0) next = 'WITHDRAW';
  else if (payable > 0) next = 'PAY';
  else if (balance < 0) next = 'WAIT';

  return {
    balance,
    referralBalance: Math.max(0, net.referral),
    payoutDue: Math.max(0, net.payoutDue),
    owed: Math.max(0, net.owed),
    pendingPayment,
    pendingWithdrawal,
    // Always netted already. Older app builds show a "Settle up" step only when this is set.
    settle: null,
    payable,
    withdrawable,
    next,
  };
}

/**
 * Close every open row on a side that has come to exactly zero, so the open
 * rows stay few. Payout rows stay open while a withdrawal is waiting: if it is
 * turned down its hold is undone, and that only works while it is open.
 */
export async function closeIfSquare(userId) {
  const uid = asId(userId);
  if (Math.abs(await rawDues(uid)) < EPS) {
    await LedgerEntry.updateMany({ userId: uid, ...DUES_MATCH }, { $set: { settled: true, status: 'SETTLED' } });
  }
  const waiting = await RedemptionRequest.exists({ userId: uid, status: 'PROCESSING', payoutAmount: { $gt: 0 } });
  if (!waiting && Math.abs(await rawPayoutDue(uid)) < EPS) {
    const open = await openPayoutEntries(uid);
    if (open.length) {
      await LedgerEntry.updateMany({ _id: { $in: open.map((e) => e._id) } }, { $set: { settled: true, status: 'SETTLED' } });
    }
  }
}

/**
 * Write a helper's two sides off against each other — what Pro Helper owes
 * them first, then their bonuses. Each pair of rows is written, checked, and
 * undone together if two requests raced.
 */
export async function settleUp(helper) {
  if (helper.role !== ROLES.HELPER) throw badRequest('Only helpers have dues to settle.', 'NOT_A_HELPER');
  const sides = await walletSides(helper._id);
  const plan = netSides(sides);
  if (!(plan.fromPayout > 0 || plan.fromReferral > 0)) {
    throw conflict(
      sides.owed <= 0 ? 'You do not owe Pro Helper anything right now.' : 'There is nothing to settle it with.',
      sides.owed <= 0 ? 'NOTHING_OWED' : 'NOTHING_TO_SETTLE',
    );
  }

  let fromPayout = 0;
  if (plan.fromPayout > 0) {
    const amount = plan.fromPayout;
    const id = crypto.randomUUID();
    const dues = await LedgerEntry.create({
      userId: helper._id, type: 'DUES_PAYMENT', direction: 'CREDIT', amount,
      ref: `net:${id}:dues`, txnId: newTxnId(), source: 'SYSTEM',
      note: 'Settled against money Pro Helper owed you',
    });
    let payout;
    try {
      payout = await LedgerEntry.create({
        userId: helper._id, type: 'PAYOUT', direction: 'DEBIT', amount,
        ref: `net:${id}:payout`, txnId: newTxnId(), source: 'SYSTEM',
        note: 'Used to pay what you owed Pro Helper',
      });
    } catch (err) {
      await LedgerEntry.deleteOne({ _id: dues._id });
      throw err;
    }
    const [payoutAfter, duesAfter] = await Promise.all([rawPayoutDue(helper._id), rawDues(helper._id)]);
    if (payoutAfter < -EPS || duesAfter < -EPS) {
      await LedgerEntry.deleteMany({ _id: { $in: [dues._id, payout._id] } });
      throw conflict('Your balance changed — please try again.', 'BALANCE_CHANGED');
    }
    fromPayout = amount;
  }

  let fromReferral = 0;
  if (plan.fromReferral > 0) {
    const result = await settleDuesFromReferral(helper, { max: plan.fromReferral });
    fromReferral = result.settled;
  }

  await closeIfSquare(helper._id);
  const position = await moneyPosition(helper);
  return {
    settled: round2(fromPayout + fromReferral),
    fromPayout,
    fromReferral,
    position,
    // The fields the old "settle from referral" screen reads.
    referralBalance: position.referralBalance,
    owedToPlatform: position.owed,
  };
}

/**
 * Net a person's wallet after money has moved. Give it any of their accounts;
 * it finds the helper one (bonuses belong to the person, dues to the helper).
 * Never throws: the balance shown is added up from both sides either way, and
 * the next money movement, or opening the wallet, nets whatever is left.
 */
export async function netWallet(userOrId) {
  try {
    const helper = await User.findOne({ _id: { $in: await personAccountIds(userOrId) }, role: ROLES.HELPER });
    if (!helper) return;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if ((await rawDues(helper._id)) <= 0) return;
      try {
        await settleUp(helper);
        return;
      } catch (err) {
        if (err?.code === 'NOTHING_OWED' || err?.code === 'NOTHING_TO_SETTLE') return;
        // Another request was netting at the same moment; let it finish, then look again.
        if (attempt === 2) throw err;
        await new Promise((r) => setTimeout(r, 60 + Math.random() * 120));
      }
    }
  } catch (err) {
    console.error('[wallet] netting failed', err.message);
  }
}

/** A UPI ID: name@bank, nothing else. */
export function cleanUpi(raw) {
  const upi = String(raw || '').trim().toLowerCase().replace(/\s/g, '');
  return /^[a-z0-9._-]{2,}@[a-z][a-z0-9.-]{1,}$/.test(upi) ? upi : '';
}

/**
 * Take money out to UPI: referral balance, and for a helper also what Pro
 * Helper owes them. It is held at once (so it cannot be spent twice) and an
 * admin sends it; if they turn it down, it comes back.
 */
export async function requestWithdrawal(user, { amount: rawAmount, upiId, paymentDetails }) {
  const amount = round2(Number(rawAmount));
  if (!(amount > 0)) throw badRequest('Enter the amount to withdraw.', 'INVALID_AMOUNT');
  const upi = upiId !== undefined ? cleanUpi(upiId) : '';
  const details = upi ? `UPI: ${upi}` : String(paymentDetails || '').trim().slice(0, 120);
  if (upiId !== undefined && !upi) throw badRequest('Enter a valid UPI ID, like name@okaxis.', 'INVALID_UPI');
  if (!details) throw badRequest('Enter the UPI ID to send it to.', 'INVALID_DETAILS');

  // Whatever they owe comes off first, so only money that is really theirs goes out.
  await netWallet(user);
  const position = await moneyPosition(user);
  if (position.owed > 0) {
    throw conflict(`You owe Pro Helper ₹${position.owed}. Pay it first, then you can withdraw.`, 'PAY_FIRST');
  }
  if (amount > position.withdrawable + EPS) {
    throw conflict(`You can withdraw up to ₹${position.withdrawable}.`, 'INSUFFICIENT_BALANCE');
  }

  const fromPayout = user.role === ROLES.HELPER ? round2(Math.min(amount, position.payoutDue)) : 0;
  const fromReferral = round2(amount - fromPayout);
  const id = crypto.randomUUID();
  const written = { ledger: null, referral: null };
  try {
    if (fromPayout > 0) {
      written.ledger = await LedgerEntry.create({
        userId: user._id, type: 'PAYOUT', direction: 'DEBIT', amount: fromPayout,
        ref: `withdraw:${id}:payout`, txnId: newTxnId(), source: 'SYSTEM',
        note: `Withdrawal requested to ${details}`,
      });
    }
    if (fromReferral > 0) {
      written.referral = await ReferralEntry.create({
        userId: user._id, type: 'PARTNER_REDEMPTION', amount: -fromReferral,
        ref: `withdraw:${id}`, txnId: newTxnId(), note: 'Withdrawal requested',
      });
    }
    const [payoutAfter, referralAfter] = await Promise.all([
      fromPayout > 0 ? rawPayoutDue(user._id) : 0,
      fromReferral > 0 ? referralBalance(user._id) : 0,
    ]);
    if (payoutAfter < -EPS || referralAfter < -EPS) throw conflict('Your balance changed — please try again.', 'BALANCE_CHANGED');

    const request = await RedemptionRequest.create({
      userId: user._id,
      role: user.role,
      amount,
      referralAmount: fromReferral,
      payoutAmount: fromPayout,
      paymentDetails: details,
      status: 'PROCESSING',
      referralEntryId: written.referral?._id,
      payoutEntryId: written.ledger?._id,
    });
    return { request: publicWithdrawal(request.toObject()), position: await moneyPosition(user) };
  } catch (err) {
    if (written.ledger) await LedgerEntry.deleteOne({ _id: written.ledger._id });
    if (written.referral) await ReferralEntry.deleteOne({ _id: written.referral._id });
    throw err;
  }
}

/**
 * An admin's answer to a withdrawal. Paid: the hold becomes money sent.
 * Rejected: both parts come back, with the admin's reason attached.
 */
export async function resolveWithdrawal(request, { status, reason = '' }) {
  if (status === 'PAID') {
    if (request.payoutEntryId) {
      await LedgerEntry.updateOne(
        { _id: request.payoutEntryId },
        { $set: { source: 'ADMIN', note: `Sent to ${request.paymentDetails}` } },
      );
    }
    await closeIfSquare(request.userId);
    return;
  }
  if (request.payoutEntryId) {
    await LedgerEntry.updateOne(
      { _id: request.payoutEntryId },
      { $set: { settled: true, status: 'REVERSED', note: `Withdrawal not sent${reason ? `: ${reason}` : ''}` } },
    );
  }
  // Older requests carry only `amount` and took it all from referral balance.
  const back = request.referralAmount != null ? request.referralAmount : request.payoutEntryId ? 0 : request.amount;
  if (back > 0) {
    try {
      await ReferralEntry.create({
        userId: request.userId,
        txnId: newTxnId(),
        type: 'PARTNER_REDEMPTION',
        amount: round2(back),
        ref: `refund_req:${request._id}`,
        note: reason ? `Withdrawal rejected: ${reason}` : 'Withdrawal rejected',
      });
    } catch (err) {
      if (err?.code !== 11000) throw err; // already returned
    }
  }
  // They may owe something by now; the returned money goes against it.
  await netWallet(request.userId);
}

export function publicWithdrawal(r) {
  return {
    id: String(r._id),
    amount: round2(r.amount),
    referralAmount: r.referralAmount != null ? round2(r.referralAmount) : round2(r.amount),
    payoutAmount: round2(r.payoutAmount || 0),
    paymentDetails: r.paymentDetails || '',
    status: r.status,
    rejectionReason: r.rejectionReason || '',
    createdAt: r.createdAt,
    processedAt: r.processedAt || null,
  };
}
