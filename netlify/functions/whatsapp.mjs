// ==========================================
// WHATSAPP WEBHOOK (Netlify Function) — https://<site>/api/whatsapp
// ==========================================
// Incoming WhatsApp messages to the assistant number arrive here, and the replies go out
// through one of two services. Which one is used depends on the settings below.
//
// 1) SMS Localhost (sms.localhost.co.zw) — used when SMSLOCALHOST_API_KEY is set.
//    Dashboard → Settings → Webhooks: URL https://<site>/api/whatsapp, events
//    "message.inbound" and "whatsapp.button_reply". Every call carries X-Webhook-Signature.
//      SMSLOCALHOST_API_KEY          Dashboard → API Keys (a live key, not test_...)
//      SMSLOCALHOST_WEBHOOK_SECRET   Dashboard → Settings → Webhooks → secret
//
// 2) Meta WhatsApp Cloud API directly — used otherwise.
//      WA_TOKEN, WA_PHONE_NUMBER_ID, WA_VERIFY_TOKEN, WA_APP_SECRET
//
// Both need (Netlify → Site configuration → Environment variables, never in the code):
//   FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY   from a Firebase service account key
//   WA_TIMEZONE           optional, default Africa/Harare (decides when "today" starts)

import crypto from 'node:crypto';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { handleMessage } from '../whatsapp/assistant.mjs';

export const config = { path: '/api/whatsapp' };

const GRAPH = 'https://graph.facebook.com/v21.0';
const SMSLOCALHOST = 'https://sms.localhost.co.zw/api/v1/whatsapp';

// The service that carries the messages, chosen by the settings above (shift-notify.mjs uses it too)
export function providerFor(env, fetchImpl = fetch) {
  return env.SMSLOCALHOST_API_KEY ? smsLocalhost(env, fetchImpl) : meta(env, fetchImpl);
}

export default async (req, _context, { fetchImpl = fetch, db } = {}) => {
  const env = process.env;
  const provider = providerFor(env, fetchImpl);

  if (req.method === 'GET') return provider.verify ? provider.verify(new URL(req.url)) : new Response('OK', { status: 200 });
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const missing = provider.required.concat(db ? [] : ['FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']).filter(k => !env[k]);
  if (missing.length) {
    console.error('WhatsApp assistant is not set up. Missing:', missing.join(', '));
    return new Response('Not configured', { status: 503 });
  }

  const raw = Buffer.from(await req.arrayBuffer()); // the exact bytes that were signed
  if (!provider.signedOk(raw, req.headers)) return new Response('Bad signature', { status: 401 });

  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch (e) { return new Response('Bad JSON', { status: 400 }); }

  const deps = { db: db || firestore(env), send: provider.send, now: new Date(), tz: env.WA_TIMEZONE || 'Africa/Harare' };

  for (const message of provider.messages(body)) {
    try {
      await handleMessage(message, deps);
    } catch (e) {
      console.error('Could not answer', message.from, e);
      try { await deps.send.text(message.from, '⚠️ Sorry, something went wrong getting that report. Please try again in a minute.'); } catch (_) {}
    }
  }
  // Always 2xx once the signature is good, or the same message is sent again
  return new Response('OK', { status: 200 });
};

// ---------- SMS Localhost ----------
export function smsLocalhost(env, fetchImpl = fetch) {
  async function post(path, payload) {
    const res = await fetchImpl(`${SMSLOCALHOST}/${path}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-KEY': env.SMSLOCALHOST_API_KEY },
      body: JSON.stringify(payload)
    });
    // 409 with "window":"closed": the person hasn't messaged the assistant in the last 24 hours
    if (!res.ok) throw Object.assign(new Error(`SMS Localhost ${path} failed (${res.status}): ${await res.text()}`), { status: res.status });
  }
  const text = (to, body) => post('send-text', { to, body: body.slice(0, 4096) });

  return {
    required: ['SMSLOCALHOST_API_KEY', 'SMSLOCALHOST_WEBHOOK_SECRET'],
    signedOk: (raw, headers) => validHmac(raw, headers.get('x-webhook-signature'), env.SMSLOCALHOST_WEBHOOK_SECRET),
    messages: smsLocalhostMessages,
    send: {
      text,
      // If a menu can't be sent, the same choices go as plain text: typing the number works too
      list: (to, body, button, rows) => post('send-interactive', { to, interactive: listMessage(body, button, rows) })
        .catch(e => { console.error(e.message); return text(to, body + '\n\n' + numberedMenu(rows)); }),
      // fallback: what to tell them to type instead, if the buttons can't be sent
      buttons: (to, body, buttons, fallback) => post('send-interactive', { to, interactive: buttonMessage(body, buttons) })
        .catch(e => { console.error(e.message); return text(to, body + '\n\n' + (fallback || 'To disconnect, reply *DISCONNECT*. To keep it, reply *menu*.')); })
    }
  };
}

// SMS Localhost sends one event per call, e.g.
// {"event":"whatsapp.button_reply","from":"263771234567","body":"Acknowledge","button_id":"ack:1","channel":"whatsapp"}
export function smsLocalhostMessages(body) {
  const p = body && typeof body.data === 'object' && body.data ? Object.assign({}, body, body.data) : (body || {});
  const event = String(p.event || p.type || '');
  // Delivery receipts and SMS events are not messages to answer
  if (/(sent|delivered|read|failed|status)/i.test(event) || p.channel === 'sms' || /^sms\./.test(event)) return [];
  const from = p.from || p.sender || p.phone || p.msisdn;
  if (!from) {
    console.log('SMS Localhost event without a sender, skipped:', event, Object.keys(p).join(','));
    return [];
  }
  const choice = p.button_id || p.list_id || p.reply_id || p.interactive_id ||
    (p.interactive && (p.interactive.id || (p.interactive.list_reply || p.interactive.button_reply || {}).id));
  // The message id lets the sales bot skip a message that is delivered twice
  const id = p.provider_message_id || p.message_id;
  const extra = id ? { id: String(id) } : {};
  if (choice) return [{ from: String(from), choice: String(choice), ...extra }];
  return [{ from: String(from), text: String(p.body || p.message || p.text || ''), ...extra }];
}

// ---------- Meta WhatsApp Cloud API ----------
function meta(env, fetchImpl = fetch) {
  async function post(payload) {
    const res = await fetchImpl(`${GRAPH}/${env.WA_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.WA_TOKEN}` },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...payload })
    });
    if (!res.ok) throw Object.assign(new Error(`WhatsApp send failed (${res.status}): ${await res.text()}`), { status: res.status });
  }
  return {
    required: ['WA_TOKEN', 'WA_PHONE_NUMBER_ID', 'WA_APP_SECRET'],
    verify: url => {
      const ok = url.searchParams.get('hub.mode') === 'subscribe' && env.WA_VERIFY_TOKEN &&
        url.searchParams.get('hub.verify_token') === env.WA_VERIFY_TOKEN;
      return ok ? new Response(url.searchParams.get('hub.challenge') || '', { status: 200 }) : new Response('Forbidden', { status: 403 });
    },
    signedOk: (raw, headers) => validHmac(raw, headers.get('x-hub-signature-256'), env.WA_APP_SECRET),
    messages: body => incomingMessages(body, env.WA_PHONE_NUMBER_ID),
    send: {
      text: (to, body) => post({ to, type: 'text', text: { body: body.slice(0, 4096), preview_url: false } }),
      list: (to, body, button, rows) => post({ to, type: 'interactive', interactive: listMessage(body, button, rows) }),
      buttons: (to, body, buttons) => post({ to, type: 'interactive', interactive: buttonMessage(body, buttons) })
    }
  };
}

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

// ---------- Shared ----------
// The signature is a hex HMAC-SHA256 of the raw body, with or without a "sha256=" prefix
export function validHmac(raw, header, secret) {
  if (!header || !secret) return false;
  const given = Buffer.from(String(header).replace(/^sha256=/, '').trim().toLowerCase());
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(raw).digest('hex'));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// Kept for the Meta tests: Meta's header always has the prefix
export function validSignature(raw, header, secret) {
  return !!header && header.startsWith('sha256=') && validHmac(raw, header, secret);
}

function listMessage(body, button, rows) {
  return { type: 'list', body: { text: body }, footer: { text: 'Steady Core POS' },
    action: { button, sections: [{ title: 'Reports', rows }] } };
}

function buttonMessage(body, buttons) {
  return { type: 'button', body: { text: body },
    action: { buttons: buttons.map(b => ({ type: 'reply', reply: { id: b.id, title: b.title } })) } };
}

function numberedMenu(rows) {
  return 'Reply with a number:\n' + rows.map((r, n) => `${n + 1}. ${r.title}`).join('\n');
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
        privateKey: unquote(env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, '\n') // Netlify keeps the line breaks as \n
      })
    });
  }
  return getFirestore();
}
