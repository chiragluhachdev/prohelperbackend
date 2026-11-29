import { Category, Service } from '../models/index.js';

/**
 * The services customers can see and book right now: switched on themselves,
 * and filed under a category that is live — not switched off, not "coming
 * soon". Switching a category off takes all of its services with it.
 * (A service whose category is not a real one is still shown: hiding it would
 * make a typo in the admin panel silently empty the app.)
 */
export async function bookableServiceFilter(extra = {}) {
  const hidden = await Category.find({ $or: [{ active: false }, { comingSoon: true }] }).select('name').lean();
  const filter = { active: true, ...extra };
  if (hidden.length) filter.category = { $nin: hidden.map((c) => c.name) };
  return filter;
}

export async function bookableServices(extra = {}) {
  return Service.find(await bookableServiceFilter(extra)).sort({ sortOrder: 1, name: 1 }).lean();
}
