// ==========================================
// PLAN PAYMENTS (Netlify Function) — https://<site>/api/billing
// ==========================================
// A shop owner picks a plan in the POS (Plan & Billing) and pays through Paynow, by EcoCash /
// OneMoney on their phone or on Paynow's payment page. Only this function changes a shop's
// plan after a payment, and only once Paynow itself says the money arrived.
//
//   POST {action:'start', plan, branches, method, phone}   from the POS (signed-in shop)
//   POST {action:'check', id}                               from the POS, every few seconds
//   POST ?result=<payment id>                               from Paynow when a payment changes
//
// Netlify → Site configuration → Environment variables (never in the code):
//   PAYNOW_INTEGRATION_ID, PAYNOW_INTEGRATION_KEY   Paynow → Receive Payments → integration keys
//   PAYNOW_AUTH_EMAIL      optional: while the Paynow integration is in test mode, Paynow only
//                          accepts its owner's email here
//   FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY   the same ones the WhatsApp assistant uses

import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { PLANS, MAX_BRANCHES, monthlyPrice, newPaidUntil } from '../billing/plans.mjs';
import { createPaynow } from '../billing/paynow.mjs';

export const config = { path: '/api/billing' };

export default async (req, _context, deps = {}) => {
  const env = process.env;
  const url = new URL(req.url);
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const missing = ['PAYNOW_INTEGRATION_ID', 'PAYNOW_INTEGRATION_KEY']
    .concat(deps.db ? [] : ['FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']).filter(k => !env[k]);
  if (missing.length) {
    console.error('Plan payments are not set up. Missing:', missing.join(', '));
    return json({ error: 'Online payments are not switched on yet. Please pay by sending EcoCash, or contact Steady Core.' }, 503);
  }

  const db = deps.db || firestore(env);
  const paynow = deps.paynow || createPaynow({ id: env.PAYNOW_INTEGRATION_ID, key: env.PAYNOW_INTEGRATION_KEY });
  const now = deps.now || new Date();

  // Paynow saying a payment changed. It is only a nudge: we ask Paynow ourselves.
  if (url.searchParams.has('result')) {
    try { await settle(db, paynow, url.searchParams.get('result'), now); }
    catch (e) { console.error('Could not settle payment', url.searchParams.get('result'), e); }
    return new Response('OK', { status: 200 });
  }

  let user;
  try {
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    user = await (deps.verifyToken || (t => getAuth().verifyIdToken(t)))(token);
  } catch (e) {
    return json({ error: 'Please sign in again with the shop email.' }, 401);
  }

  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'Bad request' }, 400); }

  try {
    if (body.action === 'start') return await start(db, paynow, user, body, { env, origin: env.URL || url.origin, now });
    if (body.action === 'check') return await check(db, paynow, user, String(body.id || ''), now);
    return json({ error: 'Bad request' }, 400);
  } catch (e) {
    console.error('Billing failed', body.action, e);
    return json({ error: 'Something went wrong talking to Paynow. Please try again in a minute.' }, 502);
  }
};

async function start(db, paynow, user, body, { env, origin, now }) {
  const plan = String(body.plan || '');
  const branches = Number(body.branches);
  const method = String(body.method || '');
  if (!PLANS[plan]) return json({ error: 'Choose a plan.' }, 400);
  if (!Number.isInteger(branches) || branches < 1 || branches > MAX_BRANCHES) return json({ error: `Branches must be between 1 and ${MAX_BRANCHES}.` }, 400);
  if (!['ecocash', 'onemoney', 'web'].includes(method)) return json({ error: 'Choose how to pay.' }, 400);

  let phone = '';
  if (method !== 'web') {
    phone = localPhone(body.phone);
    if (!phone) return json({ error: 'Enter the mobile number to pay from, e.g. 077 123 4567.' }, 400);
  }

  const tenantSnap = await db.collection('tenants').doc(user.uid).get();
  if (!tenantSnap.exists) return json({ error: 'This shop has no account record yet. Sign in again.' }, 404);
  const tenant = tenantSnap.data();
  if (tenant.status === 'suspended') return json({ error: 'This shop is suspended. Please contact Steady Core.' }, 403);
  if (tenant.billingExempt === true) return json({ error: 'This shop does not pay for a plan.' }, 400);

  const amount = monthlyPrice(plan, branches);
  const ref = db.collection('payments').doc();
  const payment = {
    reference: 'SC' + ref.id,
    amount,
    // Plain words only: Paynow's hash is worked out on these exact characters
    info: `SteadyCorePOS-${PLANS[plan].name}-${branches}-branch`,
    email: env.PAYNOW_AUTH_EMAIL || user.email || tenant.email,
    resultUrl: `${origin}/api/billing?result=${ref.id}`,
    returnUrl: `${origin}/?payment=${ref.id}`
  };

  await ref.set({
    tenantId: user.uid,
    businessName: tenant.businessName || '',
    plan, branches, amount, currency: 'USD', method,
    phone,
    reference: payment.reference,
    status: 'starting',
    createdAt: FieldValue.serverTimestamp()
  });

  const reply = method === 'web' ? await paynow.startWeb(payment) : await paynow.startMobile(payment, phone, method);
  if (!reply.ok) {
    await ref.update({ status: 'failed', error: reply.error });
    return json({ error: 'Paynow could not start the payment: ' + reply.error }, 400);
  }
  await ref.update({ status: 'waiting', pollUrl: reply.pollUrl });
  return json({ id: ref.id, amount, redirectUrl: reply.redirectUrl || '', instructions: reply.instructions || '' });
}

async function check(db, paynow, user, id, now) {
  if (!/^[A-Za-z0-9]{10,40}$/.test(id)) return json({ error: 'Unknown payment' }, 404);
  const snap = await db.collection('payments').doc(id).get();
  if (!snap.exists || snap.data().tenantId !== user.uid) return json({ error: 'Unknown payment' }, 404);
  const payment = await settle(db, paynow, id, now);
  return json({
    status: payment.status,
    amount: payment.amount,
    plan: payment.plan,
    branches: payment.branches,
    paidUntil: payment.paidUntil ? payment.paidUntil.toDate().toISOString() : null
  });
}

// Asks Paynow about the payment and, the first time it is paid, moves the shop onto the plan.
// Safe to run any number of times, from Paynow's nudge and the POS at once.
export async function settle(db, paynow, id, now) {
  if (!/^[A-Za-z0-9]{10,40}$/.test(String(id))) return {};
  const payRef = db.collection('payments').doc(id);
  const snap = await payRef.get();
  if (!snap.exists) return {};
  const payment = snap.data();
  if (['paid', 'failed', 'review'].includes(payment.status) || !payment.pollUrl) return payment;

  const result = await paynow.poll(payment.pollUrl);
  if (result.state === 'failed') {
    await payRef.update({ status: 'failed', paynowStatus: result.status, checkedAt: FieldValue.serverTimestamp() });
    return Object.assign(payment, { status: 'failed' });
  }
  if (result.state !== 'paid') {
    await payRef.update({ paynowStatus: result.status, checkedAt: FieldValue.serverTimestamp() });
    return payment;
  }
  if (Math.abs(result.amount - payment.amount) > 0.005 || result.reference !== payment.reference) {
    // Should never happen; Steady Core sorts it out by hand from Super Admin → Payments
    console.error('Paynow paid amount or reference does not match', id, result);
    await payRef.update({ status: 'review', paynowStatus: result.status, paynowAmount: result.amount, paynowReference: result.paynowReference });
    return Object.assign(payment, { status: 'review' });
  }

  return db.runTransaction(async tx => {
    const fresh = (await tx.get(payRef)).data();
    if (fresh.status === 'paid') return fresh;
    const tenantRef = db.collection('tenants').doc(fresh.tenantId);
    const tenant = (await tx.get(tenantRef)).data() || {};
    const paidUntil = Timestamp.fromDate(newPaidUntil(tenant, fresh.plan, fresh.branches, now));
    const update = {
      plan: fresh.plan, branchesPaid: fresh.branches, paidUntil,
      lastPaymentId: id, lastPaymentAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(), updatedBy: 'paynow'
    };
    if (tenant.status === 'pending') update.status = 'active';
    tx.update(tenantRef, update);
    const done = { status: 'paid', paidUntil, paynowReference: result.paynowReference, paynowStatus: result.status, paidAt: FieldValue.serverTimestamp() };
    tx.update(payRef, done);
    return Object.assign(fresh, done);
  });
}

// "077 123 4567", "+263 77 123 4567" → "0771234567" (Zimbabwe mobile numbers only)
export function localPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('263')) digits = '0' + digits.slice(3);
  else if (digits.length === 9 && digits.startsWith('7')) digits = '0' + digits;
  return /^07\d{8}$/.test(digits) ? digits : '';
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

// Settings pasted with the quotation marks from the key file still work
function unquote(value) {
  const v = String(value).trim();
  return /^".*"$/s.test(v) ? v.slice(1, -1) : v;
}

function firestore(env) {
  if (!getApps().length) {
    initializeApp({
      credential: cert({
        projectId: env.FIREBASE_PROJECT_ID || 'steadycore-pos',
        clientEmail: unquote(env.FIREBASE_CLIENT_EMAIL),
        privateKey: unquote(env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, '\n')
      })
    });
  }
  return getFirestore();
}
