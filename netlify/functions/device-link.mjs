// ==========================================
// LINK A TILL (Netlify Function) — https://<site>/api/device-link
// ==========================================
// The shop owner creates a one-time code in the POS (Admin Settings → Tills & Devices). On a new
// device, someone types that code on the login screen; this function checks it and signs the device
// in to the shop as a till. A till always opens on the staff PIN screen, so any of the shop's staff
// can use it with their own PIN.
//
// The device's sign-in carries its till id (the `deviceId` claim). The Firestore rules only let a
// till in while its record in `devices` exists, so removing a till in the POS cuts it off at once.
//
//   POST {code}   →   {token, deviceId, deviceName, shopName}
//
// Needs FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY (see netlify/shared/firebase.mjs).

import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { firestore, adminAuth, FIREBASE_SETTINGS } from '../shared/firebase.mjs';

export const config = { path: '/api/device-link' };

// The same letters the POS makes codes from: no 0/O, 1/I/L, so they can't be misread
export const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const CODE_LIFETIME_MS = 15 * 60 * 1000;
const MAX_WRONG_CODES = 8;              // per internet address, per hour, so codes can't be guessed
const WRONG_CODE_WINDOW_MS = 60 * 60 * 1000;

export default async (req, context = {}, deps = {}) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const env = process.env;
  if (!deps.db && FIREBASE_SETTINGS.some(k => !env[k])) {
    console.error('Till linking is not set up. Missing Firebase settings.');
    return json({ error: 'Linking tills is not switched on yet. Please contact Steady Core.' }, 503);
  }
  const db = deps.db || firestore(env);
  const mintToken = deps.mintToken || ((uid, claims) => adminAuth(env).createCustomToken(uid, claims));
  const now = deps.now || new Date();

  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'Bad request' }, 400); }
  const code = normaliseCode(body.code);

  // Wrong guesses are counted per internet address (kept only as a hash)
  const ip = context.ip || req.headers.get('x-nf-client-connection-ip') || req.headers.get('x-forwarded-for') || 'unknown';
  const guardRef = db.collection('deviceLinkGuards').doc(crypto.createHash('sha256').update(String(ip)).digest('hex').slice(0, 40));
  const guard = (await guardRef.get()).data() || {};
  const fresh = now.getTime() - (guard.since || 0) > WRONG_CODE_WINDOW_MS;
  if (!fresh && (guard.fails || 0) >= MAX_WRONG_CODES) {
    return json({ error: 'Too many wrong codes. Wait an hour, or ask the shop owner for a new code and try from another connection.' }, 429);
  }
  const wrong = async () => {
    await guardRef.set(fresh ? { fails: 1, since: now.getTime() } : { fails: (guard.fails || 0) + 1, since: guard.since });
    return json({ error: "That code didn't work. Codes work once, for 15 minutes. Ask the shop owner for a new one." }, 400);
  };
  if (!code) return wrong();

  // Use up the code and record the till in one go, so a code can never link two devices
  const codeRef = db.collection('deviceLinkCodes').doc(code);
  const deviceRef = db.collection('devices').doc();
  let linked;
  try {
    linked = await db.runTransaction(async tx => {
      const snap = await tx.get(codeRef);
      const data = snap.exists ? snap.data() : null;
      // 15 minutes from when the server saved the code, so a wrong clock on the owner's device can't
      // make a code that is dead on arrival (older codes, without createdAt, use their own expiresAt)
      const created = data && data.createdAt && data.createdAt.toDate ? data.createdAt.toDate() : null;
      const expires = created ? new Date(created.getTime() + CODE_LIFETIME_MS)
        : data && data.expiresAt && data.expiresAt.toDate ? data.expiresAt.toDate() : null;
      if (!data || !data.tenantId || !expires || expires.getTime() <= now.getTime()) {
        if (data) tx.delete(codeRef);
        return null;
      }
      const tenantRef = db.collection('tenants').doc(data.tenantId);
      const tenant = (await tx.get(tenantRef)).data();
      tx.delete(codeRef);
      if (!tenant || tenant.status !== 'active') return { inactive: true };
      const name = String(data.name || '').trim().slice(0, 40) || 'Till';
      tx.set(deviceRef, {
        tenantId: data.tenantId,
        name,
        linkedAt: FieldValue.serverTimestamp(),
        linkedBy: String(data.createdBy || ''),
        lastSeenAt: FieldValue.serverTimestamp()
      });
      return { tenantId: data.tenantId, name, shopName: tenant.businessName || '' };
    });
  } catch (e) {
    console.error('Could not link a till', e);
    return json({ error: 'Something went wrong. Please try again in a minute.' }, 502);
  }

  if (!linked) return wrong();
  if (linked.inactive) return json({ error: 'This shop is not active on Steady Core POS. Please contact Steady Core.' }, 403);

  const token = await mintToken(linked.tenantId, { deviceId: deviceRef.id });
  return json({ token, deviceId: deviceRef.id, deviceName: linked.name, shopName: linked.shopName });
};

// "k7qm-4xpa", "K7QM 4XPA" → "K7QM4XPA"; anything else → ''
export function normaliseCode(value) {
  const code = String(value || '').toUpperCase().replace(/[\s-]+/g, '');
  return code.length === CODE_LENGTH && [...code].every(c => CODE_LETTERS.includes(c)) ? code : '';
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
