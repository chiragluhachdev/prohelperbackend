import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { User, HelperProfile, Address, HelperDocument, Otp } from '../models/index.js';
import { JWT_SECRET, ROLES, HELPER_APPROVAL } from '../config.js';
import { issueOtp, verifyOtp } from '../lib/otp.js';
import { signToken, verifyPassword, authenticate } from '../lib/auth.js';
import { wrap, badRequest, conflict, unauthorized, forbidden, accountBlocked } from '../lib/http.js';
import { notify } from '../lib/notify.js';
import { COMPLETE, discardDraftAccount } from '../lib/signup.js';

const router = Router();

const PHONE_RE = /^[6-9]\d{9}$/;
const normalisePhone = (raw) => String(raw || '').replace(/[^\d]/g, '').slice(-10);

/** POST /api/auth/otp/request — step 1 of every customer/helper sign-in. */
router.post(
  '/otp/request',
  wrap(async (req, res) => {
    const phone = normalisePhone(req.body.phone);
    if (!PHONE_RE.test(phone)) throw badRequest('Enter a valid 10-digit mobile number.', 'INVALID_PHONE');

    const blocked = await User.findOne({ phone, status: 'blocked' }).lean();
    if (blocked) throw accountBlocked(blocked.blockReason || 'This number has been blocked. Please contact support.');

    const result = await issueOtp(phone);
    res.json({ phone, ...result });
  }),
);

/**
 * POST /api/auth/otp/verify — step 2. Does not sign you in on its own: it
 * returns a short-lived ticket plus the roles this number already holds, so the
 * app can show "I'm a Customer / I'm a Helper" and then exchange it.
 */
router.post(
  '/otp/verify',
  wrap(async (req, res) => {
    const phone = normalisePhone(req.body.phone);
    const { code } = req.body;
    if (!PHONE_RE.test(phone)) throw badRequest('Enter a valid 10-digit mobile number.', 'INVALID_PHONE');
    if (!code) throw badRequest('Enter the OTP.', 'OTP_REQUIRED');

    await verifyOtp(phone, code);

    // A sign-up someone abandoned half-way is not an account yet: it is not
    // offered here, and picking that role again simply carries on with it.
    const accounts = await User.find({ phone, role: { $in: [ROLES.CUSTOMER, ROLES.HELPER, ROLES.PARTNER] }, ...COMPLETE })
      .select('role name status')
      .lean();

    const verificationToken = jwt.sign({ phone, purpose: 'role-select' }, JWT_SECRET, { expiresIn: '10m' });
    res.json({
      verified: true,
      phone,
      verificationToken,
      accounts: accounts.map((a) => ({ role: a.role, name: a.name, status: a.status })),
      // Becoming a referral partner is a first-sign-up choice only (see /session).
      canBePartner: accounts.length === 0 || accounts.some((a) => a.role === ROLES.PARTNER),
    });
  }),
);

/** POST /api/auth/session — exchange the ticket for a real session in one role. */
router.post(
  '/session',
  wrap(async (req, res) => {
    const { verificationToken, role } = req.body;
    if (![ROLES.CUSTOMER, ROLES.HELPER, ROLES.PARTNER].includes(role)) {
      throw badRequest('Choose a valid role.', 'INVALID_ROLE');
    }

    let payload;
    try {
      payload = jwt.verify(verificationToken, JWT_SECRET);
    } catch {
      throw unauthorized('Verification expired. Please request a new OTP.');
    }
    if (payload.purpose !== 'role-select') throw unauthorized('Invalid verification token.');

    const phone = payload.phone;
    let user = await User.findOne({ phone, role });
    let isNew = false;

    if (!user) {
      /*
       * A referral partner is someone new to Pro Helper — a guard, a society
       * representative. A number that already books or works here keeps the
       * code it has, so it cannot also open a partner account and get a
       * second one. (A partner may later start booking or working; the code
       * and its money follow them — see lib/referral.js.)
       */
      if (role === ROLES.PARTNER && (await User.exists({ phone, role: { $in: [ROLES.CUSTOMER, ROLES.HELPER] }, ...COMPLETE }))) {
        throw conflict(
          'This number already has a Pro Helper account, so it cannot also be a referral partner. Your referral code is on the Refer & Earn screen.',
          'PARTNER_NOT_ALLOWED',
        );
      }
      // A draft until the role's details are filled in (see lib/signup.js).
      user = await User.create({ phone, role, name: '', signupComplete: false });
      isNew = true;
      if (role === ROLES.HELPER) {
        await HelperProfile.create({ userId: user._id, approvalStatus: HELPER_APPROVAL.DRAFT });
      }
    }

    if (user.status === 'blocked') {
      throw accountBlocked(user.blockReason);
    }

    user.lastLoginAt = new Date();
    await user.save();

    res.json({ token: signToken(user), isNew, user: publicUser(user) });
  }),
);

/**
 * POST /api/auth/signup/cancel — the person backed out of sign-up (or the app
 * was closed before they finished). Their draft account and anything it
 * collected is removed, so it never shows up anywhere. A finished account is
 * refused: leaving one is "sign out", not this.
 */
router.post(
  '/signup/cancel',
  authenticate,
  wrap(async (req, res) => {
    if (req.user.signupComplete !== false) {
      throw conflict('This account is already set up — sign out instead.', 'SIGNUP_COMPLETE');
    }
    await discardDraftAccount(req.user._id);
    res.json({ ok: true });
  }),
);

/** POST /api/auth/admin/login — the web dashboard only. Never OTP. */
router.post(
  '/admin/login',
  wrap(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!email || !password) throw badRequest('Enter your email and password.', 'MISSING_CREDENTIALS');

    const user = await User.findOne({ email, role: ROLES.ADMIN }).select('+passwordHash');
    if (!user || !verifyPassword(password, user.passwordHash)) {
      throw unauthorized('Incorrect email or password.');
    }
    if (user.status === 'blocked') throw forbidden('This admin account is disabled.');

    user.lastLoginAt = new Date();
    await user.save();
    res.json({ token: signToken(user), user: publicUser(user) });
  }),
);

/** GET /api/auth/me — whatever the app needs to decide which screen to show. */
router.get(
  '/me',
  authenticate,
  wrap(async (req, res) => {
    const user = req.user;
    const body = { user: publicUser(user) };

    if (user.role === ROLES.CUSTOMER) {
      const addresses = await Address.find({ userId: user._id, active: true }).sort({ isDefault: -1 }).lean();
      body.addresses = addresses;
      body.profileComplete = Boolean(user.name && addresses.length);
    }

    if (user.role === ROLES.HELPER) {
      const profile = await HelperProfile.findOne({ userId: user._id });
      const docCount = await HelperDocument.countDocuments({ helperId: user._id });
      body.profile = profile ? profile.toObject() : null;
      body.checklist = profile ? profile.checklist(docCount) : null;
      body.documentCount = docCount;
    }

    res.json(body);
  }),
);

/* ------------------------------------------------------------ change number */

/*
 * The code is tied to the account asking for the change, not just to the new
 * number. Otherwise a code sent for one person's change could be used to
 * complete someone else's, by anyone who could see that phone.
 */
const phoneChangePurpose = (user) => `phone_change:${user._id}`;

/** Checks shared by both steps: shape, not a no-op, not someone else's. */
async function assertPhoneAvailable(user, phone) {
  if (!PHONE_RE.test(phone)) throw badRequest('Enter a valid 10-digit mobile number.', 'INVALID_PHONE');
  if (phone === user.phone) throw badRequest('That is already your number.', 'SAME_PHONE');

  // Unique per role, as at sign-up: being a customer on a number does not stop
  // you being a helper on it, but two helpers cannot share one.
  const taken = await User.exists({ phone, role: user.role, _id: { $ne: user._id } });
  if (taken) throw conflict('Another account already uses this number.', 'PHONE_TAKEN');
}

/** POST /api/auth/phone/request — send a code to the number the user wants. */
router.post(
  '/phone/request',
  authenticate,
  wrap(async (req, res) => {
    const phone = normalisePhone(req.body.phone);
    await assertPhoneAvailable(req.user, phone);
    const result = await issueOtp(phone, { role: req.user.role, purpose: phoneChangePurpose(req.user) });
    res.json({ ...result, phone });
  }),
);

/** POST /api/auth/phone/verify — the code checks out; the number becomes theirs. */
router.post(
  '/phone/verify',
  authenticate,
  wrap(async (req, res) => {
    const phone = normalisePhone(req.body.phone);
    // Checked again: the number may have been taken between the two steps.
    await assertPhoneAvailable(req.user, phone);

    /*
     * There must be a live request from THIS account for THIS number. Dummy
     * auth accepts any six digits, so without this a single call could move
     * any account onto any free number — the relaxed code check is meant to
     * skip the SMS, not the step that proves the change was asked for.
     */
    const purpose = phoneChangePurpose(req.user);
    const pending = await Otp.exists({ phone, purpose, consumedAt: null, expiresAt: { $gt: new Date() } });
    if (!pending) throw badRequest('Please request a new OTP.', 'OTP_NOT_FOUND');

    await verifyOtp(phone, req.body.code, purpose);

    const previous = req.user.phone;
    req.user.phone = phone;
    req.user.previousPhones = [
      ...(req.user.previousPhones || []),
      { phone: previous, changedAt: new Date() },
    ].slice(-10);

    try {
      await req.user.save();
    } catch (err) {
      // The unique index is the final word if two changes race for one number.
      if (err?.code === 11000) throw conflict('Another account already uses this number.', 'PHONE_TAKEN');
      throw err;
    }

    await notify(req.user._id, 'PHONE_CHANGED', 'Phone number updated',
      `Your account now uses +91 ${phone}.`, { phone: `+91 ${phone}` });

    res.json({ user: publicUser(req.user) });
  }),
);

/** PUT /api/auth/fcm-token — update the push token for the current device. */
router.put(
  '/fcm-token',
  authenticate,
  wrap(async (req, res) => {
    const token = String(req.body.token || '').trim();
    if (!token) throw badRequest('Token is required.', 'MISSING_TOKEN');

    /* A token identifies a device, not a person. If this phone was signed in
       as another helper before, that account must stop receiving its alerts —
       otherwise one phone rings for two people's jobs. */
    await User.updateMany({ fcmToken: token, _id: { $ne: req.user._id } }, { $set: { fcmToken: null } });

    req.user.fcmToken = token;
    await req.user.save();
    res.json({ success: true });
  }),
);

export function publicUser(user) {
  return {
    id: String(user._id),
    phone: user.phone,
    role: user.role,
    name: user.name,
    email: user.email,
    photoUrl: user.photoUrl,
    status: user.status,
    createdAt: user.createdAt,
    // false while sign-up is still being filled in
    signupComplete: user.signupComplete !== false,
  };
}

export default router;
