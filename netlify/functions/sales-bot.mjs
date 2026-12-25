// ==========================================
// WHATSAPP SALES BOT (Netlify Function) — https://<site>/api/sales-bot
// ==========================================
// Answers people who message Blessing's sales number (mostly from Facebook "Click to WhatsApp"
// adverts), using Claude and the briefing in ../sales/briefing.mjs. It is a separate SMS Localhost
// account from the reports assistant, because SMS Localhost gives one WhatsApp number per account.
//
// Switched off (answers 503) until these are set in Netlify → Site configuration → Environment variables:
//   SALES_SMSLOCALHOST_API_KEY          the sales account's live API key
//   SALES_SMSLOCALHOST_WEBHOOK_SECRET   the sales account's webhook secret
//   ANTHROPIC_API_KEY                   from console.anthropic.com → API keys
//   FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY   (already set for the other functions)
// Optional:
//   SALES_ALERT_WHATSAPP   Blessing's own number, e.g. 263771234567, to be told about hand-overs.
//                          WhatsApp only delivers it if that phone messaged the sales number in the
//                          last 24 hours. Every chat is also kept in Firestore → salesChats.
//   WA_TIMEZONE            default Africa/Harare (when the daily limit starts again)
//
// In the sales SMS Localhost dashboard → Settings → Webhooks: URL https://<site>/api/sales-bot,
// event "message.inbound".

import Anthropic from '@anthropic-ai/sdk';
import { FieldValue } from 'firebase-admin/firestore';
import { smsLocalhost, smsLocalhostMessages, validHmac } from './whatsapp.mjs';
import { firestore } from '../shared/firebase.mjs';
import { SALES_BRIEFING, HANDOVER_TAG } from '../sales/briefing.mjs';

export const config = { path: '/api/sales-bot' };

export const MODEL = 'claude-opus-5-6';
const HISTORY = 40;          // earlier messages the AI reads, newest kept
const STORED = 300;          // messages kept on the chat record before the oldest are dropped
const DAILY_LIMIT = 40;      // messages a day one phone can get AI answers to (keeps costs safe)
const MAX_IN = 2000;         // characters of one incoming message passed on

const SORRY = 'Sorry, I couldn\'t answer just now. Please send your message again in a minute.';
const ONLY_TEXT = 'Sorry, I can only read typed messages for now. Please type your question and I\'ll answer.';
const LIMIT = 'Thank you for all your questions today! Blessing will follow up with you personally. You can also start the free trial any time at https://steadycore-pos.steady-core.com';

export default async (req, _context, deps = {}) => {
  const env = deps.env || process.env;
  if (req.method === 'GET') return new Response('OK', { status: 200 });
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const required = ['SALES_SMSLOCALHOST_API_KEY', 'SALES_SMSLOCALHOST_WEBHOOK_SECRET']
    .concat(deps.ask ? [] : ['ANTHROPIC_API_KEY'])
    .concat(deps.db ? [] : ['FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']);
  const missing = required.filter(k => !env[k]);
  if (missing.length) {
    console.error('Sales bot is switched off. Missing:', missing.join(', '));
    return new Response('Not configured', { status: 503 });
  }

  const raw = Buffer.from(await req.arrayBuffer());
  if (!validHmac(raw, req.headers.get('x-webhook-signature'), env.SALES_SMSLOCALHOST_WEBHOOK_SECRET)) {
    return new Response('Bad signature', { status: 401 });
  }
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch (e) { return new Response('Bad JSON', { status: 400 }); }

  const send = deps.send || smsLocalhost({ SMSLOCALHOST_API_KEY: env.SALES_SMSLOCALHOST_API_KEY }, deps.fetchImpl || fetch).send;
  const run = {
    db: deps.db || firestore(env),
    send,
    ask: deps.ask || claudeAsker(env),
    now: deps.now || new Date(),
    tz: env.WA_TIMEZONE || 'Africa/Harare',
    alertTo: digits(env.SALES_ALERT_WHATSAPP)
  };

  for (const message of smsLocalhostMessages(body)) {
    try {
      await handleProspect(message, run);
    } catch (e) {
      console.error('Sales bot could not answer', message.from, e);
      try { await send.text(message.from, SORRY); } catch (_) {}
    }
  }
  return new Response('OK', { status: 200 }); // 2xx, or SMS Localhost sends it again
};

export async function handleProspect(message, { db, send, ask, now, tz, alertTo }) {
  const phone = digits(message.from);
  if (!phone) return;
  // Blessing's own phone writing to the bot opens WhatsApp's 24-hour window for hand-over alerts
  if (alertTo && phone === alertTo) {
    await send.text(phone, '✅ Hand-over alerts can reach this phone for the next 24 hours. Chats are in Firestore → salesChats.');
    return;
  }

  // The same message delivered twice is answered once
  if (message.id) {
    try {
      await db.collection('salesSeen').doc(safeId(message.id)).create({ phone, at: now });
    } catch (e) {
      if (e.code === 6 || /already exists/i.test(e.message || '')) return;
      throw e;
    }
  }

  const text = String(message.text || message.choice || '').trim().slice(0, MAX_IN);
  if (!text) { await send.text(phone, ONLY_TEXT); return; }

  const ref = db.collection('salesChats').doc(phone);
  const chat = (await ref.get()).data() || {};
  const today = dayKey(now, tz);
  const usedToday = chat.day === today ? (chat.dayCount || 0) : 0;
  const stamp = { at: now };

  if (usedToday >= DAILY_LIMIT) {
    if (!chat.limitNotified) {
      await send.text(phone, LIMIT);
      await ref.set({ limitNotified: true, lastAt: now }, { merge: true });
    }
    await ref.set({ messages: FieldValue.arrayUnion({ role: 'user', text, ...stamp, id: message.id || String(now.getTime()) }) }, { merge: true });
    return;
  }

  const history = toConversation((chat.messages || []).slice(-HISTORY), text);
  const answer = await ask(history);
  const { reply, handover } = splitHandover(answer || '');
  const outgoing = reply || SORRY;
  await send.text(phone, outgoing);

  const userMsg = { role: 'user', text, at: now, id: message.id || 'u' + now.getTime() };
  const botMsg = { role: 'assistant', text: outgoing, at: new Date(now.getTime() + 1), id: 'a' + now.getTime() };
  const update = {
    phone,
    messages: reply ? FieldValue.arrayUnion(userMsg, botMsg) : FieldValue.arrayUnion(userMsg),
    day: today,
    dayCount: usedToday + 1,
    limitNotified: false,
    lastAt: now
  };
  if (!chat.firstAt) update.firstAt = now;
  if (handover) {
    update.handover = { note: handover, at: now, done: false };
    update.handoverCount = FieldValue.increment(1);
  }
  await ref.set(update, { merge: true });

  // Very long chats: keep the newest messages only
  if ((chat.messages || []).length + 2 > STORED) {
    const fresh = (await ref.get()).data() || {};
    await ref.update({ messages: (fresh.messages || []).slice(-STORED) });
  }

  if (handover && alertTo) {
    try {
      await send.text(alertTo, `🙋 Sales chat needs you: +${phone}\n${handover}\nReply to them on WhatsApp: https://wa.me/${phone}`);
    } catch (e) {
      // Usually 409: Blessing's phone hasn't messaged the sales number in the last 24 hours
      console.error('Hand-over alert not delivered:', e.message);
    }
  }
}

// The AI call: the briefing is cached after the first message, so later replies cost much less
export function claudeAsker(env) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, timeout: 20000, maxRetries: 1 });
  return async messages => {
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 4000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',            // if this model declines, the API tries a suitable one itself
      output_config: { effort: 'low' }, // short chat replies; low keeps them quick and cheap
      cache_control: { type: 'ephemeral' },
      system: SALES_BRIEFING,
      messages
    });
    if (res.stop_reason === 'refusal') {
      console.error('Sales bot reply declined:', res.stop_details && res.stop_details.category);
      return '';
    }
    const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
    if (!text) console.error('Sales bot got no text, stop reason:', res.stop_reason);
    return text;
  };
}

// Stored chat → the messages the AI reads: text only, starting with the person, roles alternating
export function toConversation(stored, newText) {
  const out = [];
  for (const m of stored.concat([{ role: 'user', text: newText }])) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const text = String(m.text || '').trim();
    if (!text) continue;
    if (!out.length && role === 'assistant') continue;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += '\n\n' + text;
    else out.push({ role, content: text });
  }
  return out;
}

// Takes the hand-over line off the reply (the person never sees it)
export function splitHandover(answer) {
  const lines = String(answer).split(/\r?\n/);
  let handover = '';
  const kept = lines.filter(line => {
    const m = line.match(new RegExp('^\\s*\\**\\s*' + HANDOVER_TAG.replace(':', '\\s*:') + '\\s*(.*)$', 'i'));
    if (m) { handover = handover || m[1].replace(/^[\s*]+|[\s*]+$/g, '') || 'Asked to talk to Blessing.'; return false; }
    return true;
  });
  return { reply: kept.join('\n').trim().slice(0, 4000), handover };
}

function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

function safeId(id) {
  return String(id).replace(/[\/\s]/g, '_').slice(0, 300) || 'x';
}

function dayKey(date, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
