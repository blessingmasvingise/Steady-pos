// ==========================================
// WHATSAPP WEBHOOK (Netlify Function) — https://<site>/api/whatsapp
// ==========================================
// Meta's WhatsApp Business Platform calls this for every message to the assistant number.
// GET  = Meta checking the webhook when it is set up (WA_VERIFY_TOKEN must match).
// POST = incoming messages. The signature is checked with WA_APP_SECRET so only Meta can call it.
//
// Settings (Netlify → Site configuration → Environment variables), never in the code:
//   WA_TOKEN              permanent access token of the Meta system user
//   WA_PHONE_NUMBER_ID    the assistant number's ID (WhatsApp → API Setup)
//   WA_VERIFY_TOKEN       any long random text, also typed into Meta's webhook setup
//   WA_APP_SECRET         Meta app → App settings → Basic → App secret
//   FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY   from a Firebase service account key
//   WA_TIMEZONE           optional, default Africa/Harare (decides when "today" starts)

import crypto from 'node:crypto';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { handleMessage } from '../whatsapp/assistant.mjs';

export const config = { path: '/api/whatsapp' };

const GRAPH = 'https://graph.facebook.com/v21.0';

export default async (req) => {
  const env = process.env;

  if (req.method === 'GET') {
    const url = new URL(req.url);
    const ok = url.searchParams.get('hub.mode') === 'subscribe' && env.WA_VERIFY_TOKEN &&
      url.searchParams.get('hub.verify_token') === env.WA_VERIFY_TOKEN;
    return ok ? new Response(url.searchParams.get('hub.challenge') || '', { status: 200 }) : new Response('Forbidden', { status: 403 });
  }
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const missing = ['WA_TOKEN', 'WA_PHONE_NUMBER_ID', 'WA_APP_SECRET', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY'].filter(k => !env[k]);
  if (missing.length) {
    console.error('WhatsApp assistant is not set up. Missing:', missing.join(', '));
    return new Response('Not configured', { status: 503 });
  }

  const raw = Buffer.from(await req.arrayBuffer()); // the exact bytes Meta signed
  if (!validSignature(raw, req.headers.get('x-hub-signature-256'), env.WA_APP_SECRET)) {
    return new Response('Bad signature', { status: 401 });
  }

  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch (e) { return new Response('Bad JSON', { status: 400 }); }

  const deps = {
    db: firestore(env),
    send: sender(env),
    now: new Date(),
    tz: env.WA_TIMEZONE || 'Africa/Harare'
  };

  for (const message of incomingMessages(body, env.WA_PHONE_NUMBER_ID)) {
    try {
      await handleMessage(message, deps);
    } catch (e) {
      console.error('Could not answer', message.from, e);
      try { await deps.send.text(message.from, '⚠️ Sorry, something went wrong getting that report. Please try again in a minute.'); } catch (_) {}
    }
  }
  // Always 200 once the signature is good, or Meta keeps re-sending the same message
  return new Response('OK', { status: 200 });
};

// Picks the messages out of Meta's webhook payload (delivery receipts and other events are skipped)
export function incomingMessages(body, phoneNumberId) {
  const out = [];
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      if (phoneNumberId && value.metadata && value.metadata.phone_number_id !== phoneNumberId) continue;
      for (const m of value.messages || []) {
        if (m.type === 'text') out.push({ from: m.from, text: m.text && m.text.body });
        else if (m.type === 'interactive') {
          const reply = m.interactive && (m.interactive.list_reply || m.interactive.button_reply);
          if (reply) out.push({ from: m.from, choice: reply.id });
        } else if (m.type === 'button') out.push({ from: m.from, text: m.button && m.button.text });
        else out.push({ from: m.from, text: '' }); // a photo, voice note…: answer with the menu
      }
    }
  }
  return out;
}

export function validSignature(raw, header, secret) {
  if (!header || !header.startsWith('sha256=')) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(raw).digest('hex'));
  const given = Buffer.from(header.slice(7));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function firestore(env) {
  if (!getApps().length) {
    initializeApp({
      credential: cert({
        projectId: env.FIREBASE_PROJECT_ID || 'steadycore-pos',
        clientEmail: env.FIREBASE_CLIENT_EMAIL,
        privateKey: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n') // Netlify keeps the line breaks as \n
      })
    });
  }
  return getFirestore();
}

function sender(env) {
  async function post(payload) {
    const res = await fetch(`${GRAPH}/${env.WA_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.WA_TOKEN}` },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...payload })
    });
    if (!res.ok) throw new Error(`WhatsApp send failed (${res.status}): ${await res.text()}`);
  }
  return {
    text: (to, body) => post({ to, type: 'text', text: { body: body.slice(0, 4096), preview_url: false } }),
    list: (to, body, button, rows) => post({
      to, type: 'interactive',
      interactive: { type: 'list', body: { text: body }, footer: { text: 'Steady Core POS' },
        action: { button, sections: [{ title: 'Reports', rows }] } }
    }),
    buttons: (to, body, buttons) => post({
      to, type: 'interactive',
      interactive: { type: 'button', body: { text: body },
        action: { buttons: buttons.map(b => ({ type: 'reply', reply: { id: b.id, title: b.title } })) } }
    })
  };
}
