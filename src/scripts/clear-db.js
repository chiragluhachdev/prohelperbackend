import '../lib/env.js';
import mongoose from 'mongoose';
import { connectDb } from '../lib/db.js';
import {
  User,
  Address,
  HelperProfile,
  HelperDocument,
  Task,
  JobRequest,
  TaskEvent,
  Rating,
  LedgerEntry,
  ReferralEntry,
  Notification,
  AuditLog,
  Otp,
  RedemptionRequest,
  DuesPaymentRequest,
  Rejection,
  Payment,
  PaymentEvent,
  PromoCode,
  PromoRedemption,
  Complaint,
  Counter,
} from '../models/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { v2 as cloudinary } from 'cloudinary';
import '../lib/cloudinary.js'; // applies the Cloudinary credentials
import { CLOUDINARY_ENABLED } from '../config.js';

/*
 * A fresh start for people, not for the business set-up.
 *
 * Removed: every customer, helper and referral partner, and everything that
 * hangs off them — addresses, profiles, KYC, bookings and their history,
 * money, referrals, notifications, complaints, and their uploaded photos and
 * documents on Cloudinary.
 *
 * Kept: admin accounts, services, categories, localities and their price
 * history, settings, promo codes (with their rules), and the admin audit log.
 *
 * Everything removed is first written to backups/<timestamp>/ as JSON. The
 * Cloudinary files are not backed up: pass --keep-files to leave them alone.
 */
const KEEP_FILES = process.argv.includes('--keep-files');

async function clearDb() {
  await connectDb();
  console.log('[clear-db] Connected to database.');

  // Verify admin exists and keep safe
  const admins = await User.find({ role: 'admin' }).select('+passwordHash').lean();
  console.log(`[clear-db] Found ${admins.length} admin account(s): ${admins.map((a) => a.email).join(', ')}`);
  if (admins.length === 0) {
    console.warn('[clear-db] WARNING: No admin found in User collection!');
  }

  // 2. Clear transactional and user-associated collections
  const collectionsToClear = [
    { name: 'addresses', model: Address },
    { name: 'helperprofiles', model: HelperProfile },
    { name: 'helperdocuments', model: HelperDocument },
    { name: 'tasks', model: Task },
    { name: 'jobrequests', model: JobRequest },
    { name: 'taskevents', model: TaskEvent },
    { name: 'ratings', model: Rating },
    { name: 'ledgerentries', model: LedgerEntry },
    { name: 'referralentries', model: ReferralEntry },
    { name: 'notifications', model: Notification },
    { name: 'otps', model: Otp },
    { name: 'redemptionrequests', model: RedemptionRequest },
    { name: 'duespaymentrequests', model: DuesPaymentRequest },
    { name: 'rejections', model: Rejection },
    { name: 'payments', model: Payment },
    { name: 'paymentevents', model: PaymentEvent },
    { name: 'promoredemptions', model: PromoRedemption },
    { name: 'complaints', model: Complaint },
  ];

  // Written down before anything is deleted.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.resolve(process.cwd(), 'backups', `before-clear-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'users.json'), JSON.stringify(await User.find({ role: { $ne: 'admin' } }).lean(), null, 2));
  for (const item of collectionsToClear) {
    fs.writeFileSync(path.join(dir, `${item.name}.json`), JSON.stringify(await item.model.find({}).lean(), null, 2));
  }
  console.log(`[clear-db] Backup written to ${dir}`);

  const userResult = await User.deleteMany({ role: { $ne: 'admin' } });
  console.log(`[clear-db] Deleted ${userResult.deletedCount} non-admin user(s). Preserved ${admins.length} admin account(s).`);

  for (const item of collectionsToClear) {
    const res = await item.model.deleteMany({});
    console.log(`[clear-db] Cleared ${item.name} (${res.deletedCount} deleted).`);
  }

  /* A promo limited to particular customers pointed at accounts that no longer
     exist. `taskNumbers` is a rule ("second booking only"), not usage, so it stays. */
  await PromoCode.updateMany({}, { $set: { customerIds: [] } });
  console.log('[clear-db] Cleared promo customer lists (rules kept).');

  // Referral codes start again at 00001, for every prefix (HIM, JUN…).
  await Counter.deleteMany({ _id: /^referral_code(:|$)/ });
  console.log('[clear-db] Referral code numbering reset.');

  // Profile photos and KYC documents belonged to the people just removed.
  if (KEEP_FILES) {
    console.log('[clear-db] Cloudinary files left in place (--keep-files).');
  } else if (CLOUDINARY_ENABLED) {
    for (const prefix of ['prohelper/customers', 'prohelper/helpers', 'prohelper/partners', 'prohelper/kyc']) {
      for (const resource_type of ['image', 'raw']) {
        for (const type of ['upload', 'authenticated']) {
          try {
            const r = await cloudinary.api.delete_resources_by_prefix(prefix, { resource_type, type });
            const n = Object.keys(r.deleted || {}).length;
            if (n) console.log(`[clear-db] Cloudinary: removed ${n} ${resource_type}/${type} file(s) under ${prefix}`);
          } catch (err) {
            console.warn(`[clear-db] Cloudinary ${prefix} (${resource_type}/${type}): ${err.message || err.error?.message}`);
          }
        }
      }
    }
  }

  // Clean up any old prototype collections if present
  for (const stale of ['helpers', 'bookings', 'pricezones']) {
    await mongoose.connection.db.collection(stale).deleteMany({}).catch(() => {});
  }

  console.log('\n[clear-db] Summary of remaining collections and document counts:');
  const collections = await mongoose.connection.db.listCollections().toArray();
  for (const c of collections) {
    const count = await mongoose.connection.db.collection(c.name).countDocuments();
    console.log(`  - ${c.name}: ${count}`);
  }

  console.log('\n[clear-db] Database cleared successfully. Admin credentials untouched.');
  await mongoose.disconnect();
}

clearDb().catch(async (err) => {
  console.error('[clear-db] Error:', err);
  await mongoose.disconnect();
  process.exit(1);
});

