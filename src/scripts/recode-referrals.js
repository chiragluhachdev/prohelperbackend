import '../lib/env.js';
import mongoose from 'mongoose';
import { connectDb } from '../lib/db.js';
import { Counter, User } from '../models/index.js';
import { ROLES } from '../config.js';
import { codePrefix, CODE_RE } from '../lib/referral.js';

/**
 * Moves every referral code to the HIM001 format and to one code per person.
 *
 *   npm run referral:recode            — show what would change, touch nothing
 *   npm run referral:recode -- --apply — do it
 *
 * Safe to run more than once: a person whose code is already in the new
 * format keeps it. Who referred whom is stored by account id, never by code,
 * so changing a code moves no money and breaks no referral. A code someone
 * has already printed or shared in the old format stops working, though —
 * run this before codes go out, not after.
 */
const apply = process.argv.includes('--apply');
const PERSON_ROLES = [ROLES.CUSTOMER, ROLES.HELPER, ROLES.PARTNER];

async function main() {
  await connectDb();

  const users = await User.find({ role: { $in: PERSON_ROLES } })
    .select('_id phone role name referralCode createdAt')
    .sort({ createdAt: 1 })
    .lean();

  // One person per number; accounts without a number stand alone.
  const people = new Map();
  for (const u of users) {
    const key = u.phone || String(u._id);
    if (!people.has(key)) people.set(key, []);
    people.get(key).push(u);
  }

  // Carry on after the highest number already in use, so nothing collides.
  let seq = (await Counter.findById('referral_code').lean())?.seq || 0;
  for (const u of users) {
    if (CODE_RE.test(u.referralCode || '')) seq = Math.max(seq, Number(u.referralCode.slice(3)));
  }

  const plan = []; // { keep: user, code, clear: [users] }
  for (const accounts of people.values()) {
    const withCode = accounts.filter((a) => a.referralCode);
    const named = accounts.find((a) => a.name?.trim());
    const current = withCode.find((a) => CODE_RE.test(a.referralCode));
    // The code stays on the account that already has one (partners first), else the oldest named one.
    const owner = current || withCode.find((a) => a.role === ROLES.PARTNER) || withCode[0] || named;
    if (!owner) continue; // nobody named yet — they get a code when they first need one

    const code = current ? current.referralCode : null;
    const clear = withCode.filter((a) => String(a._id) !== String(owner._id));
    if (code && !clear.length) continue; // already right
    if (!code && !(owner.name || named?.name)) continue;
    plan.push({ owner, name: owner.name || named.name, code, clear });
  }

  for (const p of plan) {
    if (!p.code) p.code = `${codePrefix(p.name)}${String(++seq).padStart(3, '0')}`;
  }

  console.log(`[recode] ${plan.length} ${plan.length === 1 ? 'person' : 'people'} to update${apply ? '' : ' (dry run — add --apply to write)'}`);
  for (const p of plan) {
    const old = [p.owner.referralCode, ...p.clear.map((c) => c.referralCode)].filter(Boolean).join(', ') || '—';
    console.log(`  ${p.owner.phone || p.owner._id}  ${p.owner.name || ''} [${p.owner.role}]  ${old}  →  ${p.code}`);
  }
  if (!apply || !plan.length) return;

  for (const p of plan) {
    // Free the old codes first: the unique index would refuse a move otherwise.
    const ids = [p.owner._id, ...p.clear.map((c) => c._id)];
    await User.updateMany({ _id: { $in: ids } }, { $unset: { referralCode: '' } });
    await User.updateOne({ _id: p.owner._id }, { $set: { referralCode: p.code } });
  }
  await Counter.updateOne({ _id: 'referral_code' }, { $max: { seq } }, { upsert: true });
  console.log('[recode] done');
}

main()
  .catch((err) => {
    console.error('[recode] failed:', err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
