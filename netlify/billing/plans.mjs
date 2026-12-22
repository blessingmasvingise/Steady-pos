// ==========================================
// STEADY CORE POS PLANS (server copy)
// ==========================================
// The same numbers are in app.js (STEADY_PLANS and the billing helpers): change both together.
// Prices are US dollars per branch for 30 days.

export const PLANS = {
  starter:  { name: 'Starter',  price: 10 },
  business: { name: 'Business', price: 18 },
  pro:      { name: 'Pro',      price: 25 }
};

export const TRIAL_DAYS = 5;
export const GRACE_DAYS = 3;   // after the paid-until date the shop can still sell for this long
export const PERIOD_DAYS = 30; // one payment buys this many days
export const MAX_BRANCHES = 50;

const DAY = 86400000;

export function monthlyPrice(plan, branches) {
  return Math.round(PLANS[plan].price * branches * 100) / 100;
}

// A shop on a known plan (or exempt) is billed; older records from before billing are not
export function billingStarted(tenant) {
  return !!tenant && (tenant.billingExempt === true || tenant.plan === 'trial' || !!PLANS[tenant.plan]);
}

// Can the shop use Pro features (the WhatsApp assistant) right now? Exempt shops and
// trials can; so can shops from before billing started, until they are moved onto it.
export function hasProAccess(tenant, now = new Date()) {
  if (!tenant || tenant.status !== 'active') return false;
  if (!billingStarted(tenant) || tenant.billingExempt === true) return true;
  const end = toDate(tenant.paidUntil);
  if (!end || now.getTime() >= end.getTime() + GRACE_DAYS * DAY) return false;
  return tenant.plan === 'trial' || tenant.plan === 'pro';
}

// After paying for `plan` on `branches` branches: 30 days from now, plus whatever was left
// of the old plan. Trial days are kept as they are; days left on a paid plan are turned into
// days on the new plan at the new price (so moving up gives fewer days, moving down more).
export function newPaidUntil(tenant, plan, branches, now = new Date()) {
  const end = toDate(tenant && tenant.paidUntil);
  let extra = 0;
  if (end && end.getTime() > now.getTime()) {
    const left = end.getTime() - now.getTime();
    if (tenant.plan === 'trial') extra = left;
    else if (PLANS[tenant.plan]) {
      const oldRate = monthlyPrice(tenant.plan, Math.max(1, Number(tenant.branchesPaid) || 1));
      extra = left * oldRate / monthlyPrice(plan, branches);
    }
  }
  extra = Math.min(extra, 365 * DAY);
  return new Date(now.getTime() + PERIOD_DAYS * DAY + Math.floor(extra));
}

export function toDate(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate();
  const d = new Date(value);
  return isNaN(d) ? null : d;
}
