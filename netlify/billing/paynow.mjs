// ==========================================
// PAYNOW (paynow.co.zw) — the parts Steady Core uses
// ==========================================
// Every message to and from Paynow carries a hash: SHA-512 of all the other values in order,
// followed by the integration key, in upper-case hex. A reply whose hash doesn't match is
// refused, so nobody can fake a "paid" answer.
//
//   startWeb    — Paynow's own payment page (cards, InnBucks, EcoCash, OneMoney...): returns a link
//   startMobile — EcoCash / OneMoney: the customer's phone asks them for their PIN
//   poll        — asks Paynow what happened to a payment

import crypto from 'node:crypto';

const WEB_URL = 'https://www.paynow.co.zw/interface/initiatetransaction';
const MOBILE_URL = 'https://www.paynow.co.zw/interface/remotetransaction';

// Paynow statuses that mean the money arrived, and those that mean it never will
const PAID = ['paid', 'awaiting delivery', 'delivered'];
const FAILED = ['cancelled', 'failed', 'disputed', 'refunded'];

export function paynowHash(values, key) {
  const text = Object.entries(values).filter(([k]) => k.toLowerCase() !== 'hash').map(([, v]) => v).join('') + String(key).toLowerCase();
  return crypto.createHash('sha512').update(text, 'utf8').digest('hex').toUpperCase();
}

export function createPaynow({ id, key, fetchImpl = fetch }) {
  async function post(url, values) {
    const body = new URLSearchParams(values);
    body.append('hash', paynowHash(values, key));
    const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    const text = await res.text();
    if (!res.ok) throw new Error(`Paynow answered ${res.status}`);
    return readReply(text);
  }

  // Paynow's answer, checked. Error answers carry no hash.
  function readReply(text) {
    const values = Object.fromEntries(new URLSearchParams(text.trim()));
    const status = String(values.status || '').toLowerCase();
    if (status === 'error') return { ok: false, error: values.error || 'Paynow refused the payment' };
    if (!values.hash || values.hash.toUpperCase() !== paynowHash(values, key)) throw new Error('Paynow reply failed its security check');
    return { ok: true, values };
  }

  // Values must not need escaping inside the hash: the caller keeps reference and info plain
  function base({ reference, amount, info, email, resultUrl, returnUrl }) {
    return {
      resulturl: resultUrl,
      returnurl: returnUrl,
      reference,
      amount: Number(amount).toFixed(2),
      id: String(id),
      additionalinfo: info,
      authemail: email || '',
      status: 'Message'
    };
  }

  return {
    async startWeb(payment) {
      const reply = await post(WEB_URL, base(payment));
      if (!reply.ok) return reply;
      return { ok: true, pollUrl: reply.values.pollurl, redirectUrl: reply.values.browserurl };
    },

    async startMobile(payment, phone, method) {
      const values = Object.assign(base(payment), { phone, method });
      delete values.status; values.status = 'Message'; // status stays last, as Paynow expects
      const reply = await post(MOBILE_URL, values);
      if (!reply.ok) return reply;
      return { ok: true, pollUrl: reply.values.pollurl, instructions: reply.values.instructions || '' };
    },

    // { state: 'paid' | 'failed' | 'waiting', amount, reference, paynowReference, status }
    async poll(pollUrl) {
      if (!/^https:\/\/www\.paynow\.co\.zw\//i.test(pollUrl)) throw new Error('Not a Paynow address');
      const res = await fetchImpl(pollUrl, { method: 'POST' });
      if (!res.ok) throw new Error(`Paynow answered ${res.status}`);
      const reply = readReply(await res.text());
      if (!reply.ok) return { state: 'waiting', status: reply.error };
      const v = reply.values;
      const status = String(v.status || '').toLowerCase();
      return {
        state: PAID.includes(status) ? 'paid' : FAILED.includes(status) ? 'failed' : 'waiting',
        status: v.status || '',
        amount: Number(v.amount),
        reference: v.reference || '',
        paynowReference: v.paynowreference || ''
      };
    }
  };
}
