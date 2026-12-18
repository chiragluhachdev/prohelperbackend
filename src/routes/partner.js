import { Router } from 'express';

import { User, ReferralEntry, RedemptionRequest, Task } from '../models/index.js';
import { ROLES } from '../config.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { wrap, badRequest, conflict } from '../lib/http.js';
import { getSettings } from '../lib/settings.js';
import {
  ensureReferralCode, personAccountIds, REFERRAL_EARNING_TYPES, REFERRAL_POINT_TYPES, referralBalance, rewardFor, rewardRates,
} from '../lib/referral.js';
import { publicWithdrawal, requestWithdrawal } from '../lib/money.js';
import { upload, uploadBuffer } from '../lib/cloudinary.js';
import { publicUser } from './auth.js';

const router = Router();
router.use(authenticate, requireRole(ROLES.PARTNER));

const round2 = (n) => Math.round((n || 0) * 100) / 100;
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/**
 * PUT /api/partner/profile
 */
router.put(
  '/profile',
  wrap(async (req, res) => {
    const name = String(req.body.name || '').trim();
    if (!name) throw badRequest('Name is required.', 'MISSING_NAME');
    
    req.user.name = name;
    // A partner needs nothing more than a name: sign-up is finished.
    req.user.signupComplete = true;
    await req.user.save();
    // The code is built from the name, so hand it out now — the dashboard the
    // partner lands on next must never show an empty code or share a broken link.
    await ensureReferralCode(req.user);

    res.json({ success: true, user: publicUser(req.user) });
  })
);

/**
 * POST /api/partner/profile/photo
 */
router.post(
  '/profile/photo',
  upload.single('file'),
  wrap(async (req, res) => {
    if (!req.file) throw badRequest('Choose a photo to upload.', 'FILE_REQUIRED');
    const result = await uploadBuffer(req.file.buffer, {
      folder: 'prohelper/partners',
      publicId: `partner_${req.user._id}`,
      resourceType: 'image',
    });
    req.user.photoUrl = result.secure_url;
    req.user.photoPublicId = result.public_id;
    await req.user.save();
    res.json({ success: true, user: publicUser(req.user) });
  })
);

/**
 * GET /api/partner/dashboard
 */
router.get(
  '/dashboard',
  wrap(async (req, res) => {
    const settings = await getSettings();
    const code = await ensureReferralCode(req.user);
    // The code and the money belong to the person, not to this one role.
    const ids = await personAccountIds(req.user);

    // Get all users who joined with this partner's code
    const referredUsers = await User.find({ referredBy: { $in: ids } })
      .select('name role status referralRewardEarned createdAt')
      .sort({ createdAt: -1 })
      .lean();

    const balance = await referralBalance(req.user._id);

    // Get ledger (wallet transactions)
    const ledger = await ReferralEntry.find({ userId: { $in: ids } })
      .populate('counterpartyId', 'name')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    // Get redemption requests
    const redemptions = await RedemptionRequest.find({ userId: { $in: ids } })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    // What each referral pays depends on whether a customer or a helper joined.
    const rates = rewardRates(settings);
    const rewardAmount = rates.reward.helper;
    // What each referral really paid, so changing the rate never rewrites history.
    const paidFor = new Map(
      ledger.filter((r) => REFERRAL_POINT_TYPES.includes(r.type) && r.counterpartyId)
        .map((r) => [String(r.counterpartyId._id || r.counterpartyId), round2(r.amount)]),
    );

    const sum = (types) => round2(ledger.filter((r) => types.includes(r.type)).reduce((t, r) => t + r.amount, 0));
    const earned = sum(REFERRAL_EARNING_TYPES);
    const redeemed = round2(-sum(['BOOKING_REDEMPTION', 'DUES_SETTLEMENT', 'BOOKING_REFUND', 'PARTNER_REDEMPTION']));
    
    // Total pending from referred users who haven't completed a booking
    const pendingReferrals = referredUsers.filter((u) => !u.referralRewardEarned);
    const pendingRewards = round2(pendingReferrals.reduce((t, u) => t + rewardFor(settings, u.role), 0));

    res.json({
      code,
      enabled: Boolean(settings.referral_enabled),
      rewardAmount,
      rewards: rates.reward,
      welcome: rates.welcome,
      balance,
      totals: {
        totalReferrals: referredUsers.length,
        successfulReferrals: referredUsers.filter(u => u.referralRewardEarned).length,
        earned,
        redeemed,
        pendingRewards,
      },
      history: referredUsers.map(u => ({
        id: String(u._id),
        date: u.createdAt,
        name: firstName(u.name),
        role: u.role,
        status: u.referralRewardEarned ? 'Completed' : 'Pending',
        reward: u.referralRewardEarned ? paidFor.get(String(u._id)) ?? rewardFor(settings, u.role) : 0,
      })),
      ledger: ledger.map(r => ({
        id: String(r._id),
        date: r.createdAt,
        type: r.type,
        amount: round2(r.amount),
        name: firstName(r.counterpartyId?.name),
        note: r.note,
      })),
      redemptions: redemptions.map((r) => ({
        ...publicWithdrawal(r),
        date: r.createdAt,
        // An admin's reason for turning it down, so the partner knows why.
        rejectionReason: r.rejectionReason || '',
      }))
    });
  })
);

/**
 * POST /api/partner/redeem
 */
router.post(
  '/redeem',
  wrap(async (req, res) => {
    const { amount, paymentDetails, upiId } = req.body;
    // The same withdrawal every role uses: held now, sent (or returned) by an admin.
    await requestWithdrawal(req.user, upiId !== undefined ? { amount, upiId } : { amount, paymentDetails });
    res.json({ success: true, balance: await referralBalance(req.user._id) });
  })
);

export default router;
