// ==========================================
// SHIFT REPORTS ON WHATSAPP (Netlify Function) — https://<site>/api/shift-notify
// ==========================================
// When a shift is opened or closed, the POS asks this function to send the report to every phone
// linked to the shop (Admin Settings → WhatsApp). The POS only says which record it saved: the
// report is read from the database here, so a till can't send made-up figures, and each record
// is sent once to each phone.
//
// WhatsApp only lets the assistant send a normal message to someone who messaged it in the last
// 24 hours. Outside that window (SMS Localhost answers 409) the report waits on the phone's list, and
// the assistant delivers it when they next message (sendMissedShifts in whatsapp/assistant.mjs).
// If WhatsApp itself had trouble the report waits there too, and the 502 tells the POS to try again.
//
//   POST {entryId}  with  Authorization: Bearer <the shop's Firebase ID token>
//     →  {sent, windowClosed, failed}   (status 502: try again later)
//
// Uses the same settings as the WhatsApp webhook (netlify/functions/whatsapp.mjs).

import { firestore, adminAuth, FIREBASE_SETTINGS } from '../shared/firebase.mjs';
import { providerFor } from './whatsapp.mjs';
import { shiftReportText, currencySymbol, addMissedShifts, takeMissedShifts } from '../whatsapp/assistant.mjs';
import { hasProAccess } from '../billing/plans.mjs';

export const config = { path: '/api/shift-notify' };

const SHIFT_TYPES = ['Shift Open', 'Shift Close'];
const MAX_TRIES = 6;           // after this the report only waits for the phone's next message
const SEND_TIMEOUT_MS = 7000;  // a service that hangs must not use up this function's time

// Worth another try: no answer, too busy, or a fault on their side
const isTemporary = e => !e.status || e.status === 408 || e.status === 429 || e.status >= 500;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('No answer in time')), ms); })])
    .finally(() => clearTimeout(timer));
}

export default async (req, _context, deps = {}) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const env = process.env;
  const provider = deps.provider || providerFor(env, deps.fetchImpl);
  const missing = (deps.provider ? [] : provider.required).concat(deps.db ? [] : FIREBASE_SETTINGS).filter(k => !env[k]);
  if (missing.length) {
    console.error('Shift reports on WhatsApp are not set up. Missing:', missing.join(', '));
    return json({ error: 'WhatsApp is not switched on.' }, 503);
  }
  const db = deps.db || firestore(env);
  const now = deps.now || new Date();
  const tz = env.WA_TIMEZONE || 'Africa/Harare';

  let uid;
  try {
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    uid = (await (deps.verifyToken || (t => adminAuth(env).verifyIdToken(t)))(token)).uid;
  } catch (e) {
    return json({ error: 'Please sign in again.' }, 401);
  }

  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'Bad request' }, 400); }
  const entryId = String(body.entryId || '');
  if (!/^[A-Za-z0-9]{1,64}$/.test(entryId)) return json({ error: 'Bad request' }, 400);

  // Claim the record, so two tries (or two tabs) never send the same report twice
  const ref = db.collection('finance').doc(entryId);
  const entry = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || data.tenantId !== uid || !SHIFT_TYPES.includes(data.type)) return { missing: true };
    const tries = Number(data.waTries) || 0;
    if (data.waNotifiedAt && (!data.waRetry || tries >= MAX_TRIES)) return { already: true };
    tx.update(ref, { waNotifiedAt: data.waNotifiedAt || now, waTries: tries + 1, waRetry: false });
    return { ...data, tries: tries + 1, again: !!data.waNotifiedAt };
  });
  // Not uploaded yet (made offline): the POS tries again later
  if (entry.missing) return json({ error: 'Not found' }, 404);
  if (entry.already) return json({ sent: 0, already: true });

  const tenantSnap = await db.collection('tenants').doc(uid).get();
  const tenant = tenantSnap.exists ? tenantSnap.data() : null;
  if (!tenant || tenant.status !== 'active' || !hasProAccess(tenant, now)) return json({ sent: 0, reason: 'plan' });

  const links = await db.collection('waLinks').where('tenantId', '==', uid).get();
  if (links.empty) return json({ sent: 0, reason: 'no phones' });

  const shop = { id: uid, name: tenant.businessName || 'your shop', symbol: await currencySymbol(db, uid) };
  const text = shiftReportText(entry, shop, tz);
  const result = { sent: 0, windowClosed: 0, failed: 0 };
  let retry = false;
  await Promise.all(links.docs.map(async doc => {
    // On another try, only the phones still waiting for this report
    if (entry.again && !(await takeMissedShifts(db, doc.id, uid, entryId)).length) return;
    try {
      await withTimeout(provider.send.text(doc.id, text), deps.timeoutMs || SEND_TIMEOUT_MS);
      result.sent++;
    } catch (e) {
      if (e.status === 409) result.windowClosed++;
      else {
        result.failed++;
        if (isTemporary(e)) retry = true;
        console.error('Could not send a shift report to', doc.id, e.message);
      }
      await addMissedShifts(db, doc.id, uid, [entryId]);
    }
  }));
  if (retry && entry.tries < MAX_TRIES) {
    await ref.update({ waRetry: true });
    return json(result, 502);
  }
  return json(result);
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
