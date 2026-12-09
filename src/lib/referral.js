import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { LedgerEntry, ReferralEntry, User, nextSequence } from '../models/index.js';
import { ROLES } from '../config.js';
import { badRequest, conflict } from './http.js';
import { getSettings } from './settings.js';
import { notify } from './notify.js';
import { asId, DUES_MATCH, helperDues } from './wallet.js';
import { newTxnId } from './ledger.js';

const round2 = (n) => Math.round((n || 0) * 100) / 100;

/*
 * A code is the first three letters of the holder's first name and a running
 * number: HIM001, RAH002. Easy to read out at a society gate, and the number
 * is one shared sequence, so no two people can ever be handed the same code.
 *
 * Codes handed out before this format (six random characters) keep working.
 */
export const CODE_RE = /^[A-Z]{3}\d{3,}$/;
const LEGACY_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
export const isReferralCode = (code) => CODE_RE.test(code) || LEGACY_CODE_RE.test(code);

export const normaliseCode = (code) => String(code ?? '').trim().toUpperCase().replace(/\s/g, '');

/** "Himani Chauhan" → "HIM"; short or non-Latin names are padded so the shape never changes. */
export function codePrefix(name) {
  const letters = String(name || '').trim().split(/\s+/)[0].toUpperCase().replace(/[^A-Z]/g, '');
  return (letters || 'PRO').slice(0, 3).padEnd(3, 'X');
}

async function newCode(name) {
  const n = await nextSequence('referral_code');
  return `${codePrefix(name)}${String(n).padStart(3, '0')}`;
}

/** Customer, helper and partner accounts on one number are one person. */
const PERSON_ROLES = [ROLES.CUSTOMER, ROLES.HELPER, ROLES.PARTNER];

/** Every account that belongs to the same person as `user` (themselves included). */
export async function personAccounts(user) {
  if (!user?.phone) return user?._id ? [{ _id: user._id, role: user.role, referralCode: user.referralCode }] : [];
  return User.find({ phone: user.phone, role: { $in: PERSON_ROLES } })
    .select('_id role name referralCode referredBy createdAt')
    .sort({ createdAt: 1 })
    .lean();
}

/** The ids of every account this person holds — what their referral money is summed over. */
export async function personAccountIds(userOrId) {
  // A bare ObjectId also has an `_id` (itself), so test for a real account by
  // its role — treating an id as an account with no phone summed one role only.
  const isAccount = userOrId && typeof userOrId === 'object' && 'role' in userOrId && !(userOrId instanceof mongoose.Types.ObjectId);
  const user = isAccount ? userOrId : await User.findById(userOrId).select('_id phone role referralCode').lean();
  if (!user) return [asId(userOrId)];
  return (await personAccounts(user)).map((a) => asId(a._id));
}

/**
 * One person, one code. The first account on a number to need a code gets
 * it, and every other role on that number shows the same code — signing up as
 * a helper after being a partner does not hand out a second one, and whatever
 * the code earned stays with it.
 *
 * Returns '' while nobody on the number has a name yet: the code is built from
 * the name, so it waits for profile setup rather than becoming "PRO001".
 */
export async function ensureReferralCode(user) {
  if (user.referralCode) return user.referralCode;

  const accounts = await personAccounts(user);
  const held = accounts.find((a) => a.referralCode);
  if (held) return held.referralCode;

  const name = user.name || accounts.find((a) => a.name)?.name || '';
  if (!name.trim()) return '';

  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const updated = await User.findOneAndUpdate(
        { _id: user._id, $or: [{ referralCode: { $exists: false } }, { referralCode: null }, { referralCode: '' }] },
        { $set: { referralCode: await newCode(name) } },
        { new: true },
      ).lean();
      if (updated) return updated.referralCode;
      const current = await User.findById(user._id).select('referralCode').lean();
      if (current?.referralCode) return current.referralCode;
    } catch (err) {
      // A code already taken (an old import, a hand edit): take the next number.
      if (err?.code !== 11000) throw err;
    }
  }
  throw new Error('Could not allocate a referral code');
}

/**
 * A person's referral balance: every row on every account they hold, added up.
 * Changing role never moves money — a partner who starts working as a helper
 * sees the same balance there. Never negative in practice.
 */
export async function referralBalance(userId) {
  const ids = await personAccountIds(userId);
  const [row] = await ReferralEntry.aggregate([
    { $match: { userId: { $in: ids } } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  return round2(row?.total);
}

async function post(entry) {
  try {
    return await ReferralEntry.create({ txnId: newTxnId(), ...entry });
  } catch (err) {
    if (err?.code === 11000) return null; // already written
    throw err;
  }
}

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/** Every way referral money is earned: points for referring, a bonus for joining. */
export const REFERRAL_POINT_TYPES = ['HELPER_REFERRAL_REWARD', 'CUSTOMER_REFERRAL_REWARD'];
export const JOINING_BONUS_TYPES = ['HELPER_JOINING_BONUS', 'CUSTOMER_JOINING_BONUS'];
export const REFERRAL_EARNING_TYPES = [...REFERRAL_POINT_TYPES, ...JOINING_BONUS_TYPES];

/**
 * Which rate card a person is paid from. A referral partner is a helper for
 * every referral calculation there is (UC-C34) — they never earn a customer's
 * rate, whoever they signed up.
 */
export const rateSide = (role) => (role === ROLES.CUSTOMER ? 'customer' : 'helper');

/**
 * Referral points: what the person whose code was used earns — set by who
 * JOINED. Bringing in a helper pays the helper rate, bringing in a customer
 * pays the customer rate, whoever the referrer is (customer, helper or
 * partner). Before, it went by the referrer's own role, so a customer who
 * brought in a helper was paid the customer rate.
 */
export function rewardFor(settings, joinerRole) {
  return Number(settings[`${rateSide(joinerRole)}_referral_points`]) || 0;
}

/** Both rates, for screens that explain what a code can earn. */
export function rewardRates(settings) {
  return {
    // what the referrer gets when someone joins as…
    reward: { customer: rewardFor(settings, ROLES.CUSTOMER), helper: rewardFor(settings, ROLES.HELPER) },
    // what the person who joins gets, as…
    welcome: { customer: welcomeFor(settings, ROLES.CUSTOMER), helper: welcomeFor(settings, ROLES.HELPER) },
  };
}

/** Joining bonus: what the person who joined earns, at their own role's rate. */
export function welcomeFor(settings, joinerRole) {
  return Number(settings[`${rateSide(joinerRole)}_joining_bonus`]) || 0;
}

/** The transaction each side is written as, so the two kinds can never be confused. */
export const referralPointsType = (role) => `${rateSide(role).toUpperCase()}_REFERRAL_REWARD`;
export const joiningBonusType = (role) => `${rateSide(role).toUpperCase()}_JOINING_BONUS`;

/**
 * Whether `user` may join with `code`. Throws a coded error when not, so the
 * app can say exactly why; returns the referrer when it may.
 */
export async function checkReferralCode(user, rawCode) {
  const settings = await getSettings();
  if (!settings.referral_enabled) throw badRequest('Referral codes are not being accepted right now.', 'REFERRALS_DISABLED');

  const code = normaliseCode(rawCode);
  if (!isReferralCode(code)) throw badRequest('Enter a valid referral code, like HIM001.', 'REFERRAL_CODE_INVALID');

  const referrer = await User.findOne({ referralCode: code, status: 'active' }).select('name phone role').lean();
  if (!referrer) throw badRequest('That referral code does not exist.', 'REFERRAL_CODE_INVALID');

  // The same number with the other role is the same person.
  if (String(referrer._id) === String(user._id) || (referrer.phone && referrer.phone === user.phone)) {
    throw badRequest('You cannot use your own referral code.', 'REFERRAL_OWN_CODE');
  }
  if (user.referredBy) throw conflict('You have already used a referral code.', 'REFERRAL_ALREADY_APPLIED');
  // Joining once means once per person: a second role on the same number cannot join again.
  const siblings = await personAccounts(user);
  if (siblings.some((a) => a.referredBy)) {
    throw conflict('You have already used a referral code.', 'REFERRAL_ALREADY_APPLIED');
  }

  const windowDays = Number(settings.referral_apply_window_days) || 0;
  // From the person's first account: opening another role later does not make them new.
  const joinedAt = siblings[0]?.createdAt || user.createdAt;
  if (windowDays > 0 && joinedAt && Date.now() - new Date(joinedAt).getTime() > windowDays * 86_400_000) {
    throw badRequest('Referral codes can only be used when you first sign up.', 'REFERRAL_WINDOW_CLOSED');
  }

  return {
    referrer, code,
    reward: rewardFor(settings, user.role),
    welcome: welcomeFor(settings, user.role),
  };
}

/**
 * The referral itself. Claiming `referredBy` is the atomic step, so a code can
 * be applied to an account once however often the button is pressed; both
 * rewards are keyed to the new account, so neither can be paid twice.
 */
export async function applyReferral(user, rawCode) {
  const { referrer, code, reward, welcome } = await checkReferralCode(user, rawCode);

  const claimed = await User.findOneAndUpdate(
    { _id: user._id, referredBy: null },
    { $set: { referredBy: referrer._id, referredAt: new Date(), referralRewardEarned: false } },
    { new: true },
  );
  if (!claimed) throw conflict('You have already used a referral code.', 'REFERRAL_ALREADY_APPLIED');

  // We do NOT post rewards yet. They are posted when the first booking completes.

  return { user: claimed, referrerName: firstName(referrer.name), welcome, reward };
}

/**
 * Triggered when a task is completed. If this is the user's first completed booking
 * and they joined with a referral code, post the rewards to both parties.
 */
export async function triggerFirstBookingRewards(userId, task) {
  const user = await User.findById(userId).populate('referredBy', 'name role status referralCode').lean();
  if (!user || !user.referredBy || user.referralRewardEarned) return;

  const referrer = user.referredBy;
  if (referrer.status !== 'active') return;

  const settings = await getSettings();
  if (!settings.referral_enabled) return;

  // Both amounts follow the role of the person who joined.
  const isPartner = referrer.role === ROLES.PARTNER;
  const reward = rewardFor(settings, user.role);
  const welcome = welcomeFor(settings, user.role);

  // Mark the reward as earned atomically so we don't double-pay
  const marked = await User.findOneAndUpdate(
    { _id: user._id, referralRewardEarned: false },
    { $set: { referralRewardEarned: true } },
  );
  if (!marked) return; // Raced and lost, already paid

  if (reward > 0) {
    await post({
      userId: referrer._id, type: referralPointsType(user.role), amount: reward, counterpartyId: user._id, taskId: task?._id,
      ref: `referral:${user._id}:referrer`,
      note: `${isPartner ? 'Cashback — ' : ''}${firstName(user.name) || 'Someone'} joined as a ${rateSide(user.role)} and finished their first booking`,
    });
  }
  if (welcome > 0) {
    await post({
      userId: user._id, type: joiningBonusType(user.role), amount: welcome, counterpartyId: referrer._id, taskId: task?._id,
      ref: `referral:${user._id}:welcome`, note: `Joined with code ${referrer.referralCode || ''}`,
    });
  }

  const joiner = firstName(user.name);
  await notify(referrer._id, 'REFERRAL_REWARD', 'Referral reward',
    `${joiner || 'Someone'} completed their first booking! ₹${reward} added to your referral balance.`,
    { name: joiner, amount: String(reward) });
}


/** The share of a booking's total that referral balance may pay — 50% unless an admin changes it. */
export function maxBookingPercent(settings) {
  const pct = Number(settings.referral_max_booking_percent);
  return Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 50;
}

/**
 * Referral balance a customer can put toward a bill: as much as they have, but
 * never more than the capped share of that booking (50% by default), so every
 * booking is still at least half paid for. The rest stays for later bookings.
 *
 * Tax is never paid with it. The platform has to hand over every rupee of GST
 * whatever discount it funds, so the GST on a bill is always paid for real and
 * the balance can only go against the rest of it.
 *
 * Switching referral codes off stops new ones being entered; balance already
 * earned can still be spent. Helpers spend theirs on dues instead.
 */
export async function usableForBooking(user, pricing) {
  const settings = await getSettings();
  const total = Number(pricing?.total) || 0;
  const gst = Number(pricing?.gst) || 0;
  const balance = user.role === ROLES.CUSTOMER ? await referralBalance(user._id) : 0;
  const percent = maxBookingPercent(settings);
  const cap = round2(Math.min((total * percent) / 100, Math.max(0, total - gst)));
  const usable = round2(Math.max(0, Math.min(balance, cap)));
  return { balance, usable, cap, percent };
}

/**
 * Spend referral balance on a booking. Written first and checked after, so two
 * bookings made at the same moment cannot both spend the same rupees: the one
 * that would take the balance below zero is undone.
 * @returns true if it stuck
 */
export async function redeemForBooking(userId, task, amount) {
  if (!(amount > 0)) return false;
  const row = await post({
    userId, type: 'BOOKING_REDEMPTION', amount: -round2(amount), taskId: task._id,
    ref: `redeem:${task._id}`, note: `Used on ${task.code}`,
  });
  if (!row) return true; // already redeemed for this booking
  if ((await referralBalance(userId)) < 0) {
    await ReferralEntry.deleteOne({ _id: row._id });
    return false;
  }
  return true;
}

/** A cancelled booking gives back whatever referral balance it used. */
export async function refundBookingCredit(task) {
  const credit = round2(task?.pricing?.referralCredit);
  if (!(credit > 0)) return null;
  const redeemed = await ReferralEntry.exists({ ref: `redeem:${task._id}` });
  if (!redeemed) return null;
  return post({
    userId: task.customerId, type: 'BOOKING_REFUND', amount: credit, taskId: task._id,
    ref: `refund:${task._id}`, note: `${task.code} was cancelled`,
  });
}

/**
 * A helper pays what they owe the platform from their referral balance — as
 * much as either allows. Both sides are written, then both re-checked: if two
 * taps raced and overspent either one, the second is undone. Paying the dues
 * off completely closes the underlying rows, as an admin collection would.
 */
export async function settleDuesFromReferral(helper) {
  const [balance, dues] = await Promise.all([referralBalance(helper._id), helperDues(helper._id)]);
  const amount = round2(Math.min(balance, dues));
  if (!(amount > 0)) {
    throw conflict(
      dues <= 0 ? 'You do not owe the platform anything right now.' : 'You have no referral balance to use.',
      dues <= 0 ? 'NOTHING_OWED' : 'NO_REFERRAL_BALANCE',
    );
  }

  /*
   * Both rows carry a transaction id. Before, they did not: the first payment
   * took the one "no id" slot on the ledger's unique index, every later one
   * failed on it — after the referral money had already been taken. So the
   * balance went down while the dues did not, again on every tap.
   *
   * Now the dues payment is written first, and if anything after it fails,
   * both rows are taken back out, so either both happen or neither does.
   */
  const id = crypto.randomUUID();
  const paid = await LedgerEntry.create({
    userId: helper._id, type: 'DUES_PAYMENT', direction: 'CREDIT', amount,
    ref: `referral-settle:${id}`, txnId: newTxnId(), source: 'REFERRAL',
    note: 'Paid from referral balance',
  });
  let spent;
  try {
    spent = await ReferralEntry.create({
      userId: helper._id, type: 'DUES_SETTLEMENT', amount: -amount,
      ref: `settle:${id}`, txnId: newTxnId(), note: 'Used to pay platform dues',
    });
  } catch (err) {
    await LedgerEntry.deleteOne({ _id: paid._id });
    throw err;
  }

  const [balanceAfter, duesAfter] = await Promise.all([
    referralBalance(helper._id),
    LedgerEntry.aggregate([
      { $match: { userId: asId(helper._id), ...DUES_MATCH } },
      {
        $group: {
          _id: null,
          total: { $sum: { $cond: [{ $eq: ['$type', 'DUES_PAYMENT'] }, { $multiply: ['$amount', -1] }, '$amount'] } },
        },
      },
    ]).then(([row]) => round2(row?.total)),
  ]);
  if (balanceAfter < 0 || duesAfter < 0) {
    await Promise.all([ReferralEntry.deleteOne({ _id: spent._id }), LedgerEntry.deleteOne({ _id: paid._id })]);
    throw conflict('Your balance changed — please try again.', 'REFERRAL_BALANCE_CHANGED');
  }

  if (duesAfter === 0) {
    await LedgerEntry.updateMany({ userId: asId(helper._id), ...DUES_MATCH }, { $set: { settled: true, status: 'SETTLED' } });
  }

  return { settled: amount, referralBalance: balanceAfter, owedToPlatform: Math.max(0, duesAfter) };
}
