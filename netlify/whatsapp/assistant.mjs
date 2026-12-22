// ==========================================
// STEADY CORE POS — WHATSAPP REPORTS ASSISTANT
// ==========================================
// Shop owners message the Steady Core assistant number and pick reports from a menu.
// A phone only gets a shop's figures after it is linked: the owner creates a 6-digit code in
// the POS (Admin Settings → WhatsApp) and sends it here. The figures are worked out the same
// way as the POS dashboard and lists, so the numbers match.
//
// This file has no Firebase or WhatsApp code of its own: the webhook (netlify/functions/whatsapp.mjs)
// passes in the database and the functions that send messages, so it can be tested on its own.
// It is part of the Pro plan (and the free trial): see netlify/billing/plans.mjs.

import { hasProAccess } from '../billing/plans.mjs';

export const LOW_STOCK_LEVEL = 10;        // same as the POS inventory screen
const MAX_WRONG_CODES = 5;                // per phone, per hour, so codes can't be guessed
const WRONG_CODE_WINDOW_MS = 60 * 60 * 1000;
const MAX_LIST_LINES = 15;                // longer lists are cut short with "…and N more"

// ---------- The menu ----------
// WhatsApp limits: row titles 24 characters, descriptions 72, at most 10 rows.
export const MENU_ROWS = [
  { id: 'sales_today', title: "Today's sales", description: 'Sales, profit and number of sales, by branch' },
  { id: 'sales_week', title: 'Last 7 days', description: 'Sales for each of the last 7 days' },
  { id: 'low_stock', title: 'Low stock', description: `Products with ${LOW_STOCK_LEVEL} or fewer left` },
  { id: 'debtors', title: 'Debtors', description: 'Who owes you money, overdue first' },
  { id: 'laybys', title: 'Laybys', description: 'Open laybys, overdue and ready to collect' },
  { id: 'help', title: 'Help', description: 'How this assistant works' },
  { id: 'unlink', title: 'Disconnect this phone', description: "Stop getting this shop's reports on this phone" }
];

// Typing the number of a menu row works too (the plain-text menu numbers them in this order)
const SHORTCUTS = { '1': 'sales_today', '2': 'sales_week', '3': 'low_stock', '4': 'debtors', '5': 'laybys', '6': 'help', '7': 'unlink' };

// Some services pass on a tapped row or button as its title, not its id
function choiceFromText(text) {
  const t = text.toLowerCase().replace(/\s+/g, ' ').trim();
  if (SHORTCUTS[t]) return SHORTCUTS[t];
  if (t === 'disconnect' || t === 'yes, disconnect') return 'unlink_yes';
  if (t === 'no, keep it') return 'menu';
  const row = MENU_ROWS.find(r => r.title.toLowerCase() === t);
  return row ? row.id : '';
}

// ---------- Entry point ----------
// message: { from: '263771234567', text: 'hi' } or { from, choice: 'sales_today' } (a menu tap)
// deps: { db, send: { text, list, buttons }, now: Date, tz: 'Africa/Harare' }
export async function handleMessage(message, deps) {
  const from = String(message.from || '').replace(/\D/g, '');
  if (!from) return;
  const text = String(message.text || '').trim();

  // A link code: "123456", "123 456" (as the POS shows it) or "LINK 123456"
  const code = text.replace(/[\s-]+/g, '').match(/^(?:link)?(\d{6})$/i);
  if (code && !message.choice) return linkPhone(from, code[1], deps);

  const linkSnap = await deps.db.collection('waLinks').doc(from).get();
  if (!linkSnap.exists) return deps.send.text(from, notLinkedText());
  const link = linkSnap.data();

  const tenantSnap = await deps.db.collection('tenants').doc(link.tenantId).get();
  const tenant = tenantSnap.exists ? tenantSnap.data() : null;
  if (!tenant || tenant.status !== 'active') {
    return deps.send.text(from, tenant && tenant.status === 'suspended'
      ? `🔒 *${tenant.businessName || 'This shop'}* is suspended, so reports are paused. Contact Steady Core to reactivate it.`
      : '🔒 This shop is not active on Steady Core POS yet, so there are no reports to show.');
  }

  const choice = message.choice || choiceFromText(text);
  if (choice !== 'unlink' && !hasProAccess(tenant, deps.now)) {
    return deps.send.text(from, `🔒 WhatsApp reports are part of the *Pro* plan. *${tenant.businessName || 'This shop'}* is not on Pro right now.\n\nThe shop owner can upgrade in Steady Core POS: *Admin Settings → Plan & Billing*.`);
  }

  const shop = { id: link.tenantId, name: tenant.businessName || 'your shop', symbol: await currencySymbol(deps.db, link.tenantId) };

  switch (choice) {
    case 'sales_today': return deps.send.text(from, await salesTodayReport(shop, deps));
    case 'sales_week': return deps.send.text(from, await salesWeekReport(shop, deps));
    case 'low_stock': return deps.send.text(from, await lowStockReport(shop, deps));
    case 'debtors': return deps.send.text(from, await accountsReport(shop, 'credit', deps));
    case 'laybys': return deps.send.text(from, await accountsReport(shop, 'layby', deps));
    case 'help': return deps.send.text(from, helpText(shop));
    case 'unlink':
      return deps.send.buttons(from, `Disconnect this phone from *${shop.name}*? It will stop getting this shop's reports.`,
        [{ id: 'unlink_yes', title: 'Yes, disconnect' }, { id: 'menu', title: 'No, keep it' }]);
    case 'unlink_yes':
      await deps.db.collection('waLinks').doc(from).delete();
      return deps.send.text(from, `✅ This phone is disconnected from *${shop.name}*. To connect it again, create a new code in Steady Core POS.`);
    default:
      return sendMenu(from, shop, deps);
  }
}

export function sendMenu(to, shop, deps) {
  return deps.send.list(to, `👋 *${shop.name}* — Steady Core POS reports.\n\nTap *Reports* and pick one.`, 'Reports', MENU_ROWS);
}

// ---------- Linking a phone to a shop ----------
async function linkPhone(from, code, deps) {
  const { db, now } = deps;
  const guardRef = db.collection('waGuard').doc(from);
  const guardSnap = await guardRef.get();
  const guard = guardSnap.exists ? guardSnap.data() : { fails: 0, since: 0 };
  const fresh = now.getTime() - (guard.since || 0) > WRONG_CODE_WINDOW_MS;
  if (!fresh && guard.fails >= MAX_WRONG_CODES) {
    return deps.send.text(from, '⛔ Too many wrong codes from this phone. Wait an hour, then create a new code in Steady Core POS and try again.');
  }

  const codeRef = db.collection('waLinkCodes').doc(code);
  const codeSnap = await codeRef.get();
  const data = codeSnap.exists ? codeSnap.data() : null;
  const expires = data && toDate(data.expiresAt);
  const valid = data && data.tenantId && expires && expires.getTime() > now.getTime();

  if (!valid) {
    await guardRef.set(fresh ? { fails: 1, since: now.getTime() } : { fails: (guard.fails || 0) + 1, since: guard.since });
    if (data && !valid) await codeRef.delete();
    return deps.send.text(from, "❌ That code didn't work. Codes last 15 minutes and can only be used once.\n\nIn Steady Core POS, go to *Admin Settings → WhatsApp*, create a new code and send it here.");
  }

  const tenantSnap = await db.collection('tenants').doc(data.tenantId).get();
  const tenant = tenantSnap.exists ? tenantSnap.data() : null;
  await codeRef.delete(); // a code works once
  if (!tenant || tenant.status !== 'active') {
    return deps.send.text(from, '🔒 This shop is not active on Steady Core POS, so it can\'t be connected yet.');
  }
  if (!hasProAccess(tenant, now)) {
    return deps.send.text(from, '🔒 WhatsApp reports are part of the *Pro* plan. The shop owner can upgrade in Steady Core POS: *Admin Settings → Plan & Billing*, then create a new code.');
  }

  await db.collection('waLinks').doc(from).set({
    tenantId: data.tenantId,
    phone: from,
    businessName: tenant.businessName || '',
    linkedAt: now,
    linkedBy: data.createdBy || ''
  });
  if (guardSnap.exists) await guardRef.delete();

  const shop = { name: tenant.businessName || 'your shop' };
  await deps.send.text(from, `✅ Connected! This phone now gets reports for *${shop.name}*.`);
  return sendMenu(from, shop, deps);
}

// ---------- Reports ----------
async function salesTodayReport(shop, { db, now, tz }) {
  const start = dayStart(now, tz, 0);
  const sales = await salesSince(db, shop.id, start);
  const branches = {};
  let revenue = 0, cost = 0;
  for (const s of sales) {
    const total = Number(s.totalAmount) || 0;
    const itemsCost = saleCost(s);
    revenue += total; cost += itemsCost;
    const b = branches[s.branch || '—'] || (branches[s.branch || '—'] = { revenue: 0, count: 0 });
    b.revenue += total; b.count += 1;
  }
  const money = amount => moneyText(amount, shop.symbol);
  const lines = [
    `📊 *Today's sales — ${shop.name}*`,
    `_${dateLabel(now, tz)}, up to ${timeLabel(now, tz)}_`,
    '',
    `Sales: *${money(revenue)}*`,
    `Cost of items sold: ${money(cost)}`,
    `Profit: *${money(revenue - cost)}*`,
    `Number of sales: ${sales.length}`
  ];
  const names = Object.keys(branches).sort();
  if (names.length > 1) {
    lines.push('', '*By branch*');
    for (const name of names) lines.push(`• ${name}: ${money(branches[name].revenue)} (${branches[name].count} sale${branches[name].count === 1 ? '' : 's'})`);
  }
  if (!sales.length) lines.push('', 'No sales yet today.');
  lines.push('', 'Voided sales are not counted. Sales made offline appear once the till uploads them.', '', 'Send *menu* for more reports.');
  return lines.join('\n');
}

async function salesWeekReport(shop, { db, now, tz }) {
  const start = dayStart(now, tz, 6);
  const sales = await salesSince(db, shop.id, start);
  const days = [];
  for (let back = 6; back >= 0; back--) {
    const day = dayStart(now, tz, back);
    days.push({ key: dayKey(day, tz), label: back === 0 ? 'Today' : dayName(day, tz), revenue: 0, count: 0 });
  }
  let revenue = 0, cost = 0;
  for (const s of sales) {
    const day = days.find(d => d.key === dayKey(toDate(s.date), tz));
    if (!day) continue;
    const total = Number(s.totalAmount) || 0;
    day.revenue += total; day.count += 1;
    revenue += total; cost += saleCost(s);
  }
  const money = amount => moneyText(amount, shop.symbol);
  const lines = [`📈 *Last 7 days — ${shop.name}*`, ''];
  for (const d of days) lines.push(`• ${d.label}: ${money(d.revenue)} (${d.count})`);
  lines.push('', `Total: *${money(revenue)}* from ${sales.length} sale${sales.length === 1 ? '' : 's'}`, `Profit: *${money(revenue - cost)}*`,
    '', 'Voided sales are not counted.', '', 'Send *menu* for more reports.');
  return lines.join('\n');
}

async function lowStockReport(shop, { db }) {
  const snap = await db.collection('products').where('tenantId', '==', shop.id).get();
  const low = snap.docs.map(d => d.data())
    .filter(p => (Number(p.stock) || 0) <= LOW_STOCK_LEVEL)
    .sort((a, b) => (Number(a.stock) || 0) - (Number(b.stock) || 0) || String(a.name).localeCompare(String(b.name)));
  if (!low.length) return `✅ *Low stock — ${shop.name}*\n\nNothing is running low: every product has more than ${LOW_STOCK_LEVEL} left.\n\nSend *menu* for more reports.`;
  const lines = [`📦 *Low stock — ${shop.name}*`, `${low.length} product${low.length === 1 ? '' : 's'} with ${LOW_STOCK_LEVEL} or fewer left, lowest first:`, ''];
  for (const p of low.slice(0, MAX_LIST_LINES)) {
    const stock = Number(p.stock) || 0;
    lines.push(`• ${p.name}: ${stock <= 0 ? '*OUT*' : `${trimQty(stock)} ${p.unit || ''}`.trim()}${p.branch ? ` (${p.branch})` : ''}`);
  }
  if (low.length > MAX_LIST_LINES) lines.push(`…and ${low.length - MAX_LIST_LINES} more. See *Current Inventory* in the POS.`);
  lines.push('', 'Send *menu* for more reports.');
  return lines.join('\n');
}

// kind: 'credit' (Debtors) or 'layby' (Laybys), the same split as the POS
async function accountsReport(shop, kind, { db, now, tz }) {
  const snap = await db.collection('debtors').where('tenantId', '==', shop.id).where('status', 'in', ['Active', 'Paid']).get();
  const all = snap.docs.map(d => d.data()).filter(d => accountKind(d) === kind);
  const open = all.filter(d => accountState(d) === 'Active');
  const overdue = open.filter(d => isOverdue(d, now));
  const sum = list => list.reduce((total, d) => total + (Number(d.balance) || 0), 0);
  const money = amount => moneyText(amount, shop.symbol);
  const title = kind === 'layby' ? 'Laybys' : 'Debtors';

  const lines = [`${kind === 'layby' ? '🧾' : '💳'} *${title} — ${shop.name}*`, ''];
  lines.push(`${kind === 'layby' ? 'Still paying' : 'Owing'}: *${money(sum(open))}* from ${open.length} customer${open.length === 1 ? '' : 's'}`);
  lines.push(`Overdue: *${money(sum(overdue))}* (${overdue.length})`);
  if (kind === 'layby') {
    const ready = all.filter(d => accountState(d) === 'Paid');
    lines.push(`Paid, ready to collect: ${ready.length}`);
  }
  if (!open.length) {
    lines.push('', kind === 'layby' ? 'No laybys are being paid off.' : 'Nobody owes you money. 🎉');
  } else {
    // Overdue first, then the soonest due — the same order as the POS
    const rows = open.sort((a, b) => (isOverdue(b, now) - isOverdue(a, now)) || ((toDate(a.dueDate) || 0) - (toDate(b.dueDate) || 0)));
    lines.push('', '*Overdue first, then soonest due*');
    for (const d of rows.slice(0, MAX_LIST_LINES)) {
      const due = toDate(d.dueDate);
      lines.push(`• ${d.name || 'Customer'}${d.phone ? ` (${d.phone})` : ''}: ${money(Number(d.balance) || 0)}` +
        (due ? `, ${isOverdue(d, now) ? '⚠️ was due' : 'due'} ${shortDate(due, tz)}` : ''));
    }
    if (rows.length > MAX_LIST_LINES) lines.push(`…and ${rows.length - MAX_LIST_LINES} more. See *${title}* in the POS.`);
  }
  lines.push('', 'Send *menu* for more reports.');
  return lines.join('\n');
}

// ---------- Texts ----------
function notLinkedText() {
  return [
    '👋 This is the *Steady Core POS* reports assistant.',
    '',
    "This phone isn't connected to a shop yet. To connect it:",
    '1. In Steady Core POS, sign in with the shop email.',
    '2. Go to *Admin Settings → WhatsApp* and tap *Connect a phone*.',
    '3. Send the 6-digit code here.'
  ].join('\n');
}

function helpText(shop) {
  return [
    `ℹ️ *How this works — ${shop.name}*`,
    '',
    'Send any message to get the menu, then tap *Reports* and pick one. You can also type a number:',
    '1 Today\'s sales · 2 Last 7 days · 3 Low stock · 4 Debtors · 5 Laybys · 7 Disconnect',
    '',
    'The figures come straight from Steady Core POS, the same as the dashboard. Sales made offline appear once the till uploads them.',
    '',
    'To stop getting reports on this phone, pick *Disconnect this phone* from the menu, or remove it in the POS under *Admin Settings → WhatsApp*.'
  ].join('\n');
}

// ---------- Data helpers (the same rules as the POS) ----------
async function salesSince(db, tenantId, start) {
  // The same query as the POS dashboard, so it uses the index that already exists
  const snap = await db.collection('history').where('tenantId', '==', tenantId)
    .where('date', '>=', start).orderBy('date', 'desc').get();
  return snap.docs.map(d => d.data()).filter(s => s.date && !s.voided);
}

function saleCost(sale) {
  if (!Array.isArray(sale.cart)) return 0;
  return sale.cart.reduce((total, item) => total + (Number(item.cost) || 0) * (Number(item.quantity) || 1), 0);
}

async function currencySymbol(db, tenantId) {
  const snap = await db.collection('settings').doc('exchangeRates_' + tenantId).get();
  const symbol = snap.exists ? snap.data().symbol : '';
  return symbol && symbol !== 'undefined' ? symbol : '$';
}

function accountKind(d) {
  return d.kind || (d.assetDescription ? 'credit' : 'layby');
}

function accountState(d) {
  if (d.status === 'Active' && Number(d.balance) <= 0.005) return accountKind(d) === 'layby' ? 'Paid' : 'Settled';
  return d.status || 'Active';
}

function isOverdue(d, now) {
  const due = toDate(d.dueDate);
  return accountState(d) === 'Active' && !!due && due.getTime() < now.getTime();
}

function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  return new Date(value);
}

// ---------- Money and dates ----------
export function moneyText(amount, symbol) {
  const value = Math.abs(amount) < 0.005 ? 0 : Number(amount);
  return (value < 0 ? '-' : '') + (symbol || '$') +
    Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function trimQty(n) {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

// How far the shop's clock is ahead of UTC at this moment, in ms
function tzOffsetMs(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(date).map(x => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

// Midnight in the shop's time zone, `daysBack` days ago, as a real moment in time
export function dayStart(now, tz, daysBack) {
  const local = new Date(now.getTime() + tzOffsetMs(now, tz));
  const midnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - daysBack);
  return new Date(midnightAsUtc - tzOffsetMs(new Date(midnightAsUtc), tz));
}

function dayKey(date, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function dayName(date, tz) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(date);
}

function dateLabel(date, tz) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(date);
}

function timeLabel(date, tz) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(date);
}

function shortDate(date, tz) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short', year: 'numeric' }).format(date);
}
