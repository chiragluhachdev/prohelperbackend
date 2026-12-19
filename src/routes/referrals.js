import { Router } from 'express';
import { RedemptionRequest, ReferralEntry } from '../models/index.js';
import { ROLES } from '../config.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { wrap, forbidden } from '../lib/http.js';
import { moneyPosition, netWallet, publicWithdrawal, requestWithdrawal, settleUp } from '../lib/money.js';
import { getSettings } from '../lib/settings.js';
import {
  applyReferral, checkReferralCode, ensureReferralCode, maxBookingPercent, personAccountIds, personAccounts, referralBalance,
  REFERRAL_EARNING_TYPES, REFERRAL_POINT_TYPES, rewardFor, rewardRates, welcomeFor,
} from '../lib/referral.js';

const router = Router();
/*
 * Partners belong here too: they can join with someone else's code like
 * anyone, and are paid at the helper rate for it. Spending is still each
 * role's own business — a partner takes their money out through a payout
 * request, not by settling dues.
 */
router.use(authenticate, requireRole(ROLES.CUSTOMER, ROLES.HELPER, ROLES.PARTNER));

const round2 = (n) => Math.round((n || 0) * 100) / 100;
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/**
 * GET /api/referrals — the Referral & Earnings screen: the code to share, the
 * balance, what it has been earned and spent on, and — for a helper — what
 * that balance could pay off.
 */
router.get(
  '/',
  wrap(async (req, res) => {
    const settings = await getSettings();
    await netWallet(req.user);
    // One person, one code and one balance, whichever role they opened this in.
    const ids = await personAccountIds(req.user);
    const accounts = await personAccounts(req.user);
    const [code, rows, balance, position, withdrawals] = await Promise.all([
      ensureReferralCode(req.user),
      ReferralEntry.find({ userId: { $in: ids } })
        .populate('counterpartyId', 'name')
        .populate('taskId', 'code')
        .sort({ createdAt: -1 })
        .limit(200)
        .lean(),
      referralBalance(req.user._id),
      moneyPosition(req.user),
      RedemptionRequest.find({ userId: { $in: ids } }).sort({ createdAt: -1 }).limit(30).lean(),
    ]);

    const sum = (types) => round2(rows.filter((r) => types.includes(r.type)).reduce((t, r) => t + r.amount, 0));
    const earned = sum(REFERRAL_EARNING_TYPES);
    const windowDays = Number(settings.referral_apply_window_days) || 0;
    // Measured from when the PERSON joined (their first account), not from a
    // role they opened later — a partner who starts booking is not new.
    const joinedAt = accounts[0]?.createdAt || req.user.createdAt;
    const withinWindow = !windowDays || Date.now() - new Date(joinedAt).getTime() <= windowDays * 86_400_000;

    res.json({
      code,
      role: req.user.role,
      enabled: Boolean(settings.referral_enabled),
      // What a referral pays depends on who joins: a customer or a helper.
      rewards: rewardRates(settings).reward,
      // Older app builds read a single figure: the customer rate.
      rewardAmount: rewardFor(settings, ROLES.CUSTOMER),
      // The joining bonus their friend gets depends on the friend's own role.
      welcome: {
        customer: welcomeFor(settings, ROLES.CUSTOMER),
        helper: welcomeFor(settings, ROLES.HELPER),
      },
      // The single figure older app versions read.
      welcomeAmount: welcomeFor(settings, ROLES.CUSTOMER),
      // Customers: the most of any one booking the balance can pay.
      maxBookingPercent: maxBookingPercent(settings),
      balance,
      totals: {
        referrals: rows.filter((r) => REFERRAL_POINT_TYPES.includes(r.type)).length,
        earned,
        // Everything taken out, in any role: bookings, dues, payouts (less refunds).
        used: round2(earned - balance),
        available: balance,
      },
      history: rows.map((r) => ({
        id: String(r._id),
        at: r.createdAt,
        type: r.type,
        amount: round2(r.amount),
        name: firstName(r.counterpartyId?.name),
        taskCode: r.taskId?.code || '',
        // E.g. why a withdrawal was turned down.
        note: r.note || '',
      })),
      /** What they can do next — pay or withdraw — and with how much. */
      position,
      withdrawals: withdrawals.map(publicWithdrawal),
      canApply: Boolean(settings.referral_enabled) && !accounts.some((a) => a.referredBy) && withinWindow,
      referred: accounts.some((a) => a.referredBy),
      owedToPlatform: req.user.role === ROLES.HELPER ? position.owed : undefined,
    });
  }),
);

/** GET /api/referrals/check?code= — is this code usable by me, before I commit to it? */
router.get(
  '/check',
  wrap(async (req, res) => {
    const { referrer, code, welcome } = await checkReferralCode(req.user, req.query.code);
    res.json({ valid: true, code, referrerName: firstName(referrer.name), welcome });
  }),
);

/** POST /api/referrals/apply — join with a code. Once per account, at sign-up. */
router.post(
  '/apply',
  wrap(async (req, res) => {
    const result = await applyReferral(req.user, req.body.code);
    res.status(201).json({
      applied: true,
      welcome: result.welcome,
      referrerName: result.referrerName,
      balance: await referralBalance(req.user._id),
    });
  }),
);

/**
 * POST /api/referrals/settle — helpers only: settle up. What Pro Helper owes
 * them, then their referral balance, comes off what they owe.
 */
router.post(
  '/settle',
  wrap(async (req, res) => {
    if (req.user.role !== ROLES.HELPER) throw forbidden('Only helpers have dues to settle.');
    res.json(await settleUp(req.user));
  }),
);

/**
 * POST /api/referrals/withdraw { amount, upiId } — anyone: take referral
 * balance (and, for a helper, what Pro Helper owes them) out to UPI. An admin
 * sends it; until then it is held.
 */
router.post(
  '/withdraw',
  wrap(async (req, res) => {
    res.status(201).json(await requestWithdrawal(req.user, { amount: req.body.amount, upiId: req.body.upiId ?? '' }));
  }),
);

/** GET /api/referrals/withdrawals — their withdrawals and what happened to each. */
router.get(
  '/withdrawals',
  wrap(async (req, res) => {
    const ids = await personAccountIds(req.user);
    const rows = await RedemptionRequest.find({ userId: { $in: ids } }).sort({ createdAt: -1 }).limit(50).lean();
    await netWallet(req.user);
    res.json({ withdrawals: rows.map(publicWithdrawal), position: await moneyPosition(req.user) });
  }),
);

export default router;
