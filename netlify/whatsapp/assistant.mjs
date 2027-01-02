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

import { randomUUID } from 'node:crypto';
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
  { id: 'stock', title: 'Update stock', description: 'Add stock received, or correct a count' },
  { id: 'add_product', title: 'Add product', description: 'Add a new product to a shop' },
  { id: 'help', title: 'Help', description: 'How this assistant works' },
  { id: 'unlink', title: 'Disconnect this phone', description: "Stop getting this shop's reports on this phone" }
];

// Typing the number of a menu row works too (the plain-text menu numbers them in this order)
const SHORTCUTS = { '1': 'sales_today', '2': 'sales_week', '3': 'low_stock', '4': 'debtors', '5': 'laybys', '6': 'stock', '7': 'add_product', '8': 'help', '9': 'unlink' };

// Changing stock is a short conversation; an unfinished one is forgotten after this long
const STOCK_STEP_MS = 15 * 60 * 1000;
const MEASURED_UNITS = ['Kg', 'Litre', 'Metre']; // the same as the POS: these can have parts, others are whole numbers
const MAX_MATCHES = 10;                          // WhatsApp lists hold at most 10 rows

// Some services pass on a tapped row or button as its title, not its id
function choiceFromText(text) {
  const t = text.toLowerCase().replace(/\s+/g, ' ').trim();
  if (SHORTCUTS[t]) return SHORTCUTS[t];
  if (t === 'disconnect' || t === 'yes, disconnect') return 'unlink_yes';
  if (t === 'no, keep it') return 'menu';
  if (t === 'add another') return 'add_product';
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

  const linkSnap = await deps.db.collection('waLinks').doc(from).get();
  const link = linkSnap.exists ? linkSnap.data() : null;
  const stockStep = link ? activeStockStep(link, deps.now) : null;

  // A link code: "123456", "123 456" (as the POS shows it) or "LINK 123456",
  // unless this phone is in the middle of typing a stock quantity
  const code = text.replace(/[\s-]+/g, '').match(/^(?:link)?(\d{6})$/i);
  if (code && !message.choice && !stockStep) return linkPhone(from, code[1], deps);

  if (!link) return deps.send.text(from, notLinkedText());

  const tenantSnap = await deps.db.collection('tenants').doc(link.tenantId).get();
  const tenant = tenantSnap.exists ? tenantSnap.data() : null;
  if (!tenant || tenant.status !== 'active') {
    return deps.send.text(from, tenant && tenant.status === 'suspended'
      ? `🔒 *${tenant.businessName || 'This shop'}* is suspended, so reports are paused. Contact Steady Core to reactivate it.`
      : '🔒 This shop is not active on Steady Core POS yet, so there are no reports to show.');
  }

  // While a product or stock question is open, a number is the answer to it, not a menu number
  const typed = choiceFromText(text);
  const choice = message.choice || (stockStep && /^\d+$/.test(text) ? '' : typed);
  if (choice !== 'unlink' && !hasProAccess(tenant, deps.now)) {
    return deps.send.text(from, `🔒 WhatsApp reports are part of the *Pro* plan. *${tenant.businessName || 'This shop'}* is not on Pro right now.\n\nThe shop owner can upgrade in Steady Core POS: *Admin Settings → Plan & Billing*.`);
  }

  const shop = { id: link.tenantId, name: tenant.businessName || 'your shop', symbol: await currencySymbol(deps.db, link.tenantId) };
  if ((link.missedShifts || []).length) await sendMissedShifts(from, shop, deps);

  // In the middle of changing stock, what they type belongs to that (unless they ask for the menu)
  if (choice.startsWith('stk') || choice === 'stock') return stockChoice(from, choice, stockStep, shop, deps);
  if (choice === 'add_product' || choice.startsWith('new')) return newProductChoice(from, choice, stockStep, shop, deps);
  if (stockStep && !message.choice && !/^(menu|cancel|stop)$/i.test(text)) return stockText(from, text, stockStep, shop, deps);
  if (stockStep) await setStockStep(from, null, deps);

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

// ---------- Changing stock ----------
// Find the product → pick it → "Add received" or "Correct count" → type the number → confirm.
// Saved like the POS's Restock and Edit Product: the stock history says it came from this phone,
// and stock received is also recorded as a stock purchase at the product's cost price.
function activeStockStep(link, now) {
  const s = link && link.stockStep;
  return s && now.getTime() - (Number(s.at) || 0) < STOCK_STEP_MS ? s : null;
}

function setStockStep(from, step, { db, now }) {
  return db.collection('waLinks').doc(from).update({ stockStep: step ? { ...step, at: now.getTime() } : null });
}

function isMeasured(unit) {
  return MEASURED_UNITS.includes(unit);
}

function qtyLabel(n, unit) {
  return `${trimQty(Number(n) || 0)} ${unit || 'Pcs'}`;
}

async function shopProduct(db, shop, sku) {
  if (!sku) return null;
  const snap = await db.collection('products').doc(sku).get();
  const p = snap.exists ? snap.data() : null;
  return p && p.tenantId === shop.id ? { sku, ...p } : null;
}

const STOCK_ACTIONS = [
  { id: 'add', title: 'Add received', words: ['1', 'add', 'add received', 'received', 'restock'] },
  { id: 'set', title: 'Correct count', words: ['2', 'correct', 'correct count', 'set', 'count'] }
];

function askAction(from, product, deps) {
  return deps.send.buttons(from,
    `📦 *${product.name}* (${product.branch || '—'})\nIn stock now: *${qtyLabel(product.stock, product.unit)}*\n\nWhat do you want to do?`,
    [...STOCK_ACTIONS.map(a => ({ id: `stk${a.id}:${product.sku}`, title: a.title })), { id: 'stkx', title: 'Cancel' }],
    'Reply *1* to add stock you received, *2* to correct the count, or *cancel*.');
}

async function stockChoice(from, choice, step, shop, deps) {
  if (choice === 'stock') {
    await setStockStep(from, { step: 'search' }, deps);
    return deps.send.text(from, `📦 *Update stock — ${shop.name}*\n\nSend the product's name (or part of it) or its barcode.\n\nSend *cancel* to stop.`);
  }
  if (choice === 'stkx') {
    await setStockStep(from, null, deps);
    return deps.send.text(from, 'Stock change cancelled. Nothing was changed.\n\nSend *menu* for more.');
  }
  if (choice === 'stkok') return saveStockChange(from, step, shop, deps);

  const [kind, sku] = choice.split(':');
  const product = await shopProduct(deps.db, shop, sku);
  if (!product) return deps.send.text(from, "That product isn't in this shop any more. Send *menu* and pick *Update stock* to search again.");
  if (kind === 'stk') { // picked from the list
    await setStockStep(from, { step: 'action', sku }, deps);
    return askAction(from, product, deps);
  }
  const action = kind === 'stkadd' ? 'add' : kind === 'stkset' ? 'set' : '';
  if (!action) return sendMenu(from, shop, deps);
  return askQuantity(from, product, action, deps);
}

async function askQuantity(from, product, action, deps) {
  await setStockStep(from, { step: 'qty', sku: product.sku, action }, deps);
  const whole = isMeasured(product.unit) ? '' : ', as a whole number';
  return deps.send.text(from, action === 'add'
    ? `How many *${product.unit || 'Pcs'}* of *${product.name}* did you receive${whole}?`
    : `How many *${product.unit || 'Pcs'}* of *${product.name}* are there really${whole}? It has *${qtyLabel(product.stock, product.unit)}* in the system now.`);
}

async function stockText(from, text, step, shop, deps) {
  if (String(step.step).startsWith('new-')) return newProductText(from, text, step, shop, deps);
  const t = text.toLowerCase().replace(/\s+/g, ' ').trim();

  if (step.step === 'search' || (step.step === 'pick' && !/^\d+$/.test(t))) return searchProducts(from, text, shop, deps);

  if (step.step === 'pick') { // a number from the plain-text list
    const sku = (step.matches || [])[Number(t) - 1];
    if (!sku) return deps.send.text(from, `Reply with a number from the list, or type another name. Send *cancel* to stop.`);
    return stockChoice(from, 'stk:' + sku, step, shop, deps);
  }

  const product = await shopProduct(deps.db, shop, step.sku);
  if (!product) {
    await setStockStep(from, null, deps);
    return deps.send.text(from, "That product isn't in this shop any more. Send *menu* and pick *Update stock* to search again.");
  }

  if (step.step === 'action') {
    const action = STOCK_ACTIONS.find(a => a.words.includes(t));
    return action ? askQuantity(from, product, action.id, deps) : askAction(from, product, deps);
  }

  if (step.step === 'qty') {
    const qty = Number(t.replace(/,/g, ''));
    const whole = !isMeasured(product.unit);
    if (!/^\d+(\.\d+)?$/.test(t.replace(/,/g, '')) || !isFinite(qty) || (whole && !Number.isInteger(qty))) {
      return deps.send.text(from, `Send just the number${whole ? ', a whole number' : ''}, e.g. *12*. Send *cancel* to stop.`);
    }
    if (step.action === 'add' && qty <= 0) return deps.send.text(from, 'Send how many you received: more than 0. Send *cancel* to stop.');
    const now = Number(product.stock) || 0;
    const after = step.action === 'add' ? now + qty : qty;
    if (after === now) {
      await setStockStep(from, null, deps);
      return deps.send.text(from, `*${product.name}* already has ${qtyLabel(now, product.unit)}. Nothing was changed.\n\nSend *menu* for more.`);
    }
    await setStockStep(from, { step: 'confirm', sku: product.sku, action: step.action, qty }, deps);
    let summary = `*${product.name}* (${product.branch || '—'})\n${qtyLabel(now, product.unit)} → *${qtyLabel(after, product.unit)}*`;
    if (step.action === 'add') {
      const cost = Math.round(qty * (Number(product.costPrice) || 0) * 100) / 100;
      if (cost > 0) summary += `\n\nIt will also be recorded as a stock purchase of ${moneyText(cost, shop.symbol)}, paid from the bank.`;
    }
    return deps.send.buttons(from, `${summary}\n\nSave this?`,
      [{ id: 'stkok', title: 'Yes, save' }, { id: 'stkx', title: 'Cancel' }],
      'Reply *yes* to save it, or *cancel*.');
  }

  if (step.step === 'confirm') {
    if (['yes', 'y', '1', 'yes, save', 'save', 'ok'].includes(t)) return saveStockChange(from, step, shop, deps);
    if (['no', 'n', '2', 'cancel'].includes(t)) return stockChoice(from, 'stkx', step, shop, deps);
    return deps.send.text(from, 'Reply *yes* to save it, or *cancel*.');
  }
  return sendMenu(from, shop, deps);
}

async function searchProducts(from, text, shop, deps) {
  const q = text.toLowerCase().trim();
  if (q.length < 2) return deps.send.text(from, 'Send at least 2 letters of the product name, or its barcode.');
  const snap = await deps.db.collection('products').where('tenantId', '==', shop.id).get();
  const matches = snap.docs.map(d => ({ sku: d.id, ...d.data() }))
    .filter(p => String(p.barcode || '').toLowerCase() === q || String(p.name || '').toLowerCase().includes(q))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)) || String(a.branch).localeCompare(String(b.branch)));
  if (!matches.length) {
    await setStockStep(from, { step: 'search' }, deps);
    return deps.send.text(from, `No product matches "${text}". Try another name, part of it, or the barcode. Send *cancel* to stop.\n\nIf it's new, send *Add product*.`);
  }
  if (matches.length === 1) return stockChoice(from, 'stk:' + matches[0].sku, null, shop, deps);
  const shown = matches.slice(0, MAX_MATCHES);
  await setStockStep(from, { step: 'pick', matches: shown.map(p => p.sku) }, deps);
  const more = matches.length > MAX_MATCHES ? `\n\nShowing ${MAX_MATCHES} of ${matches.length}: type more of the name to narrow it down.` : '';
  return deps.send.list(from, `Found ${matches.length} product${matches.length === 1 ? '' : 's'} for "${text}". Tap *Products* and pick one.${more}`, 'Products',
    shown.map(p => ({ id: 'stk:' + p.sku, title: String(p.name || 'Product').slice(0, 24),
      description: `${p.branch || '—'} · ${qtyLabel(p.stock, p.unit)} in stock`.slice(0, 72) })));
}

async function saveStockChange(from, step, shop, deps) {
  const { db, now } = deps;
  if (!step || step.step !== 'confirm') return deps.send.text(from, 'That change has expired. Send *menu* and pick *Update stock* to start again.');
  const ref = db.collection('products').doc(step.sku);
  const result = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const p = snap.exists ? snap.data() : null;
    if (!p || p.tenantId !== shop.id) return null;
    const before = Number(p.stock) || 0;
    // The count is checked again here: a sale made while they were typing still counts
    const change = Math.round((step.action === 'add' ? step.qty : step.qty - before) * 1000) / 1000;
    const user = `WhatsApp +${from}`;
    if (change !== 0) {
      tx.update(ref, { stock: Math.round((before + change) * 1000) / 1000 });
      tx.set(db.collection('stockLog').doc(), {
        date: now, type: step.action === 'add' ? 'Restock' : 'Correction', sku: step.sku, itemName: p.name,
        change, branch: p.branch, tenantId: shop.id, user
      });
    }
    const cost = step.action === 'add' ? Math.round(step.qty * (Number(p.costPrice) || 0) * 100) / 100 : 0;
    if (cost > 0) {
      tx.set(db.collection('finance').doc(), {
        date: now, type: 'Inventory Purchase', amount: cost, paidFrom: 'Bank',
        description: `Stock Purchase: ${step.qty}x ${p.name}`, branch: p.branch, tenantId: shop.id, user
      });
    }
    tx.update(db.collection('waLinks').doc(from), { stockStep: null });
    return { p, before, after: before + change };
  });
  if (!result) {
    await setStockStep(from, null, deps);
    return deps.send.text(from, "That product isn't in this shop any more, so nothing was changed.");
  }
  return deps.send.text(from, `✅ Saved. *${result.p.name}* (${result.p.branch || '—'}) now has *${qtyLabel(result.after, result.p.unit)}*.\n\nSend *menu* for more, or pick *Update stock* again.`);
}

// ---------- Adding a new product ----------
// Shop (if there are several) → name → cost → price → stock → barcode → confirm. The quick way is
// one message at the name step: "Bread, 0.90, 1.20, 50". Saved like the POS's Add Product, with its
// stock history and its cost in Finance. It shares `stockStep` with stock changes (steps "new-...").
const UNIT_WORDS = {
  Pcs: ['pcs', 'pc', 'piece', 'pieces', 'each', 'unit', 'units'], Box: ['box', 'boxes'], Pack: ['pack', 'packs', 'packet', 'packets'],
  Bottle: ['bottle', 'bottles'], Dozen: ['dozen', 'dozens'], Kg: ['kg', 'kgs', 'kilo', 'kilos'],
  Litre: ['litre', 'litres', 'liter', 'liters', 'l'], Metre: ['metre', 'metres', 'meter', 'meters', 'm']
};

// "1.20", "$1.20" or "1,200.50" → a number, anything else → null ("1,20" is refused, not read as 120)
function readMoney(text, symbol) {
  let t = String(text).trim();
  for (const s of [symbol, '$']) if (s && t.startsWith(s)) t = t.slice(s.length).trim();
  if (!/^(\d{1,9}|\d{1,3}(,\d{3}){1,2})(\.\d{1,2})?$/.test(t)) return null;
  return Number(t.replace(/,/g, ''));
}

// "50", "50 boxes" or "12.5 kg" → { stock, unit }, or null
function readStock(text) {
  const m = String(text).trim().toLowerCase().match(/^(\d{1,9}(?:\.\d{1,3})?)\s*([a-z]*)\.?$/);
  if (!m) return null;
  const unit = m[2] ? Object.keys(UNIT_WORDS).find(u => UNIT_WORDS[u].includes(m[2])) : 'Pcs';
  const stock = Number(m[1]);
  return unit && (isMeasured(unit) || Number.isInteger(stock)) ? { stock, unit } : null;
}

async function shopBranches(db, shop) {
  const snap = await db.collection('branches').where('tenantId', '==', shop.id).get();
  return [...new Set(snap.docs.map(d => d.data().name).filter(n => n && n !== 'HQ'))].sort((a, b) => a.localeCompare(b));
}

const NEW_QUESTIONS = {
  'new-cost': d => `What does one *${d.name}* cost you to buy? e.g. *0.90*`,
  'new-price': d => `What do you sell *${d.name}* for? e.g. *1.20*`,
  'new-stock': () => 'How many do you have in stock now?\n\nSend a number, e.g. *50*. For other units add the word, e.g. *12.5 kg* or *10 boxes*. Send *0* if you have none yet.',
  'new-barcode': () => 'Send the *barcode* number, or *skip* if it has none.'
};

async function askNew(from, step, draft, deps) {
  await setStockStep(from, { step, draft }, deps);
  return deps.send.text(from, NEW_QUESTIONS[step](draft));
}

async function askNewName(from, branch, shop, deps) {
  await setStockStep(from, { step: 'new-name', draft: { branch } }, deps);
  return deps.send.text(from, `🆕 *Add product — ${branch}*\n\nSend the product's *name*.\n\nOr send everything in one message: name, cost price, selling price, stock. For example:\n*Bread, 0.90, 1.20, 50*\n\nSend *cancel* to stop.`);
}

async function newProductChoice(from, choice, step, shop, deps) {
  if (choice === 'newx') {
    await setStockStep(from, null, deps);
    return deps.send.text(from, 'Cancelled. No product was added.\n\nSend *menu* for more.');
  }
  if (choice === 'newok') return saveNewProduct(from, step, shop, deps);

  const branches = await shopBranches(deps.db, shop);
  if (!branches.length) {
    await setStockStep(from, null, deps);
    return deps.send.text(from, 'This business has no shop yet. Add one in Steady Core POS under *Admin Settings* first, because every product belongs to a shop.');
  }
  // A shop tapped in the list, or "Add another", which stays in the same shop
  const named = choice.startsWith('newbr:') ? branches.find(b => b === choice.slice(6)) : null;
  if (named) return askNewName(from, named, shop, deps);
  if (branches.length === 1) return askNewName(from, branches[0], shop, deps);

  await setStockStep(from, { step: 'new-branch', branches }, deps);
  const question = `🆕 *Add product — ${shop.name}*\n\nWhich shop is it for?`;
  if (branches.length > MAX_MATCHES) {
    return deps.send.text(from, `${question} Reply with a number:\n${branches.map((b, n) => `${n + 1}. ${b}`).join('\n')}`);
  }
  return deps.send.list(from, question, 'Shops', branches.map(b => ({ id: 'newbr:' + b, title: b.slice(0, 24), description: b.length > 24 ? b.slice(0, 72) : 'Add the product here' })));
}

async function newProductText(from, text, step, shop, deps) {
  const t = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const draft = step.draft || {};
  const say = message => deps.send.text(from, message);

  if (step.step === 'new-branch') {
    const names = step.branches || [];
    const branch = names.find(b => b.toLowerCase() === t) || names.find(b => b.slice(0, 24).trim().toLowerCase() === t) || (/^\d+$/.test(t) ? names[Number(t) - 1] : null);
    return branch ? askNewName(from, branch, shop, deps) : say('Choose a shop from the list, or type its name. Send *cancel* to stop.');
  }

  if (step.step === 'new-name') {
    // The quick way. Commas can also be part of a name, so the last three parts must be numbers
    const parts = text.split(',').map(p => p.trim());
    if (parts.length >= 4) {
      const [cost, price] = parts.slice(-3, -1).map(p => readMoney(p, shop.symbol));
      const stock = readStock(parts[parts.length - 1]);
      const name = parts.slice(0, -3).join(', ').replace(/\s+/g, ' ').trim();
      if (name && name.length <= 100 && cost !== null && price !== null && stock) {
        return askNew(from, 'new-barcode', { ...draft, name, cost, price, ...stock }, deps);
      }
      return say("I couldn't read that. Send: name, cost price, selling price, stock. For example:\n*Bread, 0.90, 1.20, 50*\n\nOr send only the name and I'll ask for the rest.");
    }
    const name = text.replace(/\s+/g, ' ').trim();
    if (!name || name.length > 100 || /^\d+$/.test(name)) return say("Send the product's *name*, e.g. *Bread*. Send *cancel* to stop.");
    return askNew(from, 'new-cost', { ...draft, name }, deps);
  }

  if (step.step === 'new-cost' || step.step === 'new-price') {
    const amount = readMoney(text, shop.symbol);
    if (amount === null) return say('Send just the price, e.g. *1.20*. Send *cancel* to stop.');
    return step.step === 'new-cost'
      ? askNew(from, 'new-price', { ...draft, cost: amount }, deps)
      : askNew(from, 'new-stock', { ...draft, price: amount }, deps);
  }

  if (step.step === 'new-stock') {
    const stock = readStock(text);
    if (!stock) return say(`Send a number, e.g. *50*, *10 boxes* or *12.5 kg*. Only Kg, Litre and Metre can have parts.\n\nUnits: ${Object.keys(UNIT_WORDS).join(', ')}. Send *cancel* to stop.`);
    return askNew(from, 'new-barcode', { ...draft, ...stock }, deps);
  }

  if (step.step === 'new-barcode') {
    const barcode = ['skip', 'no', 'none', '-'].includes(t) ? '' : text.trim();
    if (!text.trim() || /\s/.test(barcode) || barcode.length > 64) return say('Send the barcode number without spaces, or *skip*.');
    return confirmNewProduct(from, { ...draft, barcode }, shop, deps);
  }

  if (['yes', 'y', '1', 'yes, save', 'save', 'ok'].includes(t)) return saveNewProduct(from, step, shop, deps);
  if (['no', 'n', '2'].includes(t)) return newProductChoice(from, 'newx', step, shop, deps);
  return say('Reply *yes* to save it, or *cancel*.');
}

async function confirmNewProduct(from, draft, shop, deps) {
  const snap = await deps.db.collection('products').where('tenantId', '==', shop.id).get();
  const here = snap.docs.map(d => d.data()).filter(p => p.branch === draft.branch);
  const sameBarcode = draft.barcode && here.find(p => String(p.barcode || '') === draft.barcode);
  if (sameBarcode) return deps.send.text(from, `That barcode is already used by *${sameBarcode.name}* in ${draft.branch}. Send another barcode, *skip*, or *cancel*.`);
  const sameName = here.find(p => String(p.name || '').trim().toLowerCase() === draft.name.toLowerCase());

  // The product's id is chosen now, so tapping "Yes, save" twice can't add it twice
  const sku = 'SKU-' + randomUUID().replace(/-/g, '').slice(0, 9).toUpperCase();
  await setStockStep(from, { step: 'new-confirm', sku, draft }, deps);
  const money = amount => moneyText(amount, shop.symbol);
  const total = Math.round(draft.stock * draft.cost * 100) / 100;
  const lines = [`🆕 *${draft.name}* (${draft.branch})`, `Cost: ${money(draft.cost)}`, `Selling price: *${money(draft.price)}*`,
    `Stock: ${qtyLabel(draft.stock, draft.unit)}`, `Barcode: ${draft.barcode || 'none'}`];
  if (sameName) lines.push('', `⚠️ ${draft.branch} already has a *${sameName.name}*, with ${qtyLabel(sameName.stock, sameName.unit)} in stock. If this is the same product, cancel and use *Update stock*.`);
  if (draft.price < draft.cost) lines.push('', '⚠️ The selling price is lower than the cost.');
  if (total > 0) lines.push('', `It will also be recorded as a stock purchase of ${money(total)}, paid from the bank.`);
  return deps.send.buttons(from, `${lines.join('\n')}\n\nSave this product?`,
    [{ id: 'newok', title: 'Yes, save' }, { id: 'newx', title: 'Cancel' }], 'Reply *yes* to save it, or *cancel*.');
}

async function saveNewProduct(from, step, shop, deps) {
  const { db, now } = deps;
  const expired = () => deps.send.text(from, 'There is no product waiting to be saved. Send *menu* and pick *Add product* to start again.');
  if (!step || step.step !== 'new-confirm') return expired();
  const { draft, sku } = step;
  const linkRef = db.collection('waLinks').doc(from);
  const result = await db.runTransaction(async tx => {
    const link = await tx.get(linkRef);
    const waiting = link.exists ? link.data().stockStep : null;
    if (!waiting || waiting.sku !== sku || waiting.step !== 'new-confirm') return 'expired'; // already saved by another tap
    if (draft.barcode) {
      const same = await tx.get(db.collection('products').where('tenantId', '==', shop.id).where('barcode', '==', draft.barcode));
      if (same.docs.some(d => d.data().branch === draft.branch)) return 'barcode';
    }
    const user = `WhatsApp +${from}`;
    tx.set(db.collection('products').doc(sku), {
      name: draft.name, barcode: draft.barcode, category: 'General', unit: draft.unit, costPrice: draft.cost, price: draft.price, photo: '',
      stock: draft.stock, branch: draft.branch, tenantId: shop.id, addedBy: user, dateAdded: now
    });
    tx.set(db.collection('stockLog').doc(), {
      date: now, type: 'New product', sku, itemName: draft.name, change: draft.stock, branch: draft.branch, tenantId: shop.id, user
    });
    const total = Math.round(draft.stock * draft.cost * 100) / 100;
    if (total > 0) {
      tx.set(db.collection('finance').doc(), {
        date: now, type: 'Inventory Purchase', amount: total, paidFrom: 'Bank',
        description: `Stock Purchase: ${draft.stock}x ${draft.name}`, branch: draft.branch, tenantId: shop.id, user
      });
    }
    tx.update(linkRef, { stockStep: null });
    return 'saved';
  });
  if (result === 'expired') return expired();
  if (result === 'barcode') {
    await setStockStep(from, { step: 'new-barcode', draft }, deps);
    return deps.send.text(from, 'That barcode was just used for another product. Send another barcode, *skip*, or *cancel*.');
  }
  return deps.send.buttons(from, `✅ *${draft.name}* was added to *${draft.branch}*, with ${qtyLabel(draft.stock, draft.unit)} in stock.\n\nIts category is General. You can change that or add a photo in Steady Core POS.`,
    [{ id: 'newbr:' + draft.branch, title: 'Add another' }, { id: 'menu', title: 'Menu' }],
    'Send *add another* for the next product, or *menu*.');
}

// ---------- Shift reports (sent by netlify/functions/shift-notify.mjs) ----------
function differenceText(difference, symbol) {
  if (!difference) return 'Balanced ✅';
  return `${difference > 0 ? 'Over' : 'Short'} by ${moneyText(Math.abs(difference), symbol)} ⚠️`;
}

// entry: a 'Shift Open' or 'Shift Close' record from `finance`
export function shiftReportText(entry, shop, tz) {
  const s = entry.shift || {};
  const when = d => { const date = toDate(d); return date ? `${shortDate(date, tz)}, ${timeLabel(date, tz)}` : '—'; };
  const money = (n, symbol) => moneyText(Number(n) || 0, symbol || shop.symbol);
  const cash = (title, d, symbol, opening) => {
    if (!d) return [];
    const lines = [`*${title}*`];
    if (opening && d.opening !== undefined) lines.push(`Opening cash: ${money(d.opening, symbol)}`);
    lines.push(`Should have: ${money(d.expected, symbol)}`, `${opening ? 'Counted' : 'Declared'}: ${money(d.counted, symbol)}`, `Result: *${differenceText(d.difference, symbol || shop.symbol)}*`);
    if (opening && d.banked) lines.push(`Taken out: ${money(d.banked, symbol)}`);
    if (opening && d.left !== undefined) lines.push(`Left for next shift: ${money(d.left, symbol)}`);
    return lines;
  };

  if (entry.type === 'Shift Open') {
    return [
      `🔓 *Shift opened — ${shop.name}*`,
      `${entry.branch} · ${entry.user}`,
      `_${when(entry.date)}_`,
      '',
      ...cash('Cash in the till', s.usd, null, false),
      ...(s.zig ? ['', ...cash('ZiG cash', s.zig, 'ZiG ', false)] : []),
      '',
      'Send *menu* for more reports.'
    ].join('\n');
  }
  const other = Object.entries(s.other || {}).filter(([, total]) => Number(total));
  return [
    `🧾 *Shift closed — ${shop.name}*`,
    `${entry.branch}`,
    `Opened: ${s.openedBy ? `${s.openedBy}, ` : ''}${when(s.openedAt || s.since)}`,
    `Closed: ${entry.user}, ${when(entry.date)}`,
    '',
    ...cash('Cash', s.usd, null, true),
    ...(s.zig ? ['', ...cash('ZiG cash', s.zig, 'ZiG ', true)] : []),
    ...(other.length ? ['', '*Not in the till*', ...other.map(([tender, total]) => `${tender}: ${money(total)}`)] : []),
    '',
    'Send *menu* for more reports.'
  ].join('\n');
}

// Reports that couldn't be sent to a phone wait in its `missedShifts` (record ids, oldest first)
// until it next messages the assistant, or the till's retry gets through. Whoever sends one takes
// it off the list first, so it isn't sent twice, and puts it back if sending fails.
const MAX_MISSED = 20;
const REPORT_BREAK = '\n\n— — —\n\n';

export function addMissedShifts(db, phone, tenantId, ids) {
  return db.runTransaction(async tx => {
    const ref = db.collection('waLinks').doc(phone);
    const snap = await tx.get(ref);
    if (!snap.exists || snap.data().tenantId !== tenantId) return; // disconnected meanwhile
    const list = [...new Set([...(snap.data().missedShifts || []), ...ids])];
    tx.update(ref, { missedShifts: list.slice(-MAX_MISSED) });
  });
}

// Takes one report (id), or all of them, off a phone's list. Returns the ids it took.
export function takeMissedShifts(db, phone, tenantId, id) {
  return db.runTransaction(async tx => {
    const ref = db.collection('waLinks').doc(phone);
    const snap = await tx.get(ref);
    const list = snap.exists && snap.data().tenantId === tenantId ? snap.data().missedShifts || [] : [];
    const taken = id ? list.filter(x => x === id) : list;
    if (taken.length) tx.update(ref, { missedShifts: list.filter(x => !taken.includes(x)) });
    return taken;
  });
}

// Never stops the answer to what they asked: a problem here is only logged
async function sendMissedShifts(from, shop, { db, send, tz }) {
  let waiting = [];
  try {
    waiting = await takeMissedShifts(db, from, shop.id);
    const snaps = await Promise.all(waiting.map(id => db.collection('finance').doc(id).get()));
    const reports = snaps.filter(s => s.exists && s.data().tenantId === shop.id)
      .map(s => ({ id: s.id, entry: s.data() }))
      .sort((a, b) => toDate(a.entry.date) - toDate(b.entry.date));
    waiting = reports.map(r => r.id);
    // Several reports share a message, up to WhatsApp's 4096 characters
    const messages = [];
    for (const r of reports) {
      const text = shiftReportText(r.entry, shop, tz).replace(/\n\nSend \*menu\*[^\n]*$/, '');
      const last = messages[messages.length - 1];
      if (last && last.text.length + text.length < 3800) { last.text += REPORT_BREAK + text; last.ids.push(r.id); }
      else messages.push({ text, ids: [r.id] });
    }
    if (messages.length) messages[0].text = `📬 *While you were away:* ${reports.length} shift report${reports.length === 1 ? '' : 's'}\n\n${messages[0].text}`;
    for (const m of messages) {
      await send.text(from, m.text);
      waiting = waiting.filter(id => !m.ids.includes(id));
    }
  } catch (e) {
    console.error('Could not send missed shift reports to', from, e.message);
    if (waiting.length) await addMissedShifts(db, from, shop.id, waiting).catch(err => console.error(err.message));
  }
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
    '1 Today\'s sales · 2 Last 7 days · 3 Low stock · 4 Debtors · 5 Laybys · 6 Update stock · 7 Add product · 9 Disconnect',
    '',
    'The figures come straight from Steady Core POS, the same as the dashboard. Sales made offline appear once the till uploads them.',
    '',
    '*Shift reports:* when a cashier opens or closes a shift, the report is sent here. WhatsApp only lets us send it if you have messaged this assistant in the last 24 hours, so send any message once a day to get them straight away. Any you miss arrive the next time you message.',
    '',
    '*Update stock:* add stock you received or correct a count. Every change is saved in the product\'s stock history with this phone\'s number.',
    '',
    '*Add product:* add a new product with its prices and stock. Answer one question at a time, or send it all in one message.',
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

export async function currencySymbol(db, tenantId) {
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
