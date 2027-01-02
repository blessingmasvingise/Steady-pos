// ==========================================
// STEADY CORE POS - FIREBASE CONFIGURATION
// ==========================================
// Kept in this file so the app can never start without it. The names differ from the old
// firebase-config.js, so a phone still holding that file in its offline copy can't clash.
const STEADY_FIREBASE_CONFIG = {
  apiKey: "AIzaSy" + "AnZzPTG8WYUy2DlZNEdZJfCcq0TxTkfU8",
  authDomain: "steadycore-pos.firebaseapp.com",
  projectId: "steadycore-pos",
  storageBucket: "steadycore-pos.firebasestorage.app",
  messagingSenderId: "363610717788",
  appId: "1:363610717788:web:43cfa8aafc44bba9d8f099"
};

// An old page may already have started Firebase through firebase-config.js
if (!firebase.apps.length) firebase.initializeApp(STEADY_FIREBASE_CONFIG);

// The only people who see the Super Admin module (client onboarding). The same list is in
// firestore.rules (isSuperAdmin), which is what actually enforces it: change both together.
const STEADY_SUPER_ADMINS = ["makwavararatm@gmail.com", "blessingmasvingise22@gmail.com"];

function isSuperAdminEmail(email) {
  return !!email && STEADY_SUPER_ADMINS.includes(String(email).toLowerCase());
}

// Steady Core's own WhatsApp number, shown to shops waiting for approval or suspended.
// Digits only with the country code, e.g. "263771234567". Leave empty to hide the button.
const STEADY_SUPPORT_WHATSAPP = "263776001822";

// The WhatsApp reports assistant's own number (digits with the country code). Until it is
// set, Admin Settings → WhatsApp says the assistant isn't switched on yet.
const STEADY_ASSISTANT_WHATSAPP = "263720202836";

// "I'll send EcoCash myself" in Plan & Billing: Steady Core's EcoCash number (as people type it,
// e.g. "077 123 4567") and the name EcoCash shows for it. Leave the number empty to hide that option.
const STEADY_ECOCASH_NUMBER = "0776001822";
const STEADY_ECOCASH_NAME = "Blessing Masvingise";

// Turns a phone number as typed (e.g. "077 123 4567" or "+263 77...") into a wa.me link.
// A number starting with 0 is taken to be Zimbabwean.
function whatsappLink(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("0")) digits = "263" + digits.slice(1);
  return "https://wa.me/" + digits;
}

const db = firebase.firestore();
const auth = firebase.auth();

// ⚡ The signed-in shop account. Every record is stamped with it and every query filters by it,
// because the Firestore security rules only allow a shop to touch its own records.
function currentTenantId() {
  const u = firebase.auth().currentUser;
  return u ? u.uid : null;
}

// ⚡ Modern Offline Persistence
db.enablePersistence({ synchronizeTabs: true })
  .catch(function(err) { console.error("Offline persistence error:", err.code); });

console.log("Steady Core POS System Authorized (Steady Core PBC).");

// ==========================================
// GLOBAL VARIABLES & STARTUP
// ==========================================
var currentCart = [];
var cartBranch = null; // The branch the cart's items were picked from
var globalPOSProducts = []; 
var globalInventoryData = []; 
var systemUsers = []; 
var allBranches = ["HQ"]; // HQ is the permanent Master View
var loggedInUser = "Admin"; 
var currentUserRole = "Admin"; 
var offlineQueue = JSON.parse(localStorage.getItem('smartMisOfflineQueue')) || [];
var globalExchangeRates = { "ZiG": 13.56, "Swipe": 15.0, "EcoCash": 15.0 }; 
var globalBaseSymbol = "$"; 
var globalCreditRules = []; // ⚡ Stores Admin-approved credit packages
var currentDeviceId = null;  // set when this device is signed in as a linked till (see TILLS & DEVICES)

// 🛡️ The Ultimate Virus Killer for "undefined" currency symbol
if (globalBaseSymbol === "undefined" || !globalBaseSymbol) { globalBaseSymbol = "$"; }

// ==========================================
// STARTUP & NETWORK LISTENERS
// ==========================================
window.onload = function() {
  if (isPinLocked()) toggleLoginView('pin');
  updateNetworkStatus(); 
  // ⚡ Nothing is loaded from the database here: that waits for sign-in (see onAuthStateChanged)
};

window.addEventListener('online', updateNetworkStatus);
window.addEventListener('offline', updateNetworkStatus);

// ==========================================
// FIREBASE AUTHENTICATION LISTENER
// ==========================================
// This acts as a traffic light. It waits for Google Auth to finish
// BEFORE asking the database for any sensitive tenant information.
firebase.auth().onAuthStateChanged(async (user) => {
  if (user) {
    console.log("Steady Core POS Authorized for Tenant:", user.uid);

    // A linked till always works on staff PINs
    await noteTillSession(user);

    // 0. Back from Paynow's payment page: see how the payment went first
    await finishReturnedPayment();

    // The shop must be active (not suspended) and its trial or plan not run out
    if (!(await checkShopAccess(user))) return;
    refreshSuperAdminNav();

    // 1. Fetch system data securely using the confirmed UID
    await initializeSystemData(user.uid);
    watchEarlierSaves(); // saves left from before the app was closed
    updateNetworkStatus();
    
    // 2. Open the app, unless this till is in PIN mode: then refreshing the page must not skip the PIN
    if (isPinLocked()) showPinScreen();
    else {
      document.getElementById('login-overlay').style.display = 'none';
      loadDashboardUI();
    }

    // 3. Now it is completely safe to load the products and inventory
    setTimeout(() => {
      if (navigator.onLine) {
          loadProducts();
          fetchInventory();
      }
    }, 1000);

  } else {
    currentDeviceId = null;
    console.log("Awaiting Authorization or Offline PIN...");
    // The user is not fully logged in to Firebase yet.
    // The UI remains locked. Do NOT fetch Firestore data here.
    // PIN profiles only load once the shop account is signed in, so ask for that first.
    if (isPinLocked() && navigator.onLine) toggleLoginView('email');
  }
});

// ==========================================
// SHOP ACCOUNT STATUS (managed from the Super Admin module, below)
// ==========================================
// Every shop has a record in `tenants`, named by its uid, with a status:
//   pending   — from before the free trial: waiting for Steady Core to approve it
//   active    — open for business, while its trial or paid plan lasts (see PLANS & BILLING)
//   suspended — locked by Steady Core
// The Firestore rules refuse all shop data unless the status is active and the plan has not
// run out; this only shows the shop a clear screen instead of permission errors.


let pendingRegistration = null; // business details from the register form, while the account is created
let pendingShopName = '';      // the first shop's name from the register form (createFirstShop)
let accessCheck = null;         // { uid, promise }: the check runs once per sign-in
let stopTenantListener = null;

function checkShopAccess(user) {
  if (!accessCheck || accessCheck.uid !== user.uid) {
    accessCheck = { uid: user.uid, promise: runShopAccessCheck(user) };
  }
  return accessCheck.promise;
}

async function runShopAccessCheck(user) {
  const ref = db.collection('tenants').doc(user.uid);
  let snap;
  try {
    snap = await ref.get();
  } catch (e) {
    // Offline with nothing saved on this device: let the till work. Sales sync later only if the shop is active.
    console.warn("Could not check shop status:", e.message);
    return true;
  }

  let tenant = snap.exists ? snap.data() : null;
  const superAdmin = isSuperAdminEmail(user.email) && !isTillDevice(); // a till never acts as Steady Core

  // Steady Core's super admins always get in (once their email is confirmed): open their own shop if needed
  if (superAdmin && navigator.onLine && await confirmSuperAdminEmail(user)) {
    try {
      if (!tenant) {
        tenant = {
          businessName: user.email, email: user.email, whatsapp: '', status: 'active', legacy: false,
          plan: '', paidUntil: null, billingExempt: true, notes: 'Steady Core super admin',
          createdAt: firebase.firestore.Timestamp.fromDate(new Date(user.metadata.creationTime)),
          approvedAt: firebase.firestore.FieldValue.serverTimestamp(), approvedBy: user.email.toLowerCase()
        };
        await ref.set(tenant);
      } else if (tenant.status !== 'active' || tenant.billingExempt !== true) {
        await ref.update({ status: 'active', billingExempt: true, updatedAt: firebase.firestore.FieldValue.serverTimestamp(), updatedBy: user.email.toLowerCase() });
        tenant.status = 'active';
        tenant.billingExempt = true;
      }
    } catch (e) {
      console.error("Could not open the super admin's shop:", e);
    }
  }

  if (!tenant) {
    if (!navigator.onLine) return true;

    // Every new shop opens at once on the free trial (TRIAL_DAYS, every feature switched on)
    tenant = {
      businessName: pendingRegistration ? pendingRegistration.businessName : (user.email || 'Unnamed shop'),
      email: user.email || '',
      whatsapp: pendingRegistration ? pendingRegistration.whatsapp : '',
      status: 'active',
      legacy: false,
      plan: 'trial',
      paidUntil: null,
      branchesPaid: 0,
      notes: '',
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    try {
      await ref.set(tenant);
    } catch (e) {
      console.error("Could not record shop:", e);
      showAccountStatus('error', tenant, e.message);
      return false;
    }
  }
  pendingRegistration = null;

  // The trial ends TRIAL_DAYS after registering, by the server's clock (the rules check it)
  if (tenant.plan === 'trial' && !tenant.paidUntil && navigator.onLine) {
    try {
      const created = (await ref.get({ source: 'server' })).data().createdAt;
      const paidUntil = new firebase.firestore.Timestamp(created.seconds + TRIAL_DAYS * 86400, created.nanoseconds);
      await ref.update({ paidUntil });
      tenant = Object.assign({}, tenant, { createdAt: created, paidUntil });
    } catch (e) {
      console.error("Could not start the free trial:", e);
      showAccountStatus('error', tenant, e.message);
      return false;
    }
  }

  if (tenant.status !== 'active') {
    // A super admin who hasn't confirmed their email yet is asked to do that instead
    showAccountStatus(superAdmin ? 'verify' : tenant.status, tenant);
    return false;
  }

  currentTenant = tenant;
  startPlanWatch();
  if (billingState(tenant).kind === 'expired') {
    planLocked = true;
    showAccountStatus('expired', tenant);
    watchShopStatus(user.uid); // opens again by itself once a payment is confirmed
    return false;
  }

  // Lets Steady Core see when each shop last opened the app
  if (navigator.onLine) {
    ref.update({ lastSeenAt: firebase.firestore.FieldValue.serverTimestamp() }).catch(() => {});
  }
  watchShopStatus(user.uid);
  return true;
}

// Fetches the latest email-confirmed state, and refreshes the login token so the
// database rules see it too (they only let confirmed super admin emails in)
async function confirmSuperAdminEmail(user) {
  try {
    await user.reload();
    const fresh = firebase.auth().currentUser || user;
    if (!fresh.emailVerified) return false;
    const token = await fresh.getIdTokenResult();
    if (!token.claims.email_verified) await fresh.getIdToken(true);
    return true;
  } catch (e) {
    console.warn("Could not check email confirmation:", e.message);
    return false;
  }
}

async function sendVerificationLink(btn) {
  const user = firebase.auth().currentUser;
  if (!user) return;
  if (btn) btn.disabled = true;
  try {
    await user.sendEmailVerification();
    alert(`A confirmation link was sent to ${user.email}. Click it (check spam too), then come back and press "Check again" / "I've confirmed it".`);
  } catch (e) {
    alert("Could not send the link: " + e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// If Steady Core suspends the shop while it is open, lock the screen straight away
function watchShopStatus(uid) {
  if (stopTenantListener) stopTenantListener();
  stopTenantListener = db.collection('tenants').doc(uid).onSnapshot(doc => {
    if (!doc.exists) return;
    if (doc.data().status !== 'active') return showAccountStatus(doc.data().status, doc.data());
    currentTenant = doc.data();
    enforcePlan(); // a payment, a plan change, or the plan running out
  }, () => {});
}

function showAccountStatus(kind, tenant, detail) {
  const screens = {
    pending: {
      icon: '⏳',
      title: 'Waiting for activation',
      text: 'Your business is registered. Steady Core will activate your account shortly. You can sign in again once it is approved.'
    },
    suspended: {
      icon: '⛔',
      title: 'Account suspended',
      text: 'This shop has been suspended by Steady Core. Please get in touch to restore access.'
    },
    verify: {
      icon: '✉️',
      title: 'Confirm your email',
      text: 'This is a Steady Core super admin login. Confirm your email address first: send the link, click it in your inbox, then press "Check again".'
    },
    expired: {
      icon: '💳',
      title: tenant && tenant.plan === 'trial' ? 'Your free trial has ended' : 'Your plan has ended',
      text: 'Choose a plan and pay to keep using Steady Core POS. Your products, sales and staff are all kept, ready for when you come back.'
    },
    error: {
      icon: '⚠️',
      title: 'Could not open your account',
      text: 'Something went wrong checking your shop. Please try again.'
    }
  };
  const s = screens[kind] || screens.error;

  document.getElementById('accountStatusIcon').textContent = s.icon;
  document.getElementById('accountStatusTitle').textContent = s.title;
  document.getElementById('accountStatusText').textContent = s.text;

  const extra = [];
  if (tenant && tenant.businessName && kind !== 'verify') extra.push(tenant.businessName);
  if (kind === 'suspended' && tenant && tenant.suspendedReason) extra.push('Reason: ' + tenant.suspendedReason);
  if (detail) extra.push(detail);
  document.getElementById('accountStatusDetail').textContent = extra.join(' — ');

  const support = document.getElementById('accountStatusWhatsApp');
  const supportLink = STEADY_SUPPORT_WHATSAPP ? whatsappLink(STEADY_SUPPORT_WHATSAPP) : '';
  support.style.display = supportLink && kind !== 'verify' ? '' : 'none';
  if (supportLink) {
    // Start the chat with who is writing, so Steady Core can find the shop straight away
    const shop = tenant ? [tenant.businessName, tenant.email].filter(Boolean).join(', ') : '';
    const text = `Hello Steady Core, I need help with my Steady Core POS account${shop ? ' (' + shop + ')' : ''}.`;
    support.href = supportLink + '?text=' + encodeURIComponent(text);
  }

  document.getElementById('accountStatusVerify').style.display = kind === 'verify' ? '' : 'none';
  document.getElementById('accountStatusPay').style.display = kind === 'expired' ? '' : 'none';
  document.getElementById('account-status-overlay').style.display = 'flex';
}

// "Check again": the shop may have been approved since. Reloading runs the whole sign-in afresh.
function recheckShopAccess() {
  location.reload();
}

// Fully signs the shop account out of this device (the normal Log Out only locks the till)
async function signOutShopAccount(force) {
  // Saves still on this device only upload while this shop account is signed in here
  const waiting = force === true ? [] : connectionState().waiting;
  if (waiting.length && !confirm(`${waiting.length} save${waiting.length === 1 ? ' has' : 's have'} not uploaded yet (${waiting.slice(0, 3).map(p => p.label).join(', ')}${waiting.length > 3 ? '...' : ''}).\n\nIf you sign the shop out now, they stay stuck on this device until the same shop signs in here again. Connect to the internet and wait for "waiting to upload" to go away first.\n\nSign out anyway?`)) return;
  if (stopTenantListener) { stopTenantListener(); stopTenantListener = null; }
  if (stopThisTillWatch) { stopThisTillWatch(); stopThisTillWatch = null; }
  accessCheck = null;
  localStorage.removeItem('posPinLocked');
  localStorage.removeItem('scDeviceId');
  await firebase.auth().signOut();
  location.reload();
}

// ==========================================
// PLANS & BILLING
// ==========================================
// Every shop starts on a 5-day free trial with everything switched on. After that it pays per
// branch for 30 days at a time, on one of three plans. When the paid-until date passes, the shop
// can keep selling for 3 more days with a warning, then it is locked until it pays.
// The Firestore rules (shopActive) enforce the dates; the payment itself is checked and applied
// on the server (netlify/functions/billing.mjs). The same plan numbers are in
// netlify/billing/plans.mjs: change both together.

const STEADY_PLANS = {
  starter:  { name: 'Starter',  price: 10, features: ['Point of Sale & receipts', 'Inventory, with Edit Many', 'Sales history & dashboard', 'Cashier shifts & shift reports', 'Sales & stock reports', 'Works offline', 'Unlimited staff'] },
  business: { name: 'Business', price: 18, features: ['Everything in Starter', 'Quotations & invoices, with your logo and bank details', 'Finance & Till, profit & loss', 'Debtors, laybys & credit sales', 'Creditors (supplier bills)', 'Interbranch transfers'] },
  pro:      { name: 'Pro',      price: 25, features: ['Everything in Business', 'WhatsApp reports assistant', 'AI Insights', 'Human Resources: payslips, payroll & leave', 'Branch comparison report', 'Production (manufacturing or poultry), on request', 'Priority support'] }
};
const TRIAL_DAYS = 5;
const GRACE_DAYS = 3;
const PERIOD_DAYS = 30;
const DAY_MS = 86400000;

// The screens each plan opens. Screens not listed here (Super Admin) are not part of any plan.
const PLAN_VIEWS = {
  starter: ['dashboard', 'pos', 'inventory', 'history', 'settings'],
  business: ['dashboard', 'pos', 'inventory', 'history', 'settings', 'quotes', 'invoices', 'finance', 'pnl', 'transfers', 'debtors', 'laybys', 'creditors'],
  pro: ['dashboard', 'pos', 'inventory', 'history', 'settings', 'quotes', 'invoices', 'finance', 'pnl', 'transfers', 'debtors', 'laybys', 'creditors', 'insights', 'hr']
};
// Smaller pieces: 'credit' = layby and credit sales at the till and Credit Packages; 'whatsapp' = the assistant;
// 'branches' = the branch comparison report; 'production' = the Production screen, for shops it is switched on for
const PLAN_EXTRAS = { starter: [], business: ['credit'], pro: ['credit', 'whatsapp', 'branches', 'production'] };

// The plans changed on 3 January 2027. Shops that registered before then keep, on top of the lists
// above, what their plan had until that day, also after they renew or change plan.
const PLANS_CHANGED_AT = Date.parse('2027-01-03T00:00:00+02:00');
const PLAN_KEPT = {
  starter: ['quotes', 'invoices', 'production'],
  business: ['quotes', 'invoices', 'production', 'branches'],
  pro: []
};
function keepsOldPlan(t) {
  const registered = saDate(t && t.createdAt);
  return !registered || registered.getTime() < PLANS_CHANGED_AT; // the oldest records have no date
}
function planKeeps(plan, item) {
  return PLAN_KEPT[plan].includes(item) && keepsOldPlan(currentTenant);
}
// The cheapest plan that has each screen or piece, for the "upgrade" message
function planNeededFor(item) {
  return ['starter', 'business', 'pro'].find(p => PLAN_VIEWS[p].includes(item) || PLAN_EXTRAS[p].includes(item)) || 'pro';
}

let currentTenant = null;   // this shop's record in `tenants`, kept live by watchShopStatus
let planLocked = false;     // the "plan has ended" screen is showing
let planTimer = null;

function billingStarted(t) {
  return !!t && (t.billingExempt === true || t.plan === 'trial' || !!STEADY_PLANS[t.plan]);
}

// { kind: 'exempt' | 'legacy' | 'trial' | 'paid' | 'grace' | 'expired', end, daysLeft }
function billingState(t, now = Date.now()) {
  if (!t) return { kind: 'legacy' };
  if (t.billingExempt === true) return { kind: 'exempt' };
  if (!billingStarted(t)) return { kind: 'legacy' }; // from before billing: Super Admin moves it on
  const end = saDate(t.paidUntil);
  if (!end) return { kind: 'expired', end: null };
  const left = end.getTime() - now;
  if (left > 0) return { kind: t.plan === 'trial' ? 'trial' : 'paid', end, daysLeft: Math.ceil(left / DAY_MS) };
  const graceLeft = end.getTime() + GRACE_DAYS * DAY_MS - now;
  if (graceLeft > 0) return { kind: 'grace', end, daysLeft: Math.ceil(graceLeft / DAY_MS) };
  return { kind: 'expired', end };
}

// The paid plan whose limits apply now, or null when everything is open (trial, exempt, older shops)
function activePlanId() {
  const t = currentTenant;
  return t && !t.billingExempt && STEADY_PLANS[t.plan] ? t.plan : null;
}

function planAllowsView(view) {
  const plan = activePlanId();
  return !plan || !PLAN_VIEWS.pro.includes(view) || PLAN_VIEWS[plan].includes(view) || planKeeps(plan, view);
}

function planAllows(extra) {
  const plan = activePlanId();
  return !plan || PLAN_EXTRAS[plan].includes(extra) || planKeeps(plan, extra);
}

// switchView asks this first: true means "not on this plan", and the upgrade offer is shown
function planBlocksView(view) {
  if (planAllowsView(view)) return false;
  offerUpgrade(view);
  return true;
}

function offerUpgrade(item) {
  const need = STEADY_PLANS[planNeededFor(item)];
  const now = STEADY_PLANS[activePlanId()];
  if (confirm(`This is part of the ${need.name} plan. Your shop is on ${now ? now.name : 'a smaller plan'}.\n\nOpen Plan & Billing to upgrade?`)) {
    openBilling({ plan: planNeededFor(item) });
  }
}

function billableBranches() {
  return Math.max(1, allBranches.filter(b => b !== 'HQ').length);
}

// Same sum as newPaidUntil in netlify/billing/plans.mjs, to show the new date before paying
function previewPaidUntil(t, plan, branches, now = Date.now()) {
  const end = saDate(t && t.paidUntil);
  let extra = 0;
  if (end && end.getTime() > now) {
    const left = end.getTime() - now;
    if (t.plan === 'trial') extra = left;
    else if (STEADY_PLANS[t.plan]) {
      extra = left * (STEADY_PLANS[t.plan].price * Math.max(1, Number(t.branchesPaid) || 1)) / (STEADY_PLANS[plan].price * branches);
    }
  }
  return new Date(now + PERIOD_DAYS * DAY_MS + Math.min(extra, 365 * DAY_MS));
}

function money(n) {
  return '$' + Number(n).toFixed(2);
}

function planLabel(t) {
  if (!t) return '—';
  if (t.billingExempt) return 'Steady Core (no charge)';
  if (t.plan === 'trial') return 'Free trial';
  if (STEADY_PLANS[t.plan]) return `${STEADY_PLANS[t.plan].name} × ${Math.max(1, Number(t.branchesPaid) || 1)} branch${(Number(t.branchesPaid) || 1) > 1 ? 'es' : ''}`;
  return t.plan || '—';
}

// Runs whenever this shop's record changes, and every few minutes as time passes
function enforcePlan() {
  if (!currentTenant || currentTenant.status !== 'active') return;
  const state = billingState(currentTenant);
  if (state.kind === 'expired') {
    planLocked = true;
    showAccountStatus('expired', currentTenant);
    return;
  }
  if (planLocked) { location.reload(); return; } // paid while locked: start afresh with the data
  applyPlanToUI();
}

function startPlanWatch() {
  if (!planTimer) planTimer = setInterval(enforcePlan, 5 * 60 * 1000);
}

// Hides what the plan doesn't include, and shows the trial / renewal banner
function applyPlanToUI() {
  PLAN_VIEWS.pro.forEach(view => {
    const nav = document.getElementById('nav-' + view);
    if (nav) nav.classList.toggle('plan-locked', !planAllowsView(view));
  });
  const creditTab = document.getElementById('tab-set-credit');
  if (creditTab) creditTab.classList.toggle('plan-locked', !planAllows('credit'));
  const waTab = document.getElementById('tab-set-whatsapp');
  if (waTab) waTab.classList.toggle('plan-locked', !planAllows('whatsapp'));
  ['quoteBtn', 'invoiceBtn', 'saleInvoiceBtn', 'tab-set-documents'].forEach(id => {
    document.getElementById(id).classList.toggle('plan-locked', !planAllowsView('invoices'));
  });
  const prodNav = document.getElementById('nav-production');
  if (prodNav) {
    prodNav.style.display = canOpenProduction() ? 'block' : 'none';
    prodNav.textContent = productionMode() === 'poultry' ? '🐔 Poultry farm' : '🏭 Production';
  }
  const prodView = document.getElementById('view-production');
  if (prodView && prodView.style.display === 'block' && !canOpenProduction() && typeof switchView === 'function') switchView('pos');

  const tender = document.getElementById('tenderType');
  if (tender) {
    Array.from(tender.options).forEach(o => {
      if (o.value === 'Layby' || o.value === 'Credit Sale') { o.disabled = !planAllows('credit'); o.hidden = !planAllows('credit'); }
    });
    if (tender.selectedOptions[0] && tender.selectedOptions[0].disabled) {
      tender.selectedIndex = 0;
      if (typeof toggleLaybyUI === 'function') toggleLaybyUI();
    }
  }

  // Someone already on a screen the plan no longer has goes back to the till
  const open = PLAN_VIEWS.pro.find(v => { const el = document.getElementById('view-' + v); return el && el.style.display === 'block'; });
  if (open && !planAllowsView(open) && typeof switchView === 'function') switchView('pos');

  renderPlanBanner();
}

function renderPlanBanner() {
  const banner = document.getElementById('plan-banner');
  if (!banner) return;
  const s = billingState(currentTenant);
  let text = '', tone = '';
  if (s.kind === 'trial') {
    text = `🎁 Free trial: ${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'} left, with every feature switched on. Choose a plan to keep going after ${saFmtDate(s.end)}.`;
  } else if (s.kind === 'paid' && s.daysLeft <= 5) {
    text = `Your ${planLabel(currentTenant)} plan ends on ${saFmtDate(s.end)}. Renew now so the tills don't stop.`;
    tone = 'warn';
  } else if (s.kind === 'grace') {
    text = `⚠️ Your ${currentTenant.plan === 'trial' ? 'free trial' : 'plan'} ended on ${saFmtDate(s.end)}. Pay within ${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'} or Steady Core POS will lock.`;
    tone = 'bad';
  }
  banner.style.display = text ? 'flex' : 'none';
  banner.className = 'plan-banner ' + tone;
  document.getElementById('planBannerText').textContent = text;
  document.getElementById('planBannerBtn').textContent = s.kind === 'trial' ? 'Choose a plan' : 'Pay now';
}

// ---------- The Plan & Billing window ----------
let billPlan = 'business';
let billPollTimer = null;

function openBilling(opts = {}) {
  if (!firebase.auth().currentUser) return alert("Sign in with the shop email first.");
  const t = currentTenant || {};
  if (t.billingExempt) return alert("This is a Steady Core shop: it doesn't pay for a plan.");
  billPlan = opts.plan || (STEADY_PLANS[t.plan] ? t.plan : 'business');
  document.getElementById('billBranches').value = Math.max(opts.branches || 0, billableBranches(), Number(t.branchesPaid) || 0, 1);
  document.getElementById('billMsg').textContent = '';
  document.getElementById('payRef').value = '';
  if (!document.getElementById('payPhone').value && t.whatsapp) document.getElementById('payPhone').value = t.whatsapp;
  document.getElementById('billManualOpt').style.display = STEADY_ECOCASH_NUMBER ? '' : 'none';

  const s = billingState(t);
  const now = {
    trial: `You're on the free trial until ${saFmtDate(s.end)}.`,
    paid: `You're on ${planLabel(t)}, paid until ${saFmtDate(s.end)}.`,
    grace: `Your plan ended on ${saFmtDate(s.end)}. Pay within ${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'} to keep using Steady Core POS.`,
    expired: 'Your plan has ended. Pay to open Steady Core POS again: your products, sales and staff are all kept.'
  }[s.kind] || 'Choose a plan for your shop.';
  document.getElementById('billCurrent').textContent = now + ' Prices are per branch, for 30 days.' +
    (currentTenant && keepsOldPlan(currentTenant) ? ' Your shop joined before the plans changed, so it keeps Quotations and Invoices on every plan.' : '');

  stopBillPolling();
  billSetBusy(false);
  billRender();
  billShowClaim();
  document.getElementById('billDialog').showModal();
}

function billClose() {
  stopBillPolling();
  document.getElementById('billDialog').close();
}

function billMethod() {
  const el = document.querySelector('input[name="billMethod"]:checked');
  return el ? el.value : 'ecocash';
}

function billBranches() {
  const n = Math.floor(Number(document.getElementById('billBranches').value));
  return n >= 1 && n <= 50 ? n : 0;
}

function billChoose(plan) {
  billPlan = plan;
  billRender();
}

function billRender() {
  document.getElementById('billPlans').innerHTML = Object.entries(STEADY_PLANS).map(([id, p]) => `
    <button type="button" class="bill-plan${id === billPlan ? ' on' : ''}" aria-pressed="${id === billPlan}" onclick="billChoose('${id}')">
      <span class="bill-plan-name">${p.name}</span>
      <span class="bill-plan-price">$${p.price}<small> / branch / 30 days</small></span>
      <ul>${p.features.map(f => `<li>${escapeHtml(f)}</li>`).join('')}</ul>
    </button>`).join('');

  const branches = billBranches();
  const total = branches ? STEADY_PLANS[billPlan].price * branches : 0;
  document.getElementById('billTotal').textContent = branches ? money(total) : '—';
  document.getElementById('billUntil').textContent = branches
    ? `After paying, your shop is on ${STEADY_PLANS[billPlan].name} for ${branches} branch${branches > 1 ? 'es' : ''} until about ${saFmtDate(previewPaidUntil(currentTenant, billPlan, branches))}` +
      (billingState(currentTenant).kind === 'trial' ? ' (your trial days are kept).' : '.')
    : 'Enter between 1 and 50 branches.';

  const method = billMethod();
  document.getElementById('billPhoneWrap').style.display = method === 'ecocash' || method === 'onemoney' ? '' : 'none';
  document.getElementById('billManualWrap').style.display = method === 'manual' ? '' : 'none';
  document.getElementById('billWebNote').style.display = method === 'web' ? '' : 'none';
  document.getElementById('billManualSteps').innerHTML = STEADY_ECOCASH_NUMBER
    ? `1. On EcoCash, send <b>${money(total)}</b> to <b>${escapeHtml(STEADY_ECOCASH_NUMBER)}</b>${STEADY_ECOCASH_NAME ? ' (' + escapeHtml(STEADY_ECOCASH_NAME) + ')' : ''}.<br>2. Type the reference from the EcoCash SMS below and press Send.<br>3. Steady Core checks it and switches your plan on, usually within a few hours.`
    : '';
  document.getElementById('billPayBtn').textContent = method === 'manual' ? 'Send for confirmation' : `Pay ${branches ? money(total) : ''}`;
}

function billSetBusy(busy) {
  document.getElementById('billPayBtn').disabled = busy;
  document.querySelectorAll('#billDialog .bill-plan, #billDialog input').forEach(el => { el.disabled = busy; });
}

function billSay(text, tone) {
  const msg = document.getElementById('billMsg');
  msg.textContent = text;
  msg.className = 'bill-msg ' + (tone || '');
}

async function billPay(event) {
  event.preventDefault();
  const branches = billBranches();
  if (!branches) return billSay('Enter between 1 and 50 branches.', 'bad');
  if (!navigator.onLine) return billSay('Paying needs an internet connection. Connect and try again.', 'bad');
  const method = billMethod();
  if (method === 'manual') return billSendClaim(branches);

  billSetBusy(true);
  billSay(method === 'web' ? 'Opening Paynow…' : 'Starting the payment…');
  try {
    const result = await billingApi({ action: 'start', plan: billPlan, branches, method, phone: document.getElementById('payPhone').value });
    if (result.redirectUrl) {
      localStorage.setItem('scPendingPayment', result.id);
      location.href = result.redirectUrl;
      return;
    }
    billSay(`📱 Check your phone: approve the payment of ${money(result.amount)} with your ${method === 'onemoney' ? 'OneMoney' : 'EcoCash'} PIN. This window updates by itself.`);
    pollPayment(result.id);
  } catch (e) {
    billSetBusy(false);
    billSay(e.message, 'bad');
  }
}

async function billingApi(body) {
  const user = firebase.auth().currentUser;
  if (!user) throw new Error('Sign in with the shop email first.');
  const res = await fetch('/api/billing', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await user.getIdToken() },
    body: JSON.stringify(body)
  });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  if (!res.ok) throw new Error(data.error || `The payment service answered ${res.status}. Try again in a minute.`);
  return data;
}

function stopBillPolling() {
  if (billPollTimer) { clearTimeout(billPollTimer); billPollTimer = null; }
}

// Asks every 5 seconds for 4 minutes: EcoCash prompts time out well before that
function pollPayment(id, started = Date.now()) {
  stopBillPolling();
  billPollTimer = setTimeout(async () => {
    let r;
    try { r = await billingApi({ action: 'check', id }); } catch (e) { r = { status: 'waiting' }; }
    if (r.status === 'paid') {
      billSay(`✅ Payment received. Your shop is on ${STEADY_PLANS[r.plan].name} until ${saFmtDate(r.paidUntil)}. Reloading…`, 'good');
      setTimeout(() => location.reload(), 2500);
    } else if (r.status === 'failed') {
      billSetBusy(false);
      billSay('The payment was cancelled or did not go through. Nothing was charged. You can try again.', 'bad');
    } else if (r.status === 'review') {
      billSetBusy(false);
      billSay('Paynow reported something unusual with this payment. Steady Core will check it and contact you.', 'bad');
    } else if (Date.now() - started > 4 * 60 * 1000) {
      billSetBusy(false);
      billSay("We haven't heard from Paynow yet. If you approved the payment, your plan switches on by itself within a few minutes: reopen this window to check.", 'bad');
    } else {
      pollPayment(id, started);
    }
  }, 5000);
}

// Back from Paynow's payment page (…/?payment=<id>): find out how it went before opening the shop
async function finishReturnedPayment() {
  const params = new URLSearchParams(location.search);
  const fromPaynow = params.has('payment'); // otherwise the page was left for Paynow and reopened later
  const id = params.get('payment') || localStorage.getItem('scPendingPayment');
  if (!id || !navigator.onLine) return;
  localStorage.removeItem('scPendingPayment');
  if (fromPaynow) history.replaceState(null, '', location.pathname);
  for (let i = 0; i < 4; i++) {
    let r;
    try { r = await billingApi({ action: 'check', id }); } catch (e) { return; }
    if (r.status === 'paid') return alert(`✅ Payment received. Your shop is on ${STEADY_PLANS[r.plan].name} until ${saFmtDate(r.paidUntil)}.`);
    if (r.status === 'failed') return fromPaynow && alert('The payment was cancelled or did not go through. Nothing was charged.');
    if (!fromPaynow) return;
    await new Promise(done => setTimeout(done, 3000));
  }
  alert("Paynow hasn't confirmed the payment yet. If you paid, your plan switches on by itself within a few minutes.");
}

// ---------- "I'll send EcoCash myself" ----------
async function billSendClaim(branches) {
  const reference = document.getElementById('payRef').value.trim();
  const sender = document.getElementById('billSender').value.trim();
  if (reference.length < 4) return billSay('Type the reference from the EcoCash SMS.', 'bad');
  const user = firebase.auth().currentUser;
  billSetBusy(true);
  try {
    await db.collection('paymentClaims').add({
      tenantId: user.uid,
      businessName: (currentTenant && currentTenant.businessName) || '',
      email: user.email,
      plan: billPlan,
      branches,
      amount: STEADY_PLANS[billPlan].price * branches,
      ecocashReference: reference,
      senderPhone: sender.slice(0, 20),
      status: 'pending',
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });
    billSay('✅ Sent. Steady Core will check the EcoCash payment and switch your plan on, usually within a few hours.', 'good');
    billShowClaim();
  } catch (e) {
    billSay('Could not send it: ' + e.message, 'bad');
  } finally {
    billSetBusy(false);
  }
}

// The latest "I sent EcoCash" for this shop, if it is waiting or was turned down
async function billShowClaim() {
  const note = document.getElementById('billClaimNote');
  note.style.display = 'none';
  const user = firebase.auth().currentUser;
  if (!user || !navigator.onLine) return;
  try {
    const snap = await db.collection('paymentClaims').where('tenantId', '==', user.uid).get();
    const claims = snap.docs.map(d => d.data()).sort((a, b) => (saDate(b.createdAt) || 0) - (saDate(a.createdAt) || 0));
    const c = claims[0];
    if (!c || c.status === 'confirmed') return;
    note.textContent = c.status === 'pending'
      ? `⏳ Your EcoCash payment of ${money(c.amount)} (reference ${c.ecocashReference}) is waiting for Steady Core to confirm it.`
      : `❌ Your EcoCash payment (reference ${c.ecocashReference}) was not confirmed${c.rejectReason ? ': ' + c.rejectReason : ''}. Contact Steady Core if you think this is wrong.`;
    note.className = 'bill-claim ' + (c.status === 'pending' ? '' : 'bad');
    note.style.display = '';
  } catch (e) {
    console.warn('Could not load EcoCash payments:', e.message);
  }
}

// ---------- Saves waiting to upload, and the connection badge ----------
// Every save made through commitOrQueue is noted on this device until the server confirms it, so
// staff can see what is still waiting. The saves themselves are kept by Firestore on the device and
// survive closing the app; they are lost only if the browser's data is cleared before they upload.
const PENDING_KEY = 'scPendingSaves';
const WEAK_AFTER_MS = 20000; // a save still waiting this long while "online" means the connection is weak

function pendingSaves() {
  try { return JSON.parse(localStorage.getItem(PENDING_KEY)) || []; } catch (e) { return []; }
}

function setPendingSaves(list) {
  localStorage.setItem(PENDING_KEY, JSON.stringify(list));
  updateNetworkStatus();
}

function notePendingSave(label) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  setPendingSaves(pendingSaves().concat([{ id, label: String(label), at: Date.now(), tenant: currentTenantId() }]));
  return id;
}

function clearPendingSave(id) {
  setPendingSaves(pendingSaves().filter(p => p.id !== id));
}

// Saves noted before the app was closed: Firestore still holds them, and says when they have all gone up
let pendingCheckRunning = false;
function watchEarlierSaves() {
  const before = Date.now();
  if (pendingCheckRunning || !pendingSaves().some(p => p.at <= before)) return;
  pendingCheckRunning = true;
  db.waitForPendingWrites()
    .then(() => setPendingSaves(pendingSaves().filter(p => p.at > before)))
    .catch(e => console.warn('Could not check the waiting saves:', e.message))
    .finally(() => { pendingCheckRunning = false; });
}

function connectionState() {
  const waiting = pendingSaves().filter(p => !p.tenant || p.tenant === currentTenantId());
  if (!navigator.onLine) return { kind: 'offline', waiting };
  if (waiting.some(p => Date.now() - p.at > WEAK_AFTER_MS)) return { kind: 'weak', waiting };
  return { kind: 'online', waiting };
}

let lastConnectionKind = null; // the PIN screen is forced only when the connection goes away, not on every refresh
function updateNetworkStatus() {
  const { kind, waiting } = connectionState();
  const statusEl = document.getElementById('network-status');
  if (statusEl) {
    const look = {
      online: ['🟢 Online', '#d1fae5', '#047857'],
      weak: ['🟠 Weak connection: saving on this device', '#ffedd5', '#c2410c'],
      offline: ['🔴 OFFLINE: saving on this device', '#fee2e2', '#b91c1c']
    }[kind];
    statusEl.textContent = look[0];
    statusEl.style.background = look[1];
    statusEl.style.color = look[2];
  }
  const n = waiting.length;
  const text = n ? `⏳ ${n} waiting to upload` : '';
  document.querySelectorAll('.upload-status').forEach(el => {
    el.textContent = text;
    el.style.display = n ? '' : 'none';
    el.classList.toggle('upload-stuck', kind !== 'online');
  });

  const wasOffline = lastConnectionKind === 'offline';
  lastConnectionKind = kind;
  if (kind === 'offline' && !wasOffline) {
    // ⚡ ZIM-PROOF: Force PIN UI and hide Google auth when offline
    if (typeof toggleLoginView === 'function') toggleLoginView('pin');
    if (document.getElementById('btnBackToGoogle')) document.getElementById('btnBackToGoogle').style.display = 'none';
  } else if (kind !== 'offline' && document.getElementById('btnBackToGoogle')) {
    document.getElementById('btnBackToGoogle').style.display = 'block';
  }
}

function showPendingSaves() {
  const { kind, waiting } = connectionState();
  if (!waiting.length) return alert("✅ Everything has been uploaded.");
  const list = waiting.slice(-15).map(p => `• ${p.label} (${new Date(p.at).toLocaleString()})`).join('\n');
  alert(`${waiting.length} save${waiting.length === 1 ? ' is' : 's are'} on this device, waiting to upload:\n\n${list}` +
    (waiting.length > 15 ? `\n...and ${waiting.length - 15} more` : '') +
    `\n\n${kind === 'online' ? 'Uploading now.' : 'They go up by themselves when the internet is back.'} Keep using this device, and don't clear its browser data or uninstall the app until they have.`);
}

window.addEventListener('online', () => setTimeout(watchEarlierSaves, 2000));
setInterval(updateNetworkStatus, 5000);

// ==========================================
// AUTHENTICATION & MASTER VIEW LOGIC
// ==========================================
let branchesLoadedFor = null; // the shop account whose branches this page has loaded

// "HQ" in the records is the view of every shop together. People see it as "Main".
function branchLabel(name) {
  return name === 'HQ' ? 'Main' : String(name == null ? '' : name);
}

function branchOption(name) {
  return `<option value="${escapeHtml(name)}">${escapeHtml(name === 'HQ' ? 'Main (all shops)' : name)}</option>`;
}

// Where someone starts: their own branch or, with a single shop, that shop, so they can sell at once
function startingBranch(branch) {
  if (branch && branch !== 'HQ') return branch;
  const shops = allBranches.filter(b => b !== 'HQ');
  return shops.length === 1 ? shops[0] : 'HQ';
}

// Returns what is wrong with a name for a branch, or ''
function branchNameProblem(name) {
  if (name.length > 40) return "Use a shop name of 40 letters or fewer.";
  if (['hq', 'main', 'main (all shops)'].includes(name.toLowerCase())) return `"${name}" is used for the view of all shops together. Choose another name.`;
  return '';
}

// A business with no branch has nowhere to sell from, so it gets one: the shop named when
// registering, or else named after the business. Always the same record, so it can't be made twice.
async function createFirstShop(tenantId) {
  const business = String((currentTenant && currentTenant.businessName) || '').trim();
  let name = pendingShopName || (business.includes('@') ? '' : business.slice(0, 40).trim());
  if (!name || branchNameProblem(name)) name = 'My Shop';
  await db.collection('branches').doc('first_' + tenantId).set({
    name, tenantId, addedAt: firebase.firestore.FieldValue.serverTimestamp()
  });
  pendingShopName = '';
  return name;
}

async function initializeSystemData(tenantId) {
  try {
    // ⚡ Explicitly filter by tenantId so Firestore security passes the request
    const bSnap = await db.collection('branches').where('tenantId', '==', tenantId).get();
    
    allBranches = ["HQ"]; 
    bSnap.forEach(doc => allBranches.push(doc.data().name));
    const firstLoad = branchesLoadedFor !== tenantId;
    branchesLoadedFor = tenantId;
    // Only when the server itself says there is none, and not for Steady Core's own accounts
    if (firstLoad && bSnap.empty && !bSnap.metadata.fromCache && currentTenant && !currentTenant.billingExempt) {
      try {
        allBranches.push(await createFirstShop(tenantId));
      } catch (e) {
        console.error("Could not create the first shop:", e); // it is tried again next time the app opens
      }
    }
    updateBranchDropdowns();
    if (firstLoad) {
      document.getElementById('activeBranch').value = startingBranch('HQ');
      checkMasterView();
    }

    // ⚡ Filter users by tenantId as well
    const uSnap = await db.collection('users').where('tenantId', '==', tenantId).get();
    
    systemUsers = [];
    uSnap.forEach(doc => {
      let d = doc.data(); d.id = doc.id; systemUsers.push(d);
    });

    if (!systemUsers.some(hasPin)) {
      // Tie the default admin to the tenantId so they don't lose access.
      // Its starting PIN can't log in: the owner is asked to choose a new one.
      const defaultAdmin = { name: "System Admin", role: "Admin", branch: "HQ", tenantId: tenantId, ...(await pinRecord(STARTING_PIN)) };
      await db.collection('users').doc(tenantId + '_admin').set(defaultAdmin);
      defaultAdmin.id = tenantId + '_admin';
      systemUsers.push(defaultAdmin);
    }
    
    const rulesSnap = await db.collection('settings').doc('creditRules_' + tenantId).get();
    if (rulesSnap.exists) {
        globalCreditRules = rulesSnap.data().packages || [];
        const limit = rulesSnap.data().cashierCreditLimit;
        cashierCreditLimit = typeof limit === 'number' ? limit : null;
    } else {
        globalCreditRules = [];
        cashierCreditLimit = null;
    }
    updateCreditDropdown();
    listenForCurrency(tenantId);
    listenForShopDetails(tenantId);

    const loginSelect = document.getElementById('loginUserSelect');
    if(loginSelect) {
      loginSelect.innerHTML = '<option value="">-- Select Profile --</option>';
      systemUsers.filter(hasPin).forEach(u => {
        loginSelect.innerHTML += `<option value="${escapeHtml(u.id)}">${escapeHtml(u.name)} (${escapeHtml(u.role)})</option>`;
      });
    }
    // PINs saved before hashing are replaced with hashes first, so the easy-PIN check can see them
    pinsReady = hashOldPins();
    checkStartingPins(); // the owner (signed in by email) replaces 1234 and other easy PINs

    if(document.getElementById('view-settings') && document.getElementById('view-settings').style.display === 'block'){
        loadSettingsUI();
    }

  } catch(e) {
    console.error("Error initializing data: ", e);
    alert("Database Sync Error: " + e.message);
  }
}

// ==========================================
// CURRENCY & EXCHANGE RATES
// ==========================================
// How much of each local payment type equals 1 of the base currency
const TENDER_RATES = { 'Cash (ZiG)': 'ZiG', 'Swipe': 'Swipe', 'EcoCash': 'EcoCash' };
const COUNTRY_SYMBOLS = { 'Zimbabwe': '$', 'South Africa': 'R', 'Nigeria': '₦', 'Kenya': 'KSh ', 'Zambia': 'K', 'Botswana': 'P', 'Ghana': 'GH₵' };
let currencySettings = null; // as saved for this shop, or null if never saved
let stopCurrencyListener = null;

function tenderRate(tender) {
  return Number(globalExchangeRates[TENDER_RATES[tender]]) || 1;
}

// Every till picks up a new rate as soon as it is saved, without reloading
function listenForCurrency(tenantId) {
  if (stopCurrencyListener) stopCurrencyListener();
  showCurrencySymbol();
  stopCurrencyListener = db.collection('settings').doc('exchangeRates_' + tenantId).onSnapshot(doc => {
    if (doc.exists) applyCurrency(doc.data());
  }, error => console.error("Could not load the exchange rates:", error));
}

function applyCurrency(settings) {
  currencySettings = settings;
  globalBaseSymbol = settings.symbol || '$';
  globalExchangeRates = { ...globalExchangeRates, ...settings.rates };
  showCurrencySymbol();
  if (currentCart.length > 0) updateCartUI();
}

function showCurrencySymbol() {
  document.querySelectorAll('.currency-symbol').forEach(el => { el.textContent = globalBaseSymbol; });
}

function fillCurrencyForm() {
  const saved = currencySettings || {};
  document.getElementById('countrySelect').value = saved.country || '';
  document.getElementById('baseCurrencySymbol').value = globalBaseSymbol.trim();
  document.getElementById('rateZiG').value = globalExchangeRates.ZiG;
  document.getElementById('rateSwipe').value = globalExchangeRates.Swipe;
  document.getElementById('rateEcoCash').value = globalExchangeRates.EcoCash;
  document.getElementById('currencyNote').textContent = saved.updatedOn
    ? `Last changed on ${new Date(saved.updatedOn).toLocaleString()} by ${saved.updatedBy}.`
    : "These are the rates the app came with. Check them and save your own.";
}

// Fills in the symbol for the chosen country. Outside Zimbabwe one currency is normal, so the rates become 1.
function autoDetectCurrency() {
  const country = document.getElementById('countrySelect').value;
  if (!COUNTRY_SYMBOLS[country]) return;
  document.getElementById('baseCurrencySymbol').value = COUNTRY_SYMBOLS[country].trim();
  if (country !== 'Zimbabwe') ['rateZiG', 'rateSwipe', 'rateEcoCash'].forEach(id => { document.getElementById(id).value = 1; });
}

async function saveExchangeRates() {
  if (currentUserRole !== "Admin") return alert("Only an Admin can change the currency settings.");
  if (!currentTenantId()) return alert("You must be signed in to change the currency settings, not just a PIN.");
  const country = document.getElementById('countrySelect').value;
  let symbol = document.getElementById('baseCurrencySymbol').value.trim();
  const rates = { ZiG: readAmount('rateZiG'), Swipe: readAmount('rateSwipe'), EcoCash: readAmount('rateEcoCash') };
  if (!symbol) return alert("Enter the currency symbol, e.g. $.");
  if (Object.values(rates).some(rate => !rate)) return alert("Enter every rate as a number above 0. Use 1 if it is the same as your base currency.");
  if (symbol === 'KSh') symbol = 'KSh '; // a word needs a space before the amount

  const btn = document.getElementById('saveRatesBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    const settings = { tenantId: currentTenantId(), country: country, symbol: symbol, rates: rates, updatedOn: Date.now(), updatedBy: loggedInUser };
    batch.set(db.collection('settings').doc('exchangeRates_' + currentTenantId()), settings);
    const confirmed = await commitOrQueue(batch, "The currency settings");
    applyCurrency(settings);
    fillCurrencyForm();
    alert(confirmed ? "Saved. Every till now uses these rates." : "Saved on this device. The other tills get the new rates when the internet is back.");
  } catch (error) {
    alert("Could not save the currency settings: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

function updateBranchDropdowns() {
  const activeB = document.getElementById('activeBranch');
  const userB = document.getElementById('newUserBranch');
  
  if(activeB) {
    let currentVal = activeB.value;
    activeB.innerHTML = '';
    activeB.innerHTML = allBranches.map(branchOption).join('');
    if(allBranches.includes(currentVal)) activeB.value = currentVal;
  }

  if(userB) {
    userB.innerHTML = '';
    userB.innerHTML = allBranches.map(branchOption).join('');
  }
}

// ⚡ PIN mode: switched on by Log Out or a PIN login, and off by signing in with the shop's email.
// It is remembered on the device so that refreshing the page still asks for a PIN.
// The till is on staff PINs: after Log Out, and always on a linked till
function isPinLocked() {
  return localStorage.getItem('posPinLocked') === 'yes' || !!currentDeviceId;
}

// ---------- PIN safety ----------
// Every new shop's first profile starts with this PIN. It can't be used to log in: the owner
// signs in with the shop email and is asked to choose a new one.
const STARTING_PIN = "1234";
const PIN_TRIES_ALLOWED = 5;
const PIN_LOCK_MINUTES = 5;

// Returns why a PIN is too easy to guess, or "" if it's fine
function pinProblem(pin) {
  pin = String(pin || "");
  if (pin.length < 4) return "The PIN must be at least 4 characters long.";
  if (/^(.)\1+$/.test(pin)) return "The PIN can't be the same character repeated (like 0000).";
  if ("01234567890".includes(pin) || "09876543210".includes(pin)) return "The PIN can't be a simple run of numbers like 1234 or 4321.";
  return "";
}

// ---------- PIN hashing ----------
// PINs are never stored as typed. Each profile keeps a random salt and a slow PBKDF2 hash,
// so a PIN can't be read from the database or a till's offline copy of it.
// `pin` holds a random placeholder instead: older copies of the app still cached on a till
// look for that field, and without it would re-create the 1234 admin profile.
const PIN_HASH_ITERATIONS = 150000;

function bytesToHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  return new Uint8Array(String(hex).match(/../g).map(h => parseInt(h, 16)));
}

async function hashPin(pin, saltHex, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(saltHex), iterations: iterations }, key, 256);
  return bytesToHex(new Uint8Array(bits));
}

// The fields to save on a profile for this PIN
async function pinRecord(pin) {
  const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  return {
    pinHash: await hashPin(pin, salt, PIN_HASH_ITERATIONS),
    pinSalt: salt,
    pinIterations: PIN_HASH_ITERATIONS,
    pin: '#' + bytesToHex(crypto.getRandomValues(new Uint8Array(12))), // placeholder, see above
    weakPin: !!(pin === STARTING_PIN || pinProblem(pin))
  };
}

function hasPin(user) {
  return !!(user.pinHash || user.pin);
}

async function pinMatches(user, pin) {
  if (user.pinHash) return (await hashPin(pin, user.pinSalt, user.pinIterations || PIN_HASH_ITERATIONS)) === user.pinHash;
  return !!user.pin && user.pin === pin; // a profile not converted yet
}

// Profiles saved before hashing still hold the PIN as typed: replace it with a hash
async function hashOldPins() {
  for (const u of systemUsers.filter(u => u.pin && !u.pinHash)) {
    try {
      const record = await pinRecord(u.pin);
      await commitOrQueue(db.batch().update(db.collection('users').doc(u.id), record), `The PIN of "${u.name}"`);
      Object.assign(u, record);
    } catch (e) {
      console.error("Could not secure the PIN of", u.name, e);
    }
  }
}

// Wrong PINs are counted on this device. After too many, the PIN screen waits a few minutes.
function pinFailState() {
  try { return JSON.parse(localStorage.getItem('posPinFails')) || { count: 0, until: 0 }; }
  catch (e) { return { count: 0, until: 0 }; }
}

function pinLockMessage() {
  const left = pinFailState().until - Date.now();
  if (left <= 0) return "";
  const minutes = Math.ceil(left / 60000);
  return `Too many wrong PINs. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}, or sign in with the shop email.`;
}

function recordWrongPin() {
  const state = pinFailState();
  state.count += 1;
  if (state.count % PIN_TRIES_ALLOWED === 0) state.until = Date.now() + PIN_LOCK_MINUTES * 60000;
  localStorage.setItem('posPinFails', JSON.stringify(state));
}

function clearWrongPins() {
  localStorage.removeItem('posPinFails');
}

// Signed in with the shop email: any profile still on the starting PIN (or another
// easy one like 0000) must get a new PIN before it can be used at the till.
let startingPinsChecked = false;
let pinsReady = Promise.resolve(); // old typed PINs finish turning into hashes
function checkStartingPins() {
  if (startingPinsChecked || isPinLocked() || !systemUsers.length) return;
  startingPinsChecked = true;
  pinsReady.then(() => setTimeout(replaceStartingPins, 600)); // let the screen appear first
}

async function replaceStartingPins() {
  const weakUsers = systemUsers.filter(u => u.weakPin);
  for (const u of weakUsers) {
    let message = `The profile "${u.name}" (${u.role}) has a PIN that is too easy to guess (like 1234 or 0000).\n\nChoose a new PIN for it (at least 4 characters):`;
    while (true) {
      const newPin = prompt(message);
      if (newPin === null) {
        alert(`"${u.name}" keeps its old PIN for now (the starting PIN 1234 never works at the till). You'll be asked again next time you sign in with the shop email.`);
        return;
      }
      const problem = pinProblem(newPin.trim());
      if (!problem) {
        try {
          const record = await pinRecord(newPin.trim());
          await commitOrQueue(db.batch().update(db.collection('users').doc(u.id), record), `The new PIN for "${u.name}"`);
          Object.assign(u, record);
          alert(`New PIN saved for "${u.name}".`);
        } catch (e) {
          alert(`Could not save the new PIN for "${u.name}": ${e.message}`);
        }
        break;
      }
      message = problem + "\n\nChoose a new PIN for " + u.name + ":";
    }
  }
}

function showPinScreen() {
  toggleLoginView('pin');
  document.getElementById('loginUserSelect').value = '';
  document.getElementById('loginPassword').value = '';
  document.getElementById('login-overlay').style.display = '';
}

// Locks the till for the next person. The shop account stays signed in, so PIN logins
// work offline and any sales waiting to upload are still sent.
function systemLogout() {
  if (currentCart.length > 0 && !confirm("There is an unfinished sale in the cart. Logging out will clear it. Continue?")) return;
  finishCheckoutUI();
  localStorage.setItem('posPinLocked', 'yes');
  refreshSuperAdminNav();
  showPinScreen();
}

// The shop owner signed in with email and password: full access, no PIN needed
function enterAsOwner() {
  localStorage.removeItem('posPinLocked');
  clearWrongPins();
  checkStartingPins();
  loggedInUser = "Admin";
  currentUserRole = "Admin";
  document.getElementById('authPassword').value = '';
  document.getElementById('login-overlay').style.display = 'none';
  switchView('dashboard');
  applyUserRoles({ role: "Admin", branch: "HQ" });
  refreshSuperAdminNav();
}

let pinCheckRunning = false;
async function processLogin() {
  const userId = document.getElementById('loginUserSelect').value;
  const pin = document.getElementById('loginPassword').value;

  if(!userId || !pin) return alert("Please select a profile and enter your PIN.");
  const locked = pinLockMessage();
  if (locked) return alert(locked);
  if (pinCheckRunning) return; // a double tap must not count as two tries

  const user = systemUsers.find(u => u.id === userId);
  let correct = false;
  pinCheckRunning = true;
  const loginBtn = document.getElementById('loginBtn');
  const loginBtnText = loginBtn ? loginBtn.textContent : '';
  if (loginBtn) { loginBtn.disabled = true; loginBtn.textContent = 'Checking…'; }
  try {
    correct = !!user && await pinMatches(user, pin);
  } catch (e) {
    return alert("Could not check the PIN on this device: " + e.message);
  } finally {
    pinCheckRunning = false;
    if (loginBtn) { loginBtn.disabled = false; loginBtn.textContent = loginBtnText; }
  }

  if(correct) {
    if (pin === STARTING_PIN) {
      document.getElementById('loginPassword').value = '';
      return alert("This profile still has the starting PIN 1234, which anyone could guess.\n\nThe shop owner must sign in with the shop email once and choose a new PIN.");
    }
    clearWrongPins();
    localStorage.setItem('posPinLocked', 'yes');
    loggedInUser = user.name;
    currentUserRole = user.role;
    
    applyUserRoles(user);
    refreshSuperAdminNav(); // cashiers never see the Super Admin module; an Admin PIN must enter the email's password
    
    document.getElementById('login-overlay').style.display = 'none';
    document.getElementById('loginPassword').value = '';
    
    if(typeof switchView === "function") {
        if (user.role === "Cashier") switchView('pos');
        else switchView('dashboard');
    }
  } else {
    recordWrongPin();
    document.getElementById('loginPassword').value = '';
    alert(pinLockMessage() || "Incorrect Authorization Key (PIN).");
  }
}

// ==========================================
// LOGIN UI TOGGLE & EMAIL AUTH LOGIC
// ==========================================

function toggleLoginView(view) {
  const registerView = document.getElementById('email-register-view');
  const emailView = document.getElementById('email-auth-view');
  const pinView = document.getElementById('pin-auth-view');
  const linkView = document.getElementById('link-auth-view');

  if (registerView) registerView.style.display = 'none';
  if (emailView) emailView.style.display = 'none';
  if (pinView) pinView.style.display = 'none';
  if (linkView) linkView.style.display = 'none';

  if (view === 'link' && linkView) {
    linkView.style.display = 'block';
  } else if (view === 'pin' && pinView) {
    pinView.style.display = 'block';
    // Staff profiles only come once the device is signed in to a shop (linked, or with the shop email)
    const notLinked = document.getElementById('pinNotLinked');
    if (notLinked) notLinked.style.display = firebase.auth().currentUser || localStorage.getItem('posPinLocked') === 'yes' ? 'none' : '';
  } else if (view === 'register' && registerView) {
    registerView.style.display = 'block';
  } else if (emailView) {
    emailView.style.display = 'block';
  }
}

async function loginWithEmail() {
    const email = document.getElementById('loginEmail').value;
    // ⚡ FIX: Grabbing the correct unique ID for this specific field
    const password = document.getElementById('authPassword').value;

    if (!email || !password) return alert("Please enter email and password.");

    try {
        const userCredential = await firebase.auth().signInWithEmailAndPassword(email, password);
        const user = userCredential.user;
        console.log("Logged in as:", user.email);
        // A shop that is not approved, or is suspended, gets the status screen instead
        if (await checkShopAccess(user)) enterAsOwner();
    } catch (error) {
        alert("Login Failed: " + error.message);
    }
}

// Emails a link to choose a new password. The message is the same whether or not the email
// has an account, so nobody can use this box to find out which emails are customers.
async function forgotPassword() {
  let email = document.getElementById('loginEmail').value.trim();
  if (!email) {
    email = (prompt("Enter the shop's email address. We'll send it a link to choose a new password:") || "").trim();
    if (!email) return;
    document.getElementById('loginEmail').value = email;
  }
  if (!navigator.onLine) return alert("Resetting a password needs an internet connection. Connect and try again.");

  const btn = document.getElementById('forgotPasswordBtn');
  btn.disabled = true;
  try {
    await firebase.auth().sendPasswordResetEmail(email);
    alert(`If ${email} has a Steady Core POS account, a link to choose a new password is on its way.\n\nCheck the inbox and the spam folder. The link works for 1 hour.`);
  } catch (e) {
    if (e.code === 'auth/invalid-email') alert("That doesn't look like an email address. Check it and try again.");
    else if (e.code === 'auth/user-not-found') alert(`If ${email} has a Steady Core POS account, a link to choose a new password is on its way.\n\nCheck the inbox and the spam folder. The link works for 1 hour.`);
    else if (e.code === 'auth/too-many-requests') alert("Too many reset requests. Wait a few minutes and try again.");
    else alert("Could not send the reset link: " + e.message);
  } finally {
    btn.disabled = false;
  }
}

// ==========================================
// WHATSAPP REPORTS ASSISTANT (Admin Settings → WhatsApp)
// ==========================================
// The owner creates a 6-digit code here and sends it from their phone to the assistant number.
// The assistant (netlify/functions/whatsapp.mjs) then links that phone to this shop.
let stopWaLinkListener = null;
let waLinkCount = 0;

function loadWhatsAppPanel() {
  const on = !!STEADY_ASSISTANT_WHATSAPP;
  document.getElementById('waOff').style.display = on ? 'none' : '';
  document.getElementById('waOn').style.display = on ? '' : 'none';
  if (!on || !currentTenantId() || stopWaLinkListener) return;

  const list = document.getElementById('waLinkList');
  // Live, so a phone shows up here the moment it sends its code
  stopWaLinkListener = db.collection('waLinks').where('tenantId', '==', currentTenantId()).onSnapshot(snap => {
    if (snap.size > waLinkCount && document.getElementById('waCodeBox').style.display !== 'none') {
      document.getElementById('waCodeBox').style.display = 'none';
    }
    waLinkCount = snap.size;
    if (snap.empty) {
      list.innerHTML = '<li style="color: gray;">No phones connected yet.</li>';
      return;
    }
    list.innerHTML = snap.docs.map(doc => {
      const d = doc.data({ serverTimestamps: 'estimate' });
      const when = d.linkedAt && d.linkedAt.toDate ? d.linkedAt.toDate().toLocaleString() : '';
      const phone = doc.id.replace(/\D/g, '');
      return `<li style="padding: 10px; border-bottom: 1px solid #eee; display: flex; justify-content: space-between; align-items: center; gap: 10px;">
          <span><strong>+${phone}</strong><br><small style="color: gray;">Connected ${escapeHtml(when)}${d.linkedBy ? ' · code made by ' + escapeHtml(d.linkedBy) : ''}</small></span>
          <button onclick="removeWhatsAppLink('${phone}')" style="background: none; border: 1px solid #ef4444; color: #ef4444; border-radius: 6px; padding: 6px 10px; cursor: pointer;">Remove</button>
        </li>`;
    }).join('');
  }, error => {
    list.innerHTML = `<li style="color: #ef4444;">Could not load the connected phones: ${escapeHtml(error.message)}</li>`;
    stopWaLinkListener = null;
  });
}

async function createWhatsAppCode() {
  // A connected phone gets the shop's figures and can change stock: only the owner connects one
  if (isTillDevice()) return alert("Phones can only be connected from the shop owner's device, signed in with the shop email, not from a till.");
  if (currentUserRole !== "Admin") return alert("Only an Admin can connect phones to the shop's reports.");
  if (!currentTenantId()) return alert("You must be signed in with the shop email, not just a PIN.");
  if (!navigator.onLine) return alert("Connecting a phone needs an internet connection.");

  const btn = document.getElementById('waConnectBtn');
  btn.disabled = true;
  btn.textContent = 'Creating a code...';
  try {
    let code = null;
    // A code another shop happens to be using is refused by the database: pick another
    for (let tries = 0; tries < 3 && !code; tries++) {
      const candidate = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
      try {
        await db.collection('waLinkCodes').doc(candidate).set({
          tenantId: currentTenantId(),
          expiresAt: firebase.firestore.Timestamp.fromMillis(Date.now() + 15 * 60000),
          createdAt: firebase.firestore.FieldValue.serverTimestamp(),
          createdBy: loggedInUser
        });
        code = candidate;
      } catch (e) {
        if (e.code !== 'permission-denied') throw e;
      }
    }
    if (!code) throw new Error("Check that this device's date and time are correct, then try again.");

    document.getElementById('waCode').textContent = code.slice(0, 3) + ' ' + code.slice(3);
    document.getElementById('waNumber').textContent = '+' + STEADY_ASSISTANT_WHATSAPP;
    document.getElementById('waSendLink').href = `https://wa.me/${STEADY_ASSISTANT_WHATSAPP}?text=${encodeURIComponent('LINK ' + code)}`;
    document.getElementById('waCodeBox').style.display = '';
  } catch (e) {
    alert("Could not create a code: " + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '📱 Connect a phone';
  }
}

async function removeWhatsAppLink(phone) {
  if (currentUserRole !== "Admin") return alert("Only an Admin can remove connected phones.");
  if (!confirm(`Stop sending this shop's reports to +${phone}?`)) return;
  try {
    await db.collection('waLinks').doc(phone).delete();
  } catch (e) {
    alert("Could not remove the phone: " + e.message);
  }
}

// ==========================================
// TILLS & DEVICES (Admin Settings → Tills & Devices)
// ==========================================
// The owner, signed in with the shop email, creates a one-time code for a new device. On that device
// someone chooses "Link this device" on the login screen and types the code; the device-link function
// (netlify/functions/device-link.mjs) signs it in to the shop as a till. A till always opens on the staff
// PIN screen, so several people can share it, each with their own PIN. Removing a till here cuts it off
// at once: the Firestore rules only let a till in while its record in `devices` exists.

const TILL_CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // same as device-link.mjs
let stopTillListener = null;
let stopThisTillWatch = null;
let tillCount = 0;

// This device signed in as a till (not with the shop email)
function isTillDevice() {
  return !!currentDeviceId;
}

// Called on every sign-in: notes whether this is a till, and if so keeps it on the PIN screen
async function noteTillSession(user) {
  let claims = null;
  try { claims = (await user.getIdTokenResult()).claims; } catch (e) { console.warn('Could not read the sign-in:', e.message); }
  // Offline with an expired sign-in the claims can't be read: a till stays a till until they can
  if (!claims) {
    currentDeviceId = localStorage.getItem('scDeviceId') || null;
    if (currentDeviceId) {
      localStorage.setItem('posPinLocked', 'yes');
      window.addEventListener('online', () => noteTillSession(user), { once: true });
    }
    return;
  }
  currentDeviceId = claims.deviceId || null;
  if (!currentDeviceId) { localStorage.removeItem('scDeviceId'); return; }
  localStorage.setItem('scDeviceId', currentDeviceId);
  localStorage.setItem('posPinLocked', 'yes');
  watchThisTill();
}

// If the owner removes this till, sign it out straight away
function watchThisTill() {
  if (stopThisTillWatch || !currentDeviceId) return;
  const ref = db.collection('devices').doc(currentDeviceId);
  let noted = false;
  stopThisTillWatch = ref.onSnapshot(doc => {
    if (doc.metadata.fromCache) return; // only trust the server's answer
    if (!doc.exists) {
      alert("This device has been removed from the shop's tills, so it has been signed out.\n\nTo use it again, ask the shop owner for a new link code.");
      signOutShopAccount(true);
      return;
    }
    if (!noted && navigator.onLine) {
      noted = true;
      ref.update({ lastSeenAt: firebase.firestore.FieldValue.serverTimestamp() }).catch(() => {});
    }
  }, err => console.warn('Could not check this till:', err.message));
}

// ---------- On the new device: the login screen ----------
async function linkThisDevice() {
  const input = document.getElementById('linkCodeInput');
  const code = input.value.toUpperCase().replace(/[\s-]+/g, '');
  if (code.length !== 8) return alert("Type the 8-character code from the shop owner's screen.");
  if (!navigator.onLine) return alert("Linking a device needs an internet connection. Connect and try again.");

  const btn = document.getElementById('linkCodeBtn');
  btn.disabled = true;
  btn.textContent = 'Linking…';
  try {
    const res = await fetch('/api/device-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    });
    let data = {};
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) throw new Error(data.error || `The server answered ${res.status}. Try again in a minute.`);

    // A till always starts on the PIN screen
    localStorage.setItem('posPinLocked', 'yes');
    localStorage.setItem('scDeviceId', data.deviceId);
    input.value = '';
    await firebase.auth().signInWithCustomToken(data.token);
    alert(`✅ This device is now "${data.deviceName}"${data.shopName ? ' for ' + data.shopName : ''}.\n\nStaff can now choose their name and enter their PIN.`);
  } catch (e) {
    alert("Could not link this device: " + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Link this device';
  }
}

// ---------- On the owner's device: Admin Settings → Tills & Devices ----------
function loadTillsPanel() {
  const owner = !isTillDevice();
  document.getElementById('tillOwnerOnly').style.display = owner ? '' : 'none';
  document.getElementById('tillOnTill').style.display = owner ? 'none' : '';
  if (!currentTenantId() || stopTillListener) return;

  const list = document.getElementById('tillList');
  // Live, so a device shows up here the moment it is linked
  stopTillListener = db.collection('devices').where('tenantId', '==', currentTenantId()).onSnapshot(snap => {
    if (snap.size > tillCount && document.getElementById('tillCodeBox').style.display !== 'none') {
      document.getElementById('tillCodeBox').style.display = 'none';
    }
    tillCount = snap.size;
    if (snap.empty) {
      list.innerHTML = '<li style="color: gray;">No tills linked yet.</li>';
      return;
    }
    const devices = snap.docs.map(doc => Object.assign({ id: doc.id }, doc.data({ serverTimestamps: 'estimate' })))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    list.innerHTML = devices.map(d => {
      const linked = d.linkedAt && d.linkedAt.toDate ? d.linkedAt.toDate().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
      const thisOne = d.id === currentDeviceId ? ' <b style="color: var(--sc-cyan);">(this device)</b>' : '';
      return `<li style="padding: 10px; border-bottom: 1px solid #eee; display: flex; justify-content: space-between; align-items: center; gap: 10px;">
          <span><strong>🖥️ ${escapeHtml(d.name || 'Till')}</strong>${thisOne}<br><small style="color: gray;">Linked ${escapeHtml(linked)}${d.linkedBy ? ' by ' + escapeHtml(d.linkedBy) : ''} · last used ${escapeHtml(saFmtAgo(d.lastSeenAt).toLowerCase())}</small></span>
          ${owner ? `<button onclick="removeTill('${escapeHtml(d.id)}')" style="background: none; border: 1px solid #ef4444; color: #ef4444; border-radius: 6px; padding: 6px 10px; cursor: pointer;">Remove</button>` : ''}
        </li>`;
    }).join('');
  }, error => {
    list.innerHTML = `<li style="color: #ef4444;">Could not load the tills: ${escapeHtml(error.message)}</li>`;
    stopTillListener = null;
  });
}

async function createTillCode() {
  if (isTillDevice()) return alert("Only the shop owner, signed in with the shop email, can link new devices.");
  if (currentUserRole !== "Admin") return alert("Only an Admin can link devices to the shop.");
  if (!currentTenantId()) return alert("You must be signed in with the shop email.");
  if (!navigator.onLine) return alert("Linking a device needs an internet connection.");
  const name = document.getElementById('tillNameInput').value.trim();
  if (!name) return alert('Give the device a name, e.g. "Till 1" or "Mbare counter".');

  const btn = document.getElementById('tillCodeBtn');
  btn.disabled = true;
  btn.textContent = 'Creating a code...';
  try {
    let code = null;
    for (let tries = 0; tries < 3 && !code; tries++) {
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      const candidate = Array.from(bytes, b => TILL_CODE_LETTERS[b % TILL_CODE_LETTERS.length]).join('');
      try {
        await db.collection('deviceLinkCodes').doc(candidate).set({
          tenantId: currentTenantId(),
          name: name.slice(0, 40),
          expiresAt: firebase.firestore.Timestamp.fromMillis(Date.now() + 15 * 60000),
          createdAt: firebase.firestore.FieldValue.serverTimestamp(),
          createdBy: loggedInUser
        });
        code = candidate;
      } catch (e) {
        if (e.code !== 'permission-denied') throw e;
      }
    }
    if (!code) throw new Error("Check that this device's date and time are correct, then try again.");

    document.getElementById('tillCode').textContent = code.slice(0, 4) + '-' + code.slice(4);
    document.getElementById('tillCodeName').textContent = name;
    document.getElementById('tillCodeBox').style.display = '';
    document.getElementById('tillNameInput').value = '';
  } catch (e) {
    alert("Could not create a code: " + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '🔗 Create link code';
  }
}

async function removeTill(id) {
  if (isTillDevice()) return alert("Only the shop owner, signed in with the shop email, can remove tills.");
  if (!confirm("Remove this till?\n\nIt is signed out straight away and can't open the shop again until it is linked with a new code. Sales it made offline and hasn't uploaded yet will not upload.")) return;
  try {
    await db.collection('devices').doc(id).delete();
  } catch (e) {
    alert("Could not remove the till: " + e.message);
  }
}

function applyUserRoles(user) {
  const branchSelect = document.getElementById('activeBranch');
  // A cashier sells, takes layby and credit payments, and opens and closes their shift. Stock,
  // sales history, the cash the till should hold and the shop's totals are for managers and admins.
  const cashier = user.role === "Cashier";
  if (cashier || bulkEditor !== loggedInUser) clearBulkEdit();
  if (cashier) {
    branchSelect.innerHTML = `<option value="${escapeHtml(user.branch)}">${escapeHtml(user.branch)}</option>`;
    branchSelect.disabled = true;
  } else {
    updateBranchDropdowns();
    branchSelect.disabled = false;
    branchSelect.value = startingBranch(user.branch);
  }
  ['dashboard', 'inventory', 'history', 'insights', 'finance', 'shifts', 'reports', 'hr', 'transfers', 'creditors', 'settings'].forEach(view => {
    document.getElementById('nav-' + view).style.display = cashier ? 'none' : 'block';
  });
  ['pos', 'quotes', 'invoices', 'laybys', 'debtors'].forEach(view => { document.getElementById('nav-' + view).style.display = 'block'; });
  if (user.role !== "Admin") document.getElementById('nav-settings').style.display = 'none';
  ['laybyTotals', 'creditTotals'].forEach(id => { document.getElementById(id).style.display = cashier ? 'none' : ''; });
  document.getElementById('posShiftReportsBtn').style.display = cashier ? 'none' : '';
  shiftStatus = null; // whose shift is open is checked again for this person
  if (cashier) stopWatchingShiftReports(); else watchShiftReports(); // closed-shift alerts are for managers
  setTimeout(flushShiftNotify, 3000); // shift reports this device couldn't send to WhatsApp yet
  applyPlanToUI(); // and hide what the shop's plan doesn't include
  branchChanged(); 
}

function checkMasterView() {
  const activeBranch = document.getElementById('activeBranch');
  if(!activeBranch) return;

  const posCheckoutBtn = document.getElementById('checkoutBtn');
  const posSearchInput = document.getElementById('posSearchInput');

  if(activeBranch.value === "HQ") {
    if(posCheckoutBtn) { posCheckoutBtn.disabled = true; posCheckoutBtn.innerText = "Choose a shop to sell"; posCheckoutBtn.style.background = "gray"; }
    if(posSearchInput) { posSearchInput.disabled = true; posSearchInput.placeholder = "Select a branch to use POS"; }
  } else {
    if(posCheckoutBtn) { posCheckoutBtn.disabled = false; posCheckoutBtn.innerText = "Complete Sale"; posCheckoutBtn.style.background = "#0088ff"; }
    if(posSearchInput) { posSearchInput.disabled = false; posSearchInput.placeholder = "Scan barcode or search by name/SKU..."; }
  }
}

// Runs when someone picks a branch from the dropdown
function onBranchSelected() {
  const select = document.getElementById('activeBranch');
  if (currentCart.length > 0 && select.value !== cartBranch &&
      !confirm(`The cart has items from ${cartBranch}. Switching to ${select.value} will empty it. Continue?`)) {
    select.value = cartBranch;
    return;
  }
  if (bulkDrafts.size) {
    if (bulkSaving || !confirm(`The changes to ${bulkCount()} have not been saved. Switching branch will discard them. Continue?`)) {
      select.value = inventoryBranch;
      return;
    }
    clearBulkEdit();
  }
  branchChanged();
}

function branchChanged() {
  // A cart can't move between branches: each branch has its own stock
  if (currentCart.length > 0 && document.getElementById('activeBranch').value !== cartBranch) finishCheckoutUI();

  checkMasterView();
  showShiftStatus(); // each branch has its own till and shift
  if (document.getElementById('view-pos').style.display === 'block') refreshShiftStatus(false);
  else if (document.getElementById('view-shifts').style.display === 'block') loadShiftReports();

  if (document.getElementById('view-dashboard') && document.getElementById('view-dashboard').style.display === 'block') loadDashboardUI(); 
  else if (document.getElementById('view-pos') && document.getElementById('view-pos').style.display === 'block') loadProducts(); 
  else if (document.getElementById('view-history') && document.getElementById('view-history').style.display === 'block') fetchHistory(); 
  else if (document.getElementById('view-inventory') && document.getElementById('view-inventory').style.display === 'block') fetchInventory(); 
  else if (document.getElementById('view-finance') && document.getElementById('view-finance').style.display === 'block') loadFinancialData(); 
  else if (document.getElementById('view-transfers') && document.getElementById('view-transfers').style.display === 'block') loadTransferLogs(); 
  else if (document.getElementById('view-debtors') && document.getElementById('view-debtors').style.display === 'block') loadAccounts('credit');
  else if (document.getElementById('view-laybys').style.display === 'block') loadAccounts('layby');
  else if (document.getElementById('view-creditors').style.display === 'block') loadCreditors();
  else if (document.getElementById('view-pnl') && document.getElementById('view-pnl').style.display === 'block') loadPnLData();
  else if (document.getElementById('view-quotes').style.display === 'block') loadQuotes();
  else if (document.getElementById('view-invoices').style.display === 'block') loadInvoices();
  else if (document.getElementById('view-reports').style.display === 'block' && currentReport !== 'branches') loadReport();
  else if (document.getElementById('view-hr').style.display === 'block') loadHR();
  else if (document.getElementById('view-production').style.display === 'block') loadProduction();
}

// ==========================================
// ADMIN SETTINGS LOGIC
// ==========================================
function loadSettingsUI() {
  fillCurrencyForm();
  fillShopDetailsForm();
  showCashierCreditLimit();
  const bList = document.getElementById('settingsBranchList');
  if (bList) {
      bList.innerHTML = '';
      allBranches.forEach(b => {
        let deleteBtn = (b !== "HQ") ? `<button data-name="${escapeHtml(b)}" aria-label="Delete ${escapeHtml(b)}" onclick="uiDeleteBranch(this.dataset.name)" style="background:none; border:none; cursor:pointer; float:right;">❌</button>` : `<span style="float:right; color:gray; font-size:0.8rem;">All shops together</span>`;
        bList.innerHTML += `<li style="padding: 10px; border-bottom: 1px solid #eee; font-weight: bold;">${escapeHtml(branchLabel(b))} ${deleteBtn}</li>`;
      });
  }

  const uList = document.getElementById('settingsUserList');
  if (uList) {
      uList.innerHTML = '';
      systemUsers.forEach(u => {
        let deleteBtn = (u.role !== "Admin") ? `<button onclick="uiDeleteUser('${u.id}')" style="background:none; border:none; cursor:pointer; float:right;">❌</button>` : ``;
        uList.innerHTML += `
          <li style="padding: 10px; border-bottom: 1px solid #eee;">
            <strong>${escapeHtml(u.name)}</strong> <span style="color:var(--primary-color); font-size:0.85rem;">[${escapeHtml(u.role)}]</span>
            <span style="color:gray; font-size:0.85rem; margin-left: 10px;">Branch: ${escapeHtml(branchLabel(u.branch))}</span>
            ${deleteBtn}
          </li>`;
      });
  }
  
  const rList = document.getElementById('settingsCreditRulesList');
  if (rList) {
      rList.innerHTML = '';
      if (globalCreditRules.length === 0) {
          rList.innerHTML = '<tr><td colspan="7" style="color: gray; text-align: center; padding: 15px;">No product rules created yet.</td></tr>';
      } else {
          globalCreditRules.forEach((rule, index) => {
              rList.innerHTML += `
              <tr style="border-bottom: 1px solid #eee; background: white;">
                <td style="padding: 12px; font-weight: bold; color: var(--text-main);">${rule.name}</td>
                <td style="padding: 12px; text-align: center; font-weight: 500;">${rule.interestRate}%</td>
                <td style="padding: 12px; text-align: center; color: gray;">${rule.term} Days</td>
                <td style="padding: 12px; text-align: center;">${rule.fee || 0}%</td>
                <td style="padding: 12px; text-align: center;">${rule.graceDays}</td>
                <td style="padding: 12px; text-align: center; font-weight: 600; color: var(--primary-color);">${rule.frequency}</td>
                <td style="padding: 12px; text-align: center;">
                  <button onclick="uiDeleteCreditRule(${index})" style="background:none; border:none; cursor:pointer; color: #ef4444; font-weight: bold;">Del</button>
                </td>
              </tr>`;
          });
      }
  }
}

async function uiAddBranch() {
  const bName = document.getElementById('newBranchName').value.trim();
  if(!bName) return alert("Enter a branch name");
  if(allBranches.includes(bName)) return alert("Branch already exists!");
  const nameProblem = branchNameProblem(bName);
  if (nameProblem) return alert(nameProblem);

  // A paid plan covers a number of branches; the trial has no limit
  const plan = activePlanId();
  const covered = Math.max(1, Number(currentTenant && currentTenant.branchesPaid) || 1);
  if (plan && allBranches.filter(b => b !== 'HQ').length >= covered) {
    if (confirm(`Your ${STEADY_PLANS[plan].name} plan covers ${covered} branch${covered > 1 ? 'es' : ''}. Each extra branch is $${STEADY_PLANS[plan].price} for 30 days.\n\nOpen Plan & Billing to add a branch?`)) {
      openBilling({ plan, branches: covered + 1 });
    }
    return;
  }

  const currentUser = firebase.auth().currentUser;
  
  if (!currentUser) {
    return alert("System Error: You must be signed in to create a branch, not just a PIN.");
  }

  try {
    await db.collection('branches').add({ 
        name: bName, 
        tenantId: currentUser.uid, 
        addedAt: firebase.firestore.FieldValue.serverTimestamp() 
    });
    
    if(document.getElementById('newBranchName')) document.getElementById('newBranchName').value = "";
    
    await initializeSystemData(currentUser.uid); 
    alert("Branch added successfully!");
  } catch(e) { 
    alert("Permission Denied: " + e.message); 
  }
}

async function uiDeleteBranch(bName) {
  if(!confirm(`Are you sure you want to delete ${bName}?`)) return;
  const currentUser = firebase.auth().currentUser;
  if (!currentUser) return;
  
  try {
    const snap = await db.collection('branches')
      .where('tenantId', '==', currentUser.uid)
      .where('name', '==', bName).get();
      
    const batch = db.batch();
    snap.forEach(doc => batch.delete(doc.ref));
    await batch.commit();
    
    await initializeSystemData(currentUser.uid);
  } catch(e) { alert(e.message); }
}

async function uiAddUser() {
  const name = document.getElementById('newUserName').value.trim();
  const pin = document.getElementById('newUserPassword').value.trim();
  const role = document.getElementById('newUserRole').value;
  const branch = document.getElementById('newUserBranch').value;

  if(!name || !pin) return alert("Name and Password/PIN are required.");
  const weak = pinProblem(pin);
  if (weak) return alert(weak);

  const currentUser = firebase.auth().currentUser;
  if (!currentUser) {
    return alert("System Error: You must be signed in to add staff, not just a PIN.");
  }

  try {
    // ⚡ tenantId ties the staff member to this shop, so the login list (filtered by tenantId) can find them
    await db.collection('users').add({ name: name, role: role, branch: branch, tenantId: currentUser.uid, addedAt: firebase.firestore.FieldValue.serverTimestamp(), ...(await pinRecord(pin)) });
    if(document.getElementById('newUserName')) document.getElementById('newUserName').value = "";
    if(document.getElementById('newUserPassword')) document.getElementById('newUserPassword').value = "";
    await initializeSystemData(currentUser.uid);
    alert("Staff member added successfully!");
  } catch(e) { alert(e.message); }
}

async function uiDeleteUser(docId) {
  if(!confirm("Revoke access for this user?")) return;
  try {
    await db.collection('users').doc(docId).delete();
    const currentUser = firebase.auth().currentUser;
    if(currentUser) await initializeSystemData(currentUser.uid);
  } catch(e) { alert(e.message); }
}

async function uiAddCreditRule() {
    const name = document.getElementById('newRuleName').value.trim();
    const interest = parseFloat(document.getElementById('newRuleInterest').value) || 0;
    const term = parseInt(document.getElementById('newRuleTerm').value) || 0;
    const fee = parseFloat(document.getElementById('newRuleFee').value) || 0;
    const grace = parseInt(document.getElementById('newRuleGrace').value) || 0;
    const freq = document.getElementById('newRuleFreq').value;
    const days = document.getElementById('newRuleDays').value;

    if (!name) return alert("Please enter a Product Name.");
    if (term <= 0) return alert("Term (Days) must be greater than 0.");

    const newRule = {
        name: name,
        interestRate: interest,
        term: term,
        fee: fee,
        graceDays: grace,
        frequency: freq,
        workingDays: days
    };

    globalCreditRules.push(newRule);

    try {
        await db.collection('settings').doc('creditRules_' + currentTenantId()).set({ packages: globalCreditRules, tenantId: currentTenantId() }, { merge: true });
        if(document.getElementById('newRuleName')) document.getElementById('newRuleName').value = "";
        if(document.getElementById('newRuleInterest')) document.getElementById('newRuleInterest').value = "";
        if(document.getElementById('newRuleTerm')) document.getElementById('newRuleTerm').value = "";
        if(document.getElementById('newRuleFee')) document.getElementById('newRuleFee').value = "";
        if(document.getElementById('newRuleGrace')) document.getElementById('newRuleGrace').value = "";
        loadSettingsUI();
        updateCreditDropdown();
        alert("Product Rule saved successfully!");
    } catch (e) {
        alert("Error saving rule: " + e.message);
    }
}

async function uiDeleteCreditRule(index) {
    if (!confirm("Delete this product rule? Tellers will no longer be able to select it.")) return;
    
    globalCreditRules.splice(index, 1);
    try {
        await db.collection('settings').doc('creditRules_' + currentTenantId()).set({ packages: globalCreditRules, tenantId: currentTenantId() }, { merge: true });
        loadSettingsUI();
        updateCreditDropdown();
    } catch (e) {
        alert("Error deleting rule: " + e.message);
    }
}

// ==========================================
// ADD PRODUCT & EDIT ENGINE
// ==========================================
// Shared limit for the red stock badge, the Low Stock filter and the Insights warnings
const LOW_STOCK_LEVEL = 10;

function escapeHtml(text) {
  return String(text == null ? '' : text).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
}

// Reads a number box. Returns null if it is blank, negative, or (for stock) not a whole number.
function readAmount(inputId, wholeNumber) {
  const text = document.getElementById(inputId).value.trim();
  const value = Number(text);
  if (text === '' || !isFinite(value) || value < 0) return null;
  if (wholeNumber && !Number.isInteger(value)) return null;
  return value;
}

// Products in these units can be bought and sold in parts, e.g. 1.25 Kg. The others are whole numbers.
const MEASURED_UNITS = ['Kg', 'Litre', 'Metre'];
const UNITS = ['Pcs', 'Box', 'Pack', 'Bottle', 'Dozen', ...MEASURED_UNITS];

function isMeasured(unit) {
  return MEASURED_UNITS.includes(unit);
}

// Adding and subtracting parts leaves stray decimals (4.6499999), so keep 3
function cleanQty(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}

function qtyText(quantity, unit) {
  return isMeasured(unit) ? `${cleanQty(quantity)} ${unit}` : String(cleanQty(quantity));
}

function lineTotal(item) {
  return Math.round(item.price * item.quantity * 100) / 100;
}

function canManageStock() {
  return currentUserRole !== "Cashier";
}

// The only screens a cashier can open; switchView sends them to the till from anywhere else
const CASHIER_VIEWS = ['pos', 'quotes', 'invoices', 'laybys', 'debtors'];
function cashierMayOpen(view) {
  return currentUserRole !== "Cashier" || CASHIER_VIEWS.includes(view);
}

// ---------- Cashier credit limit (Admin Settings → Credit Packages) ----------
// The most a cashier may let one customer owe on a single credit sale. null = no limit.
let cashierCreditLimit = null;

function showCashierCreditLimit() {
  const input = document.getElementById('cashierCreditLimit');
  const note = document.getElementById('cashierCreditLimitNow');
  if (!input || !note) return;
  input.value = cashierCreditLimit === null ? '' : cashierCreditLimit;
  note.textContent = cashierCreditLimit === null ? 'Now: no limit.'
    : cashierCreditLimit === 0 ? 'Now: cashiers cannot make credit sales.'
    : `Now: cashiers can give up to ${moneyText(cashierCreditLimit)} on credit per sale.`;
}

async function saveCashierCreditLimit() {
  if (currentUserRole !== "Admin") return alert("Only an Admin can change the cashier credit limit.");
  const text = document.getElementById('cashierCreditLimit').value.trim();
  const limit = text === '' ? null : Number(text);
  if (limit !== null && !(limit >= 0)) return alert("Enter an amount of 0 or more, or leave it blank for no limit.");
  try {
    await db.collection('settings').doc('creditRules_' + currentTenantId())
      .set({ cashierCreditLimit: limit === null ? null : roundMoney(limit), tenantId: currentTenantId() }, { merge: true });
    cashierCreditLimit = limit === null ? null : roundMoney(limit);
    showCashierCreditLimit();
  } catch (e) {
    alert("Could not save the limit: " + e.message);
  }
}

// Adds a line to the product's stock history, as part of the same save
function logStockChange(batch, type, sku, itemName, branch, change) {
  batch.set(db.collection('stockLog').doc(), {
    date: firebase.firestore.Timestamp.now(),
    type: type,
    sku: sku,
    itemName: itemName,
    change: change,
    branch: branch,
    tenantId: currentTenantId(),
    user: loggedInUser || "Admin"
  });
}

// Records money spent on stock in Finance
function logStockPurchase(batch, qty, unitCost, itemName, branch, paidFrom) {
  const total = Math.round(qty * unitCost * 100) / 100;
  if (total <= 0) return;
  batch.set(db.collection('finance').doc(), {
    date: timeNow(),
    type: "Inventory Purchase",
    amount: total,
    paidFrom: paidFrom, // "Till" or "Bank"; only "Till" comes out of the cash drawer
    description: `Stock Purchase: ${qty}x ${itemName}`,
    branch: branch,
    tenantId: currentTenantId(),
    user: loggedInUser || "Admin"
  });
}

// Saves a new product together with its stock history and its cost in Finance
async function createProduct(details, stock, branch, paidFrom) {
  const batch = db.batch();
  const sku = "SKU-" + Math.random().toString(36).substr(2, 9).toUpperCase();
  batch.set(db.collection('products').doc(sku), {
    ...details,
    stock: stock,
    branch: branch,
    tenantId: currentTenantId(),
    addedBy: loggedInUser || "Admin",
    dateAdded: firebase.firestore.FieldValue.serverTimestamp()
  });
  logStockChange(batch, "New product", sku, details.name, branch, stock);
  logStockPurchase(batch, stock, details.costPrice, details.name, branch, paidFrom);
  return commitOrQueue(batch, `"${details.name}"`);
}

function refreshProductLists() {
  fetchInventory();
  loadProducts();
}

// --- Add / edit product ---
let editingItem = null; // the inventory item being edited, or null when adding

function openProductModal(sku) {
  if (!canManageStock()) return;
  editingItem = sku ? globalInventoryData.find(i => i.sku === sku) : null;
  if (sku && !editingItem) return;
  // In the HQ view a new product needs a branch choosing, because each product belongs to one branch
  const branches = allBranches.filter(b => b !== "HQ");
  const chooseBranch = !editingItem && document.getElementById('activeBranch').value === "HQ";
  if (chooseBranch && branches.length === 0) return alert("Add a branch in Admin Settings first. Each product belongs to a branch.");
  document.getElementById('prodBranchGroup').style.display = chooseBranch ? '' : 'none';
  document.getElementById('prodBranch').innerHTML = (branches.length > 1 ? '<option value="">Choose a branch...</option>' : '') +
    branches.map(b => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join('');
  document.getElementById('saveAnotherBtn').style.display = editingItem ? 'none' : '';
  document.getElementById('productSavedNote').textContent = '';

  document.getElementById('prodPaidGroup').style.display = editingItem ? 'none' : '';
  document.getElementById('prodPaidFrom').value = 'Bank';

  const item = editingItem || { name: '', barcode: '', category: '', unit: 'Pcs', cost: '', price: '', stock: '', photo: '' };
  document.getElementById('prodUnit').value = item.unit;
  setPhoto('prod', item.photo);
  document.getElementById('productModalTitle').textContent = editingItem ? 'Edit product' : 'Add product';
  document.getElementById('prodName').value = item.name;
  document.getElementById('prodBarcode').value = item.barcode;
  document.getElementById('prodCategory').value = item.category;
  document.getElementById('prodCost').value = item.cost;
  document.getElementById('prodPrice').value = item.price;
  document.getElementById('prodStock').value = item.stock;
  document.getElementById('prodStockHint').textContent = editingItem
    ? 'Only change this to correct a wrong count. For a delivery, use Restock.'
    : 'Cost × stock is recorded in Finance as a stock purchase.';

  fillCategoryList();
  document.getElementById('productModal').style.display = 'flex';
  document.getElementById('prodName').focus();
}

function fillCategoryList() {
  const categories = [...new Set(globalInventoryData.map(i => i.category))].sort();
  document.getElementById('categoryList').innerHTML = categories.map(c => `<option value="${escapeHtml(c)}"></option>`).join('');
}

function closeProductModal() {
  document.getElementById('productModal').style.display = 'none';
}

async function saveProduct(addAnother) {
  if (!currentTenantId()) return alert("You must be signed in to save products, not just a PIN.");
  const name = document.getElementById('prodName').value.trim();
  const barcode = document.getElementById('prodBarcode').value.trim();
  const category = document.getElementById('prodCategory').value.trim() || "General";
  const cost = readAmount('prodCost');
  const price = readAmount('prodPrice');
  const unit = document.getElementById('prodUnit').value;
  const stock = readAmount('prodStock', !isMeasured(unit));

  if (!name) return alert("Enter the product name.");
  if (cost === null) return alert("Enter the cost price. It can't be blank or negative.");
  if (price === null) return alert("Enter the selling price. It can't be blank or negative.");
  // Stock can already be below zero after offline sales, so only check it if it was changed
  const stockUnchanged = editingItem && document.getElementById('prodStock').value.trim() === String(editingItem.stock);
  if (stock === null && !stockUnchanged) return alert(isMeasured(unit) ? `Enter the stock in ${unit}, 0 or more.` : "Enter the stock as a whole number, 0 or more.");

  const activeBranch = document.getElementById('activeBranch').value;
  const branch = editingItem ? editingItem.branch : (activeBranch === "HQ" ? document.getElementById('prodBranch').value : activeBranch);
  if (!branch) return alert("Choose which branch this product is for.");
  const sameBarcode = barcode && globalInventoryData.find(i => i.barcode === barcode && i.branch === branch && i !== editingItem);
  if (sameBarcode) return alert(`That barcode is already used by "${sameBarcode.name}".`);

  const btn = document.getElementById('saveProductBtn');
  const anotherBtn = document.getElementById('saveAnotherBtn');
  btn.disabled = anotherBtn.disabled = true;
  btn.textContent = "Saving...";
  try {
    const details = { name: name, barcode: barcode, category: category, unit: unit, costPrice: cost, price: price, photo: productPhotos.prod };

    if (editingItem) {
      const batch = db.batch();
      // Apply the difference, not the new total, so sales made while this box was open still count
      const change = stockUnchanged ? 0 : cleanQty(stock - editingItem.stock);
      if (change !== 0) {
        details.stock = firebase.firestore.FieldValue.increment(change);
        logStockChange(batch, "Correction", editingItem.sku, name, branch, change);
      }
      batch.update(db.collection('products').doc(editingItem.sku), details);
      await commitOrQueue(batch, `"${name}"`);
    } else {
      await createProduct(details, stock, branch, document.getElementById('prodPaidFrom').value);
    }
    refreshProductLists();
    if (addAnother) {
      // Keep the branch and category, which are often the same for the next product
      ['prodName', 'prodBarcode', 'prodCost', 'prodPrice', 'prodStock'].forEach(id => { document.getElementById(id).value = ''; });
      setPhoto('prod', '');
      document.getElementById('productSavedNote').textContent = `${name} was added to ${branch}.`;
      document.getElementById('prodName').focus();
    } else {
      closeProductModal();
    }
  } catch (error) {
    alert("Could not save the product: " + error.message);
  } finally {
    btn.disabled = anotherBtn.disabled = false;
    btn.textContent = "Save";
  }
}

async function deleteProduct(sku) {
  if (!canManageStock()) return;
  const item = globalInventoryData.find(i => i.sku === sku);
  if (!item || !confirm(`Delete "${item.name}"? This cannot be undone.`)) return;
  try {
    const batch = db.batch();
    batch.delete(db.collection('products').doc(sku));
    logStockChange(batch, "Deleted", sku, item.name, item.branch, -item.stock);
    await commitOrQueue(batch, `Deleting "${item.name}"`);
    refreshProductLists();
  } catch (error) {
    alert("Could not delete the product: " + error.message);
  }
}

// --- Product photos (a small picture kept with the product) ---
const productPhotos = { qa: '', prod: '' }; // the picture chosen in Quick Add (qa) and in the product form (prod)

function setPhoto(prefix, dataUrl) {
  productPhotos[prefix] = isPhoto(dataUrl) ? dataUrl : '';
  document.getElementById(prefix + 'PhotoBox').style.display = productPhotos[prefix] ? '' : 'none';
  if (productPhotos[prefix]) document.getElementById(prefix + 'PhotoImg').src = productPhotos[prefix];
}

function isPhoto(dataUrl) {
  return String(dataUrl || '').startsWith('data:image/');
}

// Shrinks the picture to a thumbnail: it is downloaded with the product list, so it has to stay small
async function shrinkPhoto(file) {
  const image = await createImageBitmap(file);
  const scale = Math.min(1, 200 / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // see-through pictures would otherwise turn black
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.6);
}

async function photoChosen(prefix, input) {
  const file = input.files[0];
  input.value = ''; // so choosing the same picture again still counts
  if (!file) return;
  // In Quick Add, a photo of a barcode fills in the barcode instead
  if (prefix === 'qa' && !document.getElementById('qaBarcode').value.trim()) {
    quickNote("Looking for a barcode in the photo...");
    const barcode = await readBarcodeFromPhoto(file);
    if (barcode) {
      document.getElementById('qaBarcode').value = barcode;
      return lookUpQuickBarcode();
    }
    quickNote('');
  }
  try {
    setPhoto(prefix, await shrinkPhoto(file));
  } catch (error) {
    alert("That file could not be opened as a picture.");
  }
}

// --- Reading barcodes with the camera ---
let scannerLibrary = null; // loading starts the first time it is needed
let activeScanner = null;

function loadScannerLibrary() {
  if (!scannerLibrary) {
    scannerLibrary = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js';
      script.integrity = 'sha384-c9d8RFSL+u3exBOJ4Yp3HUJXS4znl9f+z66d1y54ig+ea249SpqR+w1wyvXz/lk+';
      script.crossOrigin = 'anonymous';
      script.onload = resolve;
      script.onerror = () => {
        scannerLibrary = null; // allow another try
        reject(new Error("The scanner could not be downloaded. Check the internet connection."));
      };
      document.head.appendChild(script);
    });
  }
  return scannerLibrary;
}

function createScanner() {
  const f = Html5QrcodeSupportedFormats;
  return new Html5Qrcode('scanArea', {
    formatsToSupport: [f.EAN_13, f.EAN_8, f.UPC_A, f.UPC_E, f.CODE_128, f.CODE_39, f.ITF, f.QR_CODE],
    useBarCodeDetectorIfSupported: true,
    verbose: false
  });
}

async function readBarcodeFromPhoto(file) {
  try {
    await loadScannerLibrary();
    return await createScanner().scanFile(file, false);
  } catch (error) {
    return null; // no barcode in the picture, or no scanner available
  }
}

async function openScanner() {
  const message = document.getElementById('scanMessage');
  message.textContent = "Starting the camera...";
  document.getElementById('scanModal').style.display = 'flex';
  let scanner = null;
  try {
    await loadScannerLibrary();
    scanner = activeScanner = createScanner();
    await scanner.start({ facingMode: 'environment' },
      { fps: 10, qrbox: (width, height) => ({ width: Math.max(60, Math.floor(width * 0.9)), height: Math.max(60, Math.floor(height * 0.5)) }) },
      barcode => {
        if (activeScanner !== scanner) return; // already closed
        closeScanner();
        document.getElementById('qaBarcode').value = barcode;
        lookUpQuickBarcode();
      },
      () => {}); // called for every frame without a barcode
    if (activeScanner !== scanner) return scanner.stop(); // cancelled while the camera was starting
    message.textContent = "Hold the barcode inside the box.";
  } catch (error) {
    if (scanner && activeScanner !== scanner) return;
    const reason = String(error && error.message || error);
    message.textContent = /NotAllowed|Permission/i.test(reason) ? "The camera is blocked. Allow the camera for this site in the browser, then try again."
      : /NotFound|Requested device|not supported/i.test(reason) ? "No camera was found on this device. Type the barcode, or use a USB scanner."
      : "The camera could not start: " + reason;
  }
}

function closeScanner() {
  document.getElementById('scanModal').style.display = 'none';
  const scanner = activeScanner;
  activeScanner = null;
  if (scanner && scanner.isScanning) scanner.stop().then(() => scanner.clear()).catch(() => {});
}

// --- Quick Add panel on the dashboard ---
let quickLookupId = 0;       // so a slow, older lookup can't overwrite a newer one
let quickLookedUp = '';      // the barcode the form was last filled for
let quickFilled = false;     // the details came from another branch, not typed in

function quickNote(text, restockSku) {
  const note = document.getElementById('qaNote');
  note.textContent = text;
  if (!restockSku) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Restock it';
  button.onclick = async () => {
    await fetchInventory();
    openRestockModal(restockSku);
  };
  note.append(' ', button);
}

// In the HQ view a branch has to be chosen, because each product belongs to one branch
function updateQuickAddBranches() {
  const isHQ = document.getElementById('activeBranch').value === "HQ";
  const select = document.getElementById('qaBranch');
  const before = select.value;
  const branches = allBranches.filter(b => b !== "HQ");
  select.innerHTML = (branches.length === 1 ? '' : '<option value="">Choose a branch...</option>') +
    branches.map(b => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join('');
  if (branches.includes(before)) select.value = before;
  document.getElementById('qaBranchGroup').style.display = isHQ ? '' : 'none';
}

function quickAddBranch() {
  const activeBranch = document.getElementById('activeBranch').value;
  return activeBranch === "HQ" ? document.getElementById('qaBranch').value : activeBranch;
}

// Every product in the shop with this barcode, whichever branch it is in
async function findByBarcode(barcode) {
  const snapshot = await db.collection('products').where('tenantId', '==', currentTenantId()).where('barcode', '==', barcode).get();
  return snapshot.docs.map(doc => ({ ...doc.data(), sku: doc.id }));
}

async function lookUpQuickBarcode() {
  const box = id => document.getElementById(id);
  const barcode = box('qaBarcode').value.trim();
  const branch = quickAddBranch();
  if (!barcode || quickLookedUp === barcode + '|' + branch) return;
  quickLookedUp = barcode + '|' + branch;
  const lookupId = ++quickLookupId;
  quickNote("Looking up the barcode...");
  try {
    const matches = await findByBarcode(barcode);
    if (lookupId !== quickLookupId) return;

    const here = matches.find(p => p.branch === branch);
    if (here) return quickNote(`${here.name} is already in ${branch} (${qtyText(here.stock, here.unit)} in stock).`, here.sku);

    const match = matches[0];
    if (match) {
      box('qaName').value = match.name || '';
      box('qaFamily').value = match.category || '';
      box('qaUnit').value = UNITS.includes(match.unit) ? match.unit : 'Pcs';
      box('qaCost').value = Number(match.costPrice) || 0;
      box('qaPrice').value = Number(match.price) || 0;
      setPhoto('qa', match.photo);
      quickFilled = true;
      quickNote(`Filled in from ${match.branch}. Check the prices and enter the stock.`);
      box('qaStock').focus();
    } else {
      // Don't leave the previous product's details next to a new barcode
      if (quickFilled) clearQuickAdd(true);
      quickNote("New barcode. Fill in the details.");
      box('qaName').focus();
    }
  } catch (error) {
    if (lookupId !== quickLookupId) return;
    quickLookedUp = '';
    quickNote("The barcode could not be looked up. You can still fill in the details yourself.");
  }
}

function clearQuickAdd(keepBarcode) {
  // The family stays, because the next product is often from the same one
  const ids = ['qaName', 'qaUnit', 'qaCost', 'qaPrice', 'qaStock'].concat(keepBarcode ? [] : ['qaBarcode']);
  ids.forEach(id => { document.getElementById(id).value = ''; });
  setPhoto('qa', '');
  quickFilled = false;
  if (!keepBarcode) {
    quickLookedUp = '';
    quickLookupId++; // ignore a lookup still on its way
  }
}

async function saveQuickAdd() {
  if (!canManageStock()) return;
  if (!currentTenantId()) return alert("You must be signed in to save products, not just a PIN.");
  const name = document.getElementById('qaName').value.trim();
  const barcode = document.getElementById('qaBarcode').value.trim();
  const unit = document.getElementById('qaUnit').value;
  const cost = readAmount('qaCost');
  const price = readAmount('qaPrice');
  const stock = readAmount('qaStock', !isMeasured(unit));
  const branch = quickAddBranch();

  if (!name) return alert("Enter the product name.");
  if (!unit) return alert("Choose the unit: how the product is sold, e.g. Pcs or Kg.");
  if (cost === null) return alert("Enter the cost price. It can't be blank or negative.");
  if (price === null) return alert("Enter the selling price. It can't be blank or negative.");
  if (stock === null) return alert(isMeasured(unit) ? `Enter the stock in ${unit}, 0 or more.` : "Enter the stock as a whole number, 0 or more.");
  if (!branch) return alert(allBranches.length > 1 ? "Choose which branch this product is for." : "Add a branch in Admin Settings first. Each product belongs to a branch.");

  const btn = document.getElementById('qaSaveBtn');
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    const here = barcode && (await findByBarcode(barcode)).find(p => p.branch === branch);
    if (here) return alert(`That barcode is already used by "${here.name}" in ${branch}.`);

    await createProduct({
      name: name, barcode: barcode, category: document.getElementById('qaFamily').value.trim() || "General",
      unit: unit, costPrice: cost, price: price, photo: productPhotos.qa
    }, stock, branch, document.getElementById('qaPaidFrom').value);
    clearQuickAdd();
    quickNote(`${name} was added to ${branch} (${qtyText(stock, unit)} in stock). Ready for the next barcode.`);
    document.getElementById('qaBarcode').focus();
    refreshProductLists();
  } catch (error) {
    alert("Could not save the product: " + error.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Add to Inventory";
  }
}

// --- Restock ---
let restockingItem = null;

function openRestockModal(sku) {
  if (!canManageStock()) return;
  restockingItem = globalInventoryData.find(i => i.sku === sku);
  if (!restockingItem) return;
  document.getElementById('restockName').textContent = `${restockingItem.name} · ${restockingItem.branch}`;
  const measured = isMeasured(restockingItem.unit);
  document.getElementById('restockQtyLabel').textContent = measured ? `Quantity received (${restockingItem.unit})` : 'Quantity received';
  document.getElementById('restockPaidFrom').value = 'Bank';
  document.getElementById('restockQty').step = measured ? 'any' : '1';
  document.getElementById('restockQty').value = '';
  document.getElementById('restockCost').value = restockingItem.cost;
  updateRestockSummary();
  document.getElementById('restockModal').style.display = 'flex';
  document.getElementById('restockQty').focus();
  loadStockHistory(sku);
}

function closeRestockModal() {
  document.getElementById('restockModal').style.display = 'none';
}

function updateRestockSummary() {
  const qty = readAmount('restockQty', !isMeasured(restockingItem.unit)) || 0;
  const cost = readAmount('restockCost') || 0;
  document.getElementById('restockSummary').textContent =
    `Stock: ${restockingItem.stock} → ${qtyText(restockingItem.stock + qty, restockingItem.unit)} · Total cost: ${globalBaseSymbol}${(qty * cost).toFixed(2)}`;
}

async function saveRestock() {
  if (!currentTenantId()) return alert("You must be signed in to restock, not just a PIN.");
  const item = restockingItem;
  const qty = readAmount('restockQty', !isMeasured(item.unit));
  const cost = readAmount('restockCost');
  if (!qty) return alert(isMeasured(item.unit) ? `Enter how many ${item.unit} you received.` : "Enter how many you received, as a whole number.");
  if (cost === null) return alert("Enter the cost per item. It can't be blank or negative.");

  const btn = document.getElementById('saveRestockBtn');
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    const batch = db.batch();
    batch.update(db.collection('products').doc(item.sku), {
      stock: firebase.firestore.FieldValue.increment(qty),
      costPrice: cost
    });
    logStockChange(batch, "Restock", item.sku, item.name, item.branch, qty);
    logStockPurchase(batch, qty, cost, item.name, item.branch, document.getElementById('restockPaidFrom').value);
    await commitOrQueue(batch, `Restock of "${item.name}"`);
    closeRestockModal();
    refreshProductLists();
  } catch (error) {
    alert("Could not restock: " + error.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Add Stock";
  }
}

// Who restocked or corrected this product, newest first
async function loadStockHistory(sku) {
  const list = document.getElementById('restockHistory');
  list.textContent = "Loading...";
  try {
    const snap = await db.collection('stockLog').where('tenantId', '==', currentTenantId()).where('sku', '==', sku).get();
    if (restockingItem.sku !== sku) return; // another product was opened meanwhile
    const entries = [];
    snap.forEach(doc => entries.push(doc.data()));
    entries.sort((a, b) => b.date.toMillis() - a.date.toMillis());
    list.innerHTML = entries.slice(0, 10).map(e => `
      <div class="stock-history-row">
        <strong>${e.change > 0 ? '+' : ''}${Number(e.change)}</strong>
        <span>${escapeHtml(e.type)} by ${escapeHtml(e.user)}</span>
        <span>${e.date.toDate().toLocaleDateString()}</span>
      </div>`).join('') || "No restocks or corrections yet.";
  } catch (error) {
    list.textContent = "Could not load the history: " + error.message;
  }
}

// --- Edit Many: change several products in the list itself, then save them all at once ---
// What was typed is kept here by product, so searching or filtering doesn't lose it.
const BULK_ROWS = 150;        // rows shown at a time: thousands of boxes would make typing slow
const BULK_NUMBERS = ['stock', 'cost', 'price'];
let bulkMode = false;
let bulkSaving = false;
let bulkOnlyChanged = false;
let bulkEditor = null;        // who is editing: someone else logging in doesn't get their changes
const bulkDrafts = new Map(); // sku → { item: as it was when first changed, values: { field: text typed } }

function startBulkEdit() {
  if (!canManageStock()) return;
  bulkMode = true;
  bulkEditor = loggedInUser;
  filterInventoryUI();
  document.getElementById('invSearchInput').focus();
}

function finishBulkEdit() {
  if (bulkSaving) return;
  if (bulkDrafts.size && !confirm(`Discard the changes to ${bulkCount()}? They have not been saved.`)) return;
  clearBulkEdit();
  filterInventoryUI();
}

function clearBulkEdit() {
  bulkMode = bulkOnlyChanged = false;
  bulkDrafts.clear();
  showBulkBar();
}

function bulkCount(count = bulkDrafts.size) {
  return `${count} product${count === 1 ? '' : 's'}`;
}

function toggleBulkChanged() {
  bulkOnlyChanged = !bulkOnlyChanged;
  filterInventoryUI();
}

function showBulkBar(message) {
  document.getElementById('bulkBar').style.display = bulkMode ? '' : 'none';
  document.getElementById('bulkEditBtn').style.display = bulkMode || !canManageStock() ? 'none' : '';
  document.getElementById('bulkCount').textContent = message ||
    (bulkDrafts.size ? `${bulkCount()} changed, not saved yet` : 'Type in the boxes below. Search for more products at any time.');
  document.getElementById('bulkSaveBtn').disabled = bulkSaving || !bulkDrafts.size;
  document.getElementById('bulkSaveBtn').textContent = bulkSaving ? 'Saving...' : bulkDrafts.size ? `Save All (${bulkDrafts.size})` : 'Save All';
  document.getElementById('bulkCloseBtn').disabled = bulkSaving;
  const changedBtn = document.getElementById('bulkChangedBtn');
  changedBtn.style.display = bulkDrafts.size || bulkOnlyChanged ? '' : 'none';
  changedBtn.textContent = bulkOnlyChanged ? 'Show all' : 'Show changed only';
  document.getElementById('inventoryTableBody').inert = bulkSaving; // no typing into rows being saved
}

function bulkBox(item, field, label) {
  const draft = bulkDrafts.get(item.sku);
  const changed = !!draft && field in draft.values;
  const number = BULK_NUMBERS.includes(field);
  return `<input type="${number ? 'number' : 'text'}" ${number ? 'step="any" inputmode="decimal"' : ''} class="bulk-box${changed ? ' changed' : ''}"
    aria-label="${escapeHtml(`${label} of ${item.name}`)}" data-sku="${escapeHtml(item.sku)}" data-field="${field}" ${field === 'category' ? 'list="categoryList"' : ''}
    value="${escapeHtml(changed ? draft.values[field] : item[field])}" oninput="bulkTyped(this)" onkeydown="bulkKey(event)">`;
}

function bulkTyped(input) {
  const { sku, field } = input.dataset;
  let draft = bulkDrafts.get(sku);
  if (!draft) {
    const item = globalInventoryData.find(i => i.sku === sku);
    if (!item) return;
    draft = { item, values: {} };
  }
  const text = input.value.trim();
  const before = draft.item[field];
  // A number box holding something that isn't a number reads as blank: that is a change, and is refused on saving
  const same = BULK_NUMBERS.includes(field) ? text !== '' && Number(text) === before : text === before;
  if (same) delete draft.values[field]; else draft.values[field] = text;
  if (Object.keys(draft.values).length) bulkDrafts.set(sku, draft); else bulkDrafts.delete(sku);
  input.classList.toggle('changed', !same);
  showBulkBar();
}

// Enter goes to the same box of the next product (a barcode scanner presses it too)
function bulkKey(event) {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  const boxes = [...document.querySelectorAll(`#inventoryTableBody .bulk-box[data-field="${event.target.dataset.field}"]`)];
  const next = boxes[boxes.indexOf(event.target) + 1];
  if (next) { next.focus(); next.select(); }
}

// What stops the changes from being saved, one line per problem
function bulkProblems() {
  const problems = [];
  const barcodeNow = i => {
    const draft = bulkDrafts.get(i.sku);
    return draft && 'barcode' in draft.values ? draft.values.barcode : i.barcode;
  };
  bulkDrafts.forEach(({ item, values }) => {
    const bad = text => problems.push(`${item.name}: ${text}`);
    const amount = field => values[field] !== '' && isFinite(values[field]) && Number(values[field]) >= 0;
    if (values.name === '') bad("the name can't be blank");
    if ('cost' in values && !amount('cost')) bad('enter a cost price of 0 or more');
    if ('price' in values && !amount('price')) bad('enter a selling price of 0 or more');
    if ('stock' in values && (!amount('stock') || (!isMeasured(item.unit) && !Number.isInteger(Number(values.stock))))) {
      bad(isMeasured(item.unit) ? 'enter stock of 0 or more' : 'enter the stock as a whole number, 0 or more');
    }
    if (values.barcode) {
      const other = globalInventoryData.find(i => i.sku !== item.sku && i.branch === item.branch && barcodeNow(i) === values.barcode);
      if (other) bad(`that barcode is already used by "${other.name}"`);
    }
  });
  return problems;
}

async function saveBulkEdit() {
  if (bulkSaving || !bulkDrafts.size || !canManageStock()) return;
  if (!currentTenantId()) return alert("You must be signed in to save products, not just a PIN.");
  const problems = bulkProblems();
  if (problems.length) {
    bulkOnlyChanged = true; // so the products to correct are on the screen
    document.getElementById('invSearchInput').value = '';
    filterInventoryUI();
    return alert(`Nothing was saved yet. Correct these first:\n\n${problems.slice(0, 10).join('\n')}${problems.length > 10 ? `\n...and ${problems.length - 10} more` : ''}`);
  }

  bulkSaving = true;
  showBulkBar();
  // One save holds at most 500 records, and a product can need two (itself and its stock history)
  const drafts = [...bulkDrafts.values()];
  const groups = [];
  for (let n = 0; n < drafts.length; n += 200) groups.push(drafts.slice(n, n + 200));
  const results = await Promise.allSettled(groups.map(async group => {
    const batch = db.batch();
    group.forEach(({ item, values }) => {
      // Only what was changed is written, so a change made on another till isn't undone
      const update = {};
      if ('name' in values) update.name = values.name;
      if ('barcode' in values) update.barcode = values.barcode;
      if ('category' in values) update.category = values.category || 'General';
      if ('cost' in values) update.costPrice = Number(values.cost);
      if ('price' in values) update.price = Number(values.price);
      // The difference, not the new total, so sales made while typing still count
      const change = 'stock' in values ? cleanQty(Number(values.stock) - item.stock) : 0;
      if (change !== 0) {
        update.stock = firebase.firestore.FieldValue.increment(change);
        logStockChange(batch, "Correction", item.sku, values.name || item.name, item.branch, change);
      }
      if (Object.keys(update).length) batch.update(db.collection('products').doc(item.sku), update);
    });
    const uploaded = await commitOrQueue(batch, `Changes to ${bulkCount(group.length)}`);
    group.forEach(({ item }) => bulkDrafts.delete(item.sku));
    return { uploaded, count: group.length };
  }));
  bulkSaving = false;

  const saved = results.filter(r => r.status === 'fulfilled').map(r => r.value);
  const failed = results.find(r => r.status === 'rejected');
  const count = saved.reduce((sum, r) => sum + r.count, 0);
  if (!bulkDrafts.size) bulkOnlyChanged = false;
  await fetchInventory();
  loadProducts();
  if (count) {
    showBulkBar(`✓ ${bulkCount(count)} saved${saved.every(r => r.uploaded) ? '' : ' on this device. It uploads by itself when the internet is back'}.` +
      (bulkDrafts.size ? ` ${bulkCount()} not saved.` : ''));
  }
  if (failed) alert(`${bulkCount()} could not be saved: ${failed.reason.message}\n\nThe changes are still in the list, so you can try again.`);
}

window.addEventListener('beforeunload', event => {
  if (bulkDrafts.size) event.preventDefault(); // the browser asks before closing with unsaved changes
});

// ==========================================
// INVENTORY LIST LOGIC (FIREBASE)
// ==========================================
let inventoryBranch = null; // the branch the list on the screen is for
let inventoryLoadId = 0;    // so a slow, older load can't overwrite a newer one

async function fetchInventory() {
  const currentUser = firebase.auth().currentUser;
  if (!currentUser) return;

  const activeBranch = document.getElementById('activeBranch').value;
  const tbody = document.getElementById('inventoryTableBody');
  if(!tbody) return;
  const loadId = ++inventoryLoadId;
  // Refreshing after a save keeps the list, so people don't lose their place in it
  if (inventoryBranch !== activeBranch) tbody.innerHTML = '<tr><td colspan="9" style="padding: 20px; text-align: center; color: var(--primary-color);">📡 Syncing inventory from cloud...</td></tr>';

  try {
    let queryRef = db.collection('products').where('tenantId', '==', currentUser.uid);
    if (activeBranch !== "HQ") queryRef = queryRef.where("branch", "==", activeBranch);

    const snapshot = await queryRef.get();
    if (loadId !== inventoryLoadId) return;
    inventoryBranch = activeBranch;
    globalInventoryData = [];
    
    snapshot.forEach(doc => {
      const data = doc.data({ serverTimestamps: 'estimate' }); // so items added offline still have a date
      let dateStr = "Unknown", sortTime = 0;
      if (data.dateAdded) {
        const dateObj = data.dateAdded.toDate ? data.dateAdded.toDate() : new Date();
        dateStr = dateObj.toLocaleDateString();
        sortTime = dateObj.getTime();
      }

      globalInventoryData.push({
        sku: doc.id,
        name: data.name || "Unknown Item",
        barcode: data.barcode || "",
        category: data.category || "General",
        branch: data.branch || "",
        cost: Number(data.costPrice) || 0,
        price: Number(data.price) || 0,
        profit: (Number(data.price) || 0) - (Number(data.costPrice) || 0),
        stock: cleanQty(data.stock),
        unit: data.unit || "Pcs",
        photo: data.photo || "",
        dateAdded: dateStr,
        addedBy: data.addedBy || "Unknown",
        timestamp: sortTime
      });
    });

    globalInventoryData.sort((a, b) => b.timestamp - a.timestamp);
    filterInventoryUI(); // keeps the search and filters as they were
    fillCategoryList();
  } catch (error) {
    if (loadId !== inventoryLoadId) return;
    inventoryBranch = null;
    tbody.innerHTML = `<tr><td colspan="9" style="padding: 20px; text-align: center; color: #ef4444;">Error loading data: ${error.message}</td></tr>`;
  }
}

let showLowStockOnly = false;

function toggleLowStock() {
  showLowStockOnly = !showLowStockOnly;
  filterInventoryUI();
}

function resetInventoryFilters() {
  ['invSearchInput', 'invStartDate', 'invEndDate'].forEach(id => { document.getElementById(id).value = ''; });
  showLowStockOnly = false;
  bulkOnlyChanged = false;
  filterInventoryUI();
}

// The items matching the current search and filters
function getFilteredInventory() {
  const searchTxt = document.getElementById('invSearchInput').value.trim().toLowerCase();
  const startStr = document.getElementById('invStartDate').value;
  const endStr = document.getElementById('invEndDate').value;
  const startD = startStr ? new Date(startStr).setHours(0,0,0,0) : null;
  const endD = endStr ? new Date(endStr).setHours(23,59,59,999) : null;

  return globalInventoryData.filter(item => {
    if (bulkMode && bulkOnlyChanged && !bulkDrafts.has(item.sku)) return false;
    if (showLowStockOnly && item.stock > LOW_STOCK_LEVEL) return false;
    if (startD && item.timestamp < startD) return false;
    if (endD && item.timestamp > endD) return false;
    return [item.name, item.sku, item.barcode, item.category].some(text => text.toLowerCase().includes(searchTxt));
  });
}

function filterInventoryUI() {
  renderInventoryTable(getFilteredInventory());
}

function renderInventoryTable(data) {
  const tbody = document.getElementById('inventoryTableBody');
  if(!tbody) return;
  const sym = globalBaseSymbol || '$';
  const isCashier = !canManageStock();
  const isHQ = document.getElementById('activeBranch').value === "HQ";
  const money = amount => sym + amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  document.getElementById('inventoryTotals').style.display = isCashier ? 'none' : '';
  const addBtn = document.getElementById('addProductBtn');
  addBtn.style.display = isCashier ? 'none' : '';

  const lowCount = globalInventoryData.filter(i => i.stock <= LOW_STOCK_LEVEL).length;
  const lowBtn = document.getElementById('lowStockBtn');
  lowBtn.textContent = `Low stock (${lowCount})`;
  lowBtn.setAttribute('aria-pressed', showLowStockOnly);

  // Each column: heading, style, cell contents. The heading doubles as the label on phone cards.
  let columns = [
    { head: 'Item', cls: 'inv-item', cell: i => `<strong>${escapeHtml(i.name)}</strong><small>${escapeHtml(i.category)}</small>` },
    { head: 'Barcode / SKU', cls: 'inv-code', cell: i => `${escapeHtml(i.barcode)}<small>${escapeHtml(i.sku)}</small>` }
  ];
  if (isHQ) columns.push({ head: 'Branch', cls: '', cell: i => escapeHtml(branchLabel(i.branch)) });
  columns.push({ head: 'Stock', cls: 'inv-num', cell: i => `<span class="stock-badge${i.stock <= LOW_STOCK_LEVEL ? ' low' : ''}">${qtyText(i.stock, i.unit)}</span>` });
  if (!isCashier) columns.push({ head: 'Cost', cls: 'inv-num', cell: i => money(i.cost) });
  columns.push({ head: 'Price', cls: 'inv-num', cell: i => `<strong>${money(i.price)}</strong>` });
  if (!isCashier) columns.push({ head: 'Profit/Unit', cls: 'inv-num', cell: i => money(i.profit) });
  columns.push({ head: 'Added', cls: '', cell: i => `${escapeHtml(i.dateAdded)}<small>${escapeHtml(i.addedBy)}</small>` });
  if (!isCashier) columns.push({ head: 'Actions', cls: 'inv-actions no-print', cell: i => `
    <button type="button" class="inv-restock" onclick="openRestockModal('${i.sku}')">Restock</button>
    <button type="button" onclick="openProductModal('${i.sku}')">Edit</button>
    <button type="button" class="inv-delete" onclick="deleteProduct('${i.sku}')">Delete</button>` });

  if (bulkMode) {
    columns = [
      { head: 'Item', cls: 'inv-item', cell: i => bulkBox(i, 'name', 'Name') },
      { head: 'Category', cls: '', cell: i => bulkBox(i, 'category', 'Category') },
      { head: 'Barcode', cls: '', cell: i => bulkBox(i, 'barcode', 'Barcode') }
    ];
    if (isHQ) columns.push({ head: 'Branch', cls: '', cell: i => escapeHtml(branchLabel(i.branch)) });
    columns.push(
      { head: 'Stock', cls: 'bulk-num', cell: i => bulkBox(i, 'stock', 'Stock') },
      { head: 'Cost', cls: 'bulk-num', cell: i => bulkBox(i, 'cost', 'Cost price') },
      { head: 'Price', cls: 'bulk-num', cell: i => bulkBox(i, 'price', 'Selling price') }
    );
  }
  showBulkBar();
  const rows = bulkMode ? data.slice(0, BULK_ROWS) : data;

  document.querySelector('#view-inventory thead').innerHTML =
    `<tr>${columns.map(c => `<th class="${c.cls}">${c.head}</th>`).join('')}</tr>`;

  const emptyText = globalInventoryData.length === 0 ? 'No products here yet.' : 'No products match your search or filters.';
  tbody.innerHTML = rows.map(item =>
    `<tr>${columns.map(c => `<td class="${c.cls}" data-label="${c.head}">${c.cell(item)}</td>`).join('')}</tr>`
  ).join('') || `<tr><td class="inv-empty" colspan="${columns.length}">${emptyText}</td></tr>`;
  if (rows.length < data.length) {
    tbody.innerHTML += `<tr><td class="inv-empty" colspan="${columns.length}">Showing the first ${rows.length} of ${data.length} products. Search to find the others.</td></tr>`;
  }

  const sum = value => data.reduce((total, item) => total + value(item), 0);
  document.getElementById('inv-total-items').textContent = isCashier ? '' : sum(i => i.stock).toLocaleString();
  document.getElementById('inv-total-cost').textContent = isCashier ? '' : money(sum(i => i.cost * i.stock));
  document.getElementById('inv-total-profit').textContent = isCashier ? '' : money(sum(i => i.profit * i.stock));
}

function printInventoryReport() {
  if (bulkMode) return alert("Save your changes and press Done first, then print.");
  const shown = getFilteredInventory().length;
  document.getElementById('inventory-print-meta').textContent =
    `Branch: ${branchLabel(document.getElementById('activeBranch').value)} · ${shown} ${shown === 1 ? 'product' : 'products'} · Printed ${new Date().toLocaleString()} by ${loggedInUser}`;
  document.body.classList.add('printing-audit');
  window.print();
  document.body.classList.remove('printing-audit');
}

// ==========================================
// POS & CART LOGIC (FIREBASE)
// ==========================================
async function loadProducts() {
  const currentUser = firebase.auth().currentUser;
  if (!currentUser) return;

  const activeBranch = document.getElementById('activeBranch').value;
  const grid = document.getElementById('posProductGrid');
  if(!grid) return;
  grid.innerHTML = '<p style="color: var(--text-muted);">Loading products...</p>';

  try {
    let queryRef = db.collection('products').where('tenantId', '==', currentUser.uid);
    if(activeBranch === "HQ") {
        grid.innerHTML = '<p style="color: #ef4444; font-weight: bold;">You are in Main, which shows all shops together. Choose a shop at the top of the menu to sell.</p>';
        globalPOSProducts = [];
        return;
    } else {
        queryRef = queryRef.where('branch', '==', activeBranch);
    }

    const snapshot = await queryRef.get();
    globalPOSProducts = [];
    
    snapshot.forEach(doc => {
      const data = doc.data();
      globalPOSProducts.push({ sku: doc.id, barcode: data.barcode || '', name: data.name, cost: data.costPrice, price: data.price, stock: cleanQty(data.stock), unit: data.unit || 'Pcs', photo: data.photo || '' });
    });

    renderProducts(globalPOSProducts);
    
    const searchInput = document.getElementById('posSearchInput');
    if (searchInput) { searchInput.value = ''; searchInput.focus(); }

  } catch(error) {
    grid.innerHTML = `<p style="color: red;">Error loading POS: ${error.message}</p>`;
  }
}

function filterPOSUI() {
  const searchInput = document.getElementById('posSearchInput');
  const searchTxt = searchInput ? searchInput.value.toLowerCase() : "";
  const filtered = globalPOSProducts.filter(p => p.name.toLowerCase().includes(searchTxt) || p.barcode.toLowerCase().includes(searchTxt) || p.sku.toLowerCase().includes(searchTxt));
  renderProducts(filtered);
}

function handleBarcodeScan(event) {
  if (event.key === 'Enter' || event.keyCode === 13) {
    event.preventDefault(); 
    const searchInput = document.getElementById('posSearchInput');
    const searchTxt = searchInput ? searchInput.value.trim().toLowerCase() : "";
    if (!searchTxt) return;

    const exactMatch = globalPOSProducts.find(p => p.barcode.toLowerCase() === searchTxt || p.sku.toLowerCase() === searchTxt);

    if (exactMatch) {
      if (Number(exactMatch.stock) <= 0) alert(`Cannot add ${exactMatch.name}. OUT OF STOCK!`);
      else addToCart(exactMatch); 
      
      if(searchInput) searchInput.value = '';
      filterPOSUI(); 
    } else {
      alert("Barcode not found in inventory!");
    }
    if(searchInput) searchInput.focus();
  }
}

function renderProducts(products) {
  const list = document.getElementById('posProductGrid');
  if(!list) return;
  list.innerHTML = ''; 

  if (products.length === 0) {
    list.innerHTML = '<p style="padding: 20px; color: gray;">No products found.</p>';
    return;
  }

  let sym = (typeof globalBaseSymbol !== 'undefined' && globalBaseSymbol) ? globalBaseSymbol : '$';

  products.forEach(product => {
    const isOutOfStock = Number(product.stock) <= 0;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'pos-card' + (isOutOfStock ? ' out-of-stock' : '');
    card.dataset.sku = product.sku;
    card.onclick = () => {
      if (isOutOfStock) alert(`Cannot add ${product.name}. OUT OF STOCK!`);
      else addToCart(product);
    };

    const addLine = (className, text) => {
      const line = document.createElement('span');
      line.className = className;
      line.textContent = text;
      card.appendChild(line);
    };
    if (isPhoto(product.photo)) {
      const photo = document.createElement('img');
      photo.className = 'pos-card-photo';
      photo.alt = '';
      photo.src = product.photo;
      card.appendChild(photo);
    }
    addLine('pos-card-name', product.name);
    addLine('pos-card-stock', isOutOfStock ? 'OUT OF STOCK' : `Stock: ${qtyText(product.stock, product.unit)}`);
    addLine('pos-card-sku', product.barcode || product.sku);
    addLine('pos-card-price', `${sym}${Number(product.price).toFixed(2)}${isMeasured(product.unit) ? ` / ${product.unit}` : ''}`);
    addLine('pos-card-qty', '');

    list.appendChild(card);
  });
  updatePOSSelection();
}

// ⚡ POS has two screens: the product cards, and the cart (opened with View Cart)
function showPOSProducts() {
  const products = document.getElementById('posProductsScreen');
  const cart = document.getElementById('posCartScreen');
  if (products) products.style.display = 'block';
  if (cart) cart.style.display = 'none';
}

function showPOSCart() {
  if (currentCart.length === 0) return alert("Select a product first.");
  document.getElementById('posProductsScreen').style.display = 'none';
  document.getElementById('posCartScreen').style.display = 'block';
  document.getElementById('view-pos').scrollIntoView();
}

// Shows how many of each product are selected, and unlocks View Cart once something is
function updatePOSSelection() {
  document.querySelectorAll('#posProductGrid .pos-card').forEach(card => {
    const inCart = currentCart.find(item => item.sku === card.dataset.sku);
    card.classList.toggle('selected', !!inCart);
    card.querySelector('.pos-card-qty').textContent = inCart ? inCart.quantity : '';
  });

  const count = currentCart.reduce((sum, item) => sum + (isMeasured(item.unit) ? 1 : item.quantity), 0);
  const total = currentCart.reduce((sum, item) => sum + lineTotal(item), 0);
  const sym = globalBaseSymbol || '$';
  const summary = document.getElementById('posCartSummary');
  const viewCartBtn = document.getElementById('viewCartBtn');
  if (summary) summary.textContent = count === 0 ? 'Select a product to start a sale' : `${count} ${count === 1 ? 'item' : 'items'} · ${sym}${total.toFixed(2)}`;
  if (viewCartBtn) viewCartBtn.disabled = count === 0;
}

function addToCart(product) {
  if (isMeasured(product.unit)) return openQtyModal(product); // 1.25 Kg can't be reached by counting up

  const existingItem = currentCart.find(item => item.sku === product.sku);
  const currentQtyInCart = existingItem ? existingItem.quantity : 0;
  
  if (currentQtyInCart >= Number(product.stock)) {
    alert(`Stock Limit Reached! You only have ${product.stock} of these in stock.`);
    return; 
  }
  
  if (currentCart.length === 0) cartBranch = document.getElementById('activeBranch').value;
  if (existingItem) existingItem.quantity += 1;
  else currentCart.push(newCartItem(product, 1));
  updateCartUI();
}

function newCartItem(product, quantity) {
  return { sku: product.sku, name: product.name, unit: product.unit || 'Pcs', cost: Number(product.cost), price: Number(product.price), stock: Number(product.stock), quantity: quantity };
}

// --- Products sold by weight, volume or length: type how much ---
let qtyProduct = null;

function openQtyModal(product) {
  qtyProduct = product;
  const inCart = currentCart.find(item => item.sku === product.sku);
  document.getElementById('qtyTitle').textContent = product.name;
  document.getElementById('qtyPrice').textContent = `${globalBaseSymbol}${Number(product.price).toFixed(2)} per ${product.unit} · ${qtyText(product.stock, product.unit)} in stock`;
  document.getElementById('qtyLabel').textContent = `How much? (${product.unit})`;
  document.getElementById('qtyInput').value = inCart ? inCart.quantity : '';
  updateQtyTotal();
  document.getElementById('qtyModal').style.display = 'flex';
  // Later, because a barcode scan puts the cursor back in the search box
  setTimeout(() => document.getElementById('qtyInput').select(), 0);
}

function closeQtyModal() {
  document.getElementById('qtyModal').style.display = 'none';
}

function updateQtyTotal() {
  const quantity = cleanQty(readAmount('qtyInput'));
  document.getElementById('qtyTotal').textContent = globalBaseSymbol + lineTotal({ price: Number(qtyProduct.price), quantity: quantity }).toFixed(2);
}

function saveQty() {
  const quantity = cleanQty(readAmount('qtyInput'));
  if (quantity <= 0) return alert(`Enter how many ${qtyProduct.unit}.`);
  if (quantity > Number(qtyProduct.stock)) return alert(`Stock Limit Reached! You only have ${qtyText(qtyProduct.stock, qtyProduct.unit)} in stock.`);
  if (currentCart.length === 0) cartBranch = document.getElementById('activeBranch').value;
  const existingItem = currentCart.find(item => item.sku === qtyProduct.sku);
  if (existingItem) existingItem.quantity = quantity;
  else currentCart.push(newCartItem(qtyProduct, quantity));
  closeQtyModal();
  updateCartUI();
}

function removeFromCart(sku) {
  currentCart = currentCart.filter(item => item.sku !== sku);
  updateCartUI();
}

function subtractFromCart(sku) {
  const existingItem = currentCart.find(item => item.sku === sku);
  if (existingItem) {
    existingItem.quantity -= 1;
    if (existingItem.quantity <= 0) currentCart = currentCart.filter(item => item.sku !== sku);
  }
  updateCartUI();
}

function updateCreditDropdown() {
    const select = document.getElementById('creditRuleSelect');
    if (!select) return;
    
    select.innerHTML = '<option value="">-- Choose Approved Package --</option>';
    globalCreditRules.forEach((rule, index) => {
        select.innerHTML += `<option value="${index}">${rule.name} (${rule.interestRate}% Interest)</option>`;
    });
}

function toggleLaybyUI() {
  const tenderElement = document.getElementById('tenderType');
  const tender = tenderElement ? tenderElement.value : 'Cash (USD)';
  
  const custDiv = document.getElementById('customerDetailsDiv');
  const markupDiv = document.getElementById('creditMarkupDiv');
  const receivedInput = document.getElementById('amountReceived');
  let sym = (typeof globalBaseSymbol !== 'undefined' && globalBaseSymbol) ? globalBaseSymbol : '$';
  
  if (tender === 'Layby' || tender === 'Credit Sale') {
    if(custDiv) custDiv.style.display = 'block';
    // Laybys get a date to be paid off by (3 months unless changed); credit packages set their own
    document.getElementById('laybyDueGroup').style.display = tender === 'Layby' ? 'block' : 'none';
    const dueInput = document.getElementById('laybyDueDate');
    if (tender === 'Layby' && !dueInput.value) {
      const due = new Date();
      due.setMonth(due.getMonth() + 3);
      dueInput.value = toDateInput(due);
    }
    if (markupDiv) {
        markupDiv.style.display = tender === 'Credit Sale' ? 'block' : 'none';
        if (tender === 'Credit Sale' && globalCreditRules.length === 0) {
            alert("No Credit Packages exist! Ask an Admin to create an HP Rule in Settings.");
            if(tenderElement) tenderElement.value = 'Cash (USD)';
            return toggleLaybyUI();
        }
    }
    if(receivedInput) receivedInput.placeholder = `Deposit Amount (${sym})`;
  } else {
    if(custDiv) custDiv.style.display = 'none';
    if(markupDiv) markupDiv.style.display = 'none';
    if(receivedInput) receivedInput.placeholder = `Amount Received (${sym})`;
  }
  updateCartUI(); 
}

function calculateChange() {
  const totalAmountSpan = document.getElementById('cartTotalAmount');
  const baseTotal = totalAmountSpan ? parseFloat(totalAmountSpan.innerText) || 0 : 0;
  
  const tenderElement = document.getElementById('tenderType');
  const tender = tenderElement ? tenderElement.value : 'Cash (USD)';
  
  const conversionDiv = document.getElementById('currencyConversionDiv');
  const convertedDisplay = document.getElementById('convertedTotalAmount');
  const receivedInput = document.getElementById('amountReceived');
  const changeLabel = document.getElementById('changeLabel');
  const changeSymbol = document.getElementById('changeCurrencySymbol');
  const changeEl = document.getElementById('changeDueAmount');

  let rate = 1;
  let symbol = (typeof globalBaseSymbol !== 'undefined' && globalBaseSymbol) ? globalBaseSymbol : '$';

  rate = tenderRate(tender);
  if (rate !== 1) symbol = "ZiG ";
  if (rate !== 1) {
    if(conversionDiv) conversionDiv.style.display = 'block';
    let localTotal = (baseTotal * rate);
    if(convertedDisplay) convertedDisplay.innerText = symbol + localTotal.toFixed(2);
    if(receivedInput) receivedInput.placeholder = `Amount Received (${symbol.trim()})`;
    
    let received = (receivedInput && receivedInput.value) ? parseFloat(receivedInput.value) || 0 : 0;
    if(changeLabel) {
        changeLabel.innerText = "Change:";
        changeLabel.style.color = "var(--primary-color)";
    }
    if(changeSymbol) changeSymbol.innerText = symbol; 
    if(changeEl) changeEl.innerText = (!receivedInput || !receivedInput.value || received < localTotal) ? "0.00" : (received - localTotal).toFixed(2); 
    return; 
  }

  if(conversionDiv) conversionDiv.style.display = 'none';
  const received = (receivedInput && receivedInput.value) ? parseFloat(receivedInput.value) || 0 : 0;
  
  if (tender === 'Layby' || tender === 'Credit Sale') {
    if(changeLabel) {
        changeLabel.innerText = "Balance Due:";
        changeLabel.style.color = "#ef4444"; 
    }
    if(changeSymbol) changeSymbol.innerText = symbol;
    if(changeEl) changeEl.innerText = Math.max(0, baseTotal - received).toFixed(2);
    // The deposit is typed in the base currency; paid in a local currency, show what to collect
    const depositTender = document.getElementById('depositTender').value;
    const depositRate = tenderRate(depositTender);
    document.getElementById('depositLocalNote').textContent = received > 0 && depositRate !== 1
      ? `Collect ${(received * depositRate).toFixed(2)} in ${depositTender} for a ${symbol}${received.toFixed(2)} deposit.` : '';
  } else {
    if(changeLabel) {
        changeLabel.innerText = "Change:";
        changeLabel.style.color = "var(--primary-color)";
    }
    if(changeSymbol) changeSymbol.innerText = symbol;
    if(changeEl) changeEl.innerText = (!receivedInput || !receivedInput.value || received < baseTotal) ? "0.00" : (received - baseTotal).toFixed(2);
  }
}

function updateCartUI() {
  const cartList = document.getElementById('cartItemsList');
  const totalDisplay = document.getElementById('cartTotalAmount');
  const tenderElement = document.getElementById('tenderType');
  const tender = tenderElement ? tenderElement.value : 'Cash (USD)';
  let sym = (typeof globalBaseSymbol !== 'undefined' && globalBaseSymbol) ? globalBaseSymbol : '$';
  
  updatePOSSelection();
  showCartQuoteNote();
  const cartSymbol = document.getElementById('cartCurrencySymbol');
  if(cartSymbol) cartSymbol.innerText = sym;
  if(!cartList) return;
  cartList.innerHTML = '';
  let baseTotalAmount = 0;

  if (currentCart.length === 0) {
    cartList.innerHTML = '<p style="color: var(--text-muted); text-align: center; margin-top: 20px;">Cart is empty</p>';
    if(totalDisplay) totalDisplay.innerText = "0.00";
    calculateChange(); 
    showPOSProducts(); // Nothing left to pay for, so go back to the product cards
    return;
  }

  currentCart.forEach((item) => {
    const itemTotal = lineTotal(item);
    const measured = isMeasured(item.unit);
    const minus = measured ? `removeFromCart('${item.sku}')` : `subtractFromCart('${item.sku}')`;
    baseTotalAmount += itemTotal;

    cartList.innerHTML += `
      <div class="cart-item" style="display: flex; flex-direction: column; align-items: stretch; margin-bottom: 15px; padding-bottom: 10px; border-bottom: 1px dashed #eee;">
        <div style="display: flex; justify-content: space-between; font-weight: bold; color: var(--text-main);">
          <span>${escapeHtml(item.name)}</span>
          <span>${sym}${itemTotal.toFixed(2)}</span>
        </div>
        <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 8px; font-size: 0.9rem; color: gray;">
          <span>${sym}${item.price.toFixed(2)} ${measured ? `per ${item.unit}` : 'each'}</span>
          <div class="cart-qty-controls">
            <button class="qty-btn" aria-label="${measured ? 'Remove' : 'One less'}" onclick="${minus}">${measured ? '✕' : '−'}</button>
            <span style="min-width: 25px; text-align: center; font-weight:bold; color:black;">${qtyText(item.quantity, item.unit)}</span>
            <button class="qty-btn" aria-label="${measured ? 'Change the amount' : 'One more'}" onclick="addToCart(currentCart.find(i => i.sku === '${item.sku}'))">${measured ? '✎' : '+'}</button>
          </div>
        </div>
      </div>
    `;
  });

  // ⚡ Apply Approved Microfinance Rules & Collections
  let finalTotalAmount = baseTotalAmount;
  const expectedCollDiv = document.getElementById('creditExpectedCollection');
  
  if (tender === 'Credit Sale') {
      const selectElement = document.getElementById('creditRuleSelect');
      const selectIndex = selectElement ? selectElement.value : "";
      
      if (selectIndex !== "") {
          const quote = creditQuote(baseTotalAmount, globalCreditRules[selectIndex]);
          finalTotalAmount = quote.total;
          if(expectedCollDiv) {
              expectedCollDiv.style.display = 'block';
              expectedCollDiv.innerHTML = `Cash price ${sym}${quote.cashPrice.toFixed(2)} + interest ${sym}${quote.interest.toFixed(2)} + fee ${sym}${quote.fee.toFixed(2)} = <b>${sym}${quote.total.toFixed(2)}</b><br>💵 <b>Expected ${escapeHtml(quote.frequency)} collection:</b> ${sym}${quote.instalment.toFixed(2)} over ${quote.periods} payment${quote.periods === 1 ? '' : 's'} (less any deposit).`;
          }
      } else {
         if(expectedCollDiv) expectedCollDiv.style.display = 'none';
      }
  } else {
     if(expectedCollDiv) expectedCollDiv.style.display = 'none';
  }

  if(totalDisplay) totalDisplay.innerText = finalTotalAmount.toFixed(2);
  calculateChange(); 
}

// What a credit package adds to the cash price. Interest and fee are flat percentages of the
// cash price for the whole term; the instalment spreads the total over the package's payments.
function creditQuote(cashPrice, rule) {
  const interest = roundMoney(cashPrice * (Number(rule.interestRate) || 0) / 100);
  const fee = roundMoney(cashPrice * (Number(rule.fee) || 0) / 100);
  const total = roundMoney(cashPrice + interest + fee);
  const term = Number(rule.term) || 1;
  let periods = 1;
  if (rule.frequency === 'Daily') periods = term;
  else if (rule.frequency === 'Weekly') periods = Math.ceil(term / 7);
  else if (rule.frequency === 'Monthly') periods = Math.ceil(term / 30);
  periods = Math.max(1, periods);
  return { cashPrice: roundMoney(cashPrice), interest, fee, total, periods, frequency: rule.frequency || 'N/A', instalment: roundMoney(total / periods) };
}

// The cart's total at shelf prices
function cartCashPrice() {
  return roundMoney(currentCart.reduce((sum, item) => sum + lineTotal(item), 0));
}

// "2× Wardrobe, 1× Stove": saved with laybys and credit accounts so the lists can show what was bought
function cartSummary(cart) {
  return cart.map(item => `${qtyText(item.quantity, item.unit)}× ${item.name}`).join(', ');
}

// ⚡ Firestore saves changes on this device straight away and uploads it by itself when there is internet,
// but commit() only finishes once the server replies. So offline (or on a dead connection) we don't keep waiting.
// Returns true if the server confirmed the save, false if it is waiting on this device to upload.
async function commitOrQueue(batch, label) {
  let stoppedWaiting = false;
  const pendingId = notePendingSave(label);
  const saved = batch.commit().then(() => { clearPendingSave(pendingId); return true; }, error => {
    clearPendingSave(pendingId);
    if (!stoppedWaiting) throw error;
    console.error("Upload rejected for", label, error);
    alert(`${label} could not be uploaded and was NOT recorded: ${error.message}\n\nPlease write it down and enter it again.`);
    loadProducts();
  });

  const waitMs = navigator.onLine ? 8000 : 0;
  const gaveUp = new Promise(resolve => setTimeout(() => { stoppedWaiting = true; resolve(false); }, waitMs));
  return Promise.race([saved, gaveUp]);
}

// ⚡ THE MASTER CHECKOUT ENGINE
async function submitCheckout() {
  if (currentCart.length === 0) return alert("The cart is empty!");

  const activeBranchElement = document.getElementById('activeBranch');
  const activeBranch = activeBranchElement ? activeBranchElement.value : "HQ";
  if (activeBranch === "HQ") return alert("Main shows all shops together. Choose a shop at the top of the menu to sell.");
  if (activeBranch !== cartBranch) return alert(`These items were picked at ${cartBranch}. Switch back to that branch, or empty the cart.`);

  const checkoutBtn = document.getElementById('checkoutBtn');
  
  const totalAmountSpan = document.getElementById('cartTotalAmount');
  let totalAmount = totalAmountSpan ? parseFloat(totalAmountSpan.innerText) || 0 : 0;
  
  const tenderElement = document.getElementById('tenderType');
  const selectedTender = tenderElement ? tenderElement.value : 'Cash (USD)';
  
  const nameElement = document.getElementById('customerName');
  const custName = nameElement ? nameElement.value : "";
  
  const phoneElement = document.getElementById('customerPhone');
  const custPhone = phoneElement ? phoneElement.value : "";
  
  const receivedElement = document.getElementById('amountReceived');
  let receivedVal = receivedElement ? receivedElement.value : "";
  
  const changeElement = document.getElementById('changeDueAmount');
  let changeVal = changeElement ? changeElement.innerText : "0.00";
  
  let isCredit = (selectedTender === 'Layby' || selectedTender === 'Credit Sale');

  if (isCredit && (!custName || !custPhone)) {
    return alert("Customer Name and Phone Number are strictly required for Laybys and Credit Sales!");
  }

  if (selectedTender === 'Credit Sale' && !navigator.onLine) {
    return alert("Credit Sales need an internet connection. Reconnect, or choose another payment type.");
  }

  let selectedRule = null;
  let assetDesc = "";
  if (selectedTender === 'Credit Sale') {
      const ruleSelect = document.getElementById('creditRuleSelect');
      const ruleIndex = ruleSelect ? ruleSelect.value : "";
      
      const descElement = document.getElementById('creditDescription');
      assetDesc = descElement ? descElement.value.trim() : "";
      
      if (ruleIndex === "") return alert("You must select an approved Credit Package.");
      if (!assetDesc) return alert("You must enter a description of the asset (e.g. Wardrobe).");
      
      selectedRule = globalCreditRules[ruleIndex];
  }

  // A credit sale's total is worked out again here, not read off the screen
  let quote = null;
  if (selectedRule) {
    quote = creditQuote(cartCashPrice(), selectedRule);
    totalAmount = quote.total;
  }

  const depositTender = document.getElementById('depositTender').value;
  let laybyDue = null;
  if (selectedTender === 'Layby') {
    const dueValue = document.getElementById('laybyDueDate').value;
    if (!dueValue) return alert("Choose the date the layby must be paid in full by.");
    laybyDue = new Date(dueValue + 'T23:59:59');
    if (laybyDue < new Date()) return alert("The layby's pay-by date can't be in the past.");
  }
  if (isCredit) {
    const deposit = Number(receivedVal) || 0;
    if (deposit < 0) return alert("The deposit can't be less than zero.");
    if (deposit > totalAmount + 0.005) return alert(`The deposit is more than the total of ${globalBaseSymbol}${totalAmount.toFixed(2)}.`);
    if (selectedTender === 'Layby' && deposit >= totalAmount - 0.005) return alert("That pays for everything: choose a normal payment type instead of Layby.");
    // The shop owner sets how much a cashier may give on credit (Admin Settings → Credit Packages)
    if (selectedTender === 'Credit Sale' && currentUserRole === "Cashier" && cashierCreditLimit !== null
        && totalAmount - deposit > cashierCreditLimit + 0.005) {
      return alert(cashierCreditLimit === 0
        ? "Cashiers can't make credit sales in this shop. Ask a manager to make this sale."
        : `A cashier can give at most ${moneyText(cashierCreditLimit)} on credit, and this customer would owe ${moneyText(totalAmount - deposit)}.\n\nTake a bigger deposit, or ask a manager to make this sale.`);
    }
  }
  // A cashier must open their shift, declaring the cash in the till, before selling
  if (currentUserRole === "Cashier" && !(await ensureShiftOpen(activeBranch))) return;

  const rate = tenderRate(selectedTender);
  if (!isCredit && receivedVal && parseFloat(receivedVal) < roundMoney(totalAmount * rate)) {
    return alert("Amount received is less than the total due!");
  }

  if (activeInvoice) {
    if (checkoutBtn) checkoutBtn.disabled = true; // asking the server takes a moment: no second press
    const problem = await invoicePaymentProblem(activeBranch, selectedTender);
    if (checkoutBtn) checkoutBtn.disabled = false;
    if (problem) return alert(problem);
  }

  if (!receivedVal) receivedVal = isCredit ? "0" : roundMoney(totalAmount * rate);
  
  if(checkoutBtn) {
      checkoutBtn.innerText = "Processing...";
      checkoutBtn.disabled = true;
  }

  try {
    // The random ending stops two tills (or two shops) that sell in the same millisecond from clashing
    const receiptId = `REC-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const batch = db.batch();
    // Offline sales keep the time they were made; a server timestamp would record the upload time instead
    const saleTime = navigator.onLine ? firebase.firestore.FieldValue.serverTimestamp() : firebase.firestore.Timestamp.now();
    const currentUser = firebase.auth().currentUser;

    currentCart.forEach(item => {
      const pRef = db.collection('products').doc(item.sku);
      batch.update(pRef, { stock: firebase.firestore.FieldValue.increment(-item.quantity) });
    });

    const historyRef = db.collection('history').doc(receiptId);
    let fullDescription = selectedTender;
    if (selectedTender === 'Credit Sale') {
        fullDescription = `Credit: ${selectedRule.name} - ${assetDesc}`;
    }

    // Saved with the sale so the receipt can be printed again later
    const receiptDetails = { paymentType: selectedTender, rate: rate, received: Number(receivedVal) || 0, change: Number(changeVal) || 0 };
    if (isCredit) {
      receiptDetails.customerName = custName;
      receiptDetails.customerPhone = custPhone;
    }
    if (selectedRule) {
      receiptDetails.creditPackage = `${selectedRule.name} (${selectedRule.interestRate}% Interest)`;
      receiptDetails.cashPrice = quote.cashPrice;
      receiptDetails.creditCharges = roundMoney(quote.interest + quote.fee);
    }

    if (activeInvoice) {
      receiptDetails.invoiceId = activeInvoice.id; // voidSale makes the invoice unpaid again
      receiptDetails.invoiceNo = activeInvoice.invoiceNo;
      receiptDetails.billTo = activeInvoice.billTo;
    }

    batch.set(historyRef, {
      ...receiptDetails,
      receiptId: receiptId,
      branch: activeBranch,
      tenantId: currentUser ? currentUser.uid : null,
      processedBy: loggedInUser,
      tender: fullDescription,
      totalAmount: Math.round(totalAmount * 100) / 100, 
      cart: currentCart,
      date: saleTime
    });

    if (isCredit) {
      const debtorRef = db.collection('debtors').doc();
      const depositNum = roundMoney(Number(receivedVal) || 0);
      
      let termsToSave = { interestRate: 0, term: 0, fee: 0, graceDays: 0, frequency: "N/A" };
      let dueDate = laybyDue || new Date();

      if (selectedRule) {
          termsToSave = selectedRule;
          dueDate.setDate(dueDate.getDate() + Number(selectedRule.graceDays || 0)); 
          dueDate.setDate(dueDate.getDate() + Number(selectedRule.term || 0));
      }

      const account = {
        kind: selectedTender === 'Layby' ? 'layby' : 'credit',
        receiptId: receiptId,
        name: custName.trim(),
        phone: custPhone.trim(),
        items: cartSummary(currentCart),
        total: roundMoney(totalAmount),
        paid: depositNum,
        balance: roundMoney(totalAmount - depositNum),
        branch: activeBranch,
        tenantId: currentUser ? currentUser.uid : null,
        dateAdded: saleTime,
        terms: termsToSave,
        assetDescription: assetDesc,
        dueDate: firebase.firestore.Timestamp.fromDate(dueDate),
        status: "Active",
        createdBy: loggedInUser
      };
      if (quote) Object.assign(account, {
        cashPrice: quote.cashPrice, interest: quote.interest, fee: quote.fee,
        instalment: quote.instalment, periods: quote.periods, frequency: quote.frequency
      });
      batch.set(debtorRef, account);

      if (depositNum > 0) {
        const finRef = db.collection('finance').doc();
        batch.set(finRef, {
          date: saleTime,
          type: "Income",
          amount: depositNum,
          // voidSale finds deposits by this description: keep it as it is
          description: `Layby/Credit Deposit for Receipt ${receiptId}`,
          branch: activeBranch,
          tenantId: currentUser ? currentUser.uid : null,
          user: loggedInUser,
          tender: depositTender,
          rate: tenderRate(depositTender),
          accountId: debtorRef.id,
          receiptId: receiptId
        });
      }
    } else {
      const finRef = db.collection('finance').doc();
      batch.set(finRef, {
        date: saleTime,
        type: "Income",
        amount: Math.round(totalAmount * 100) / 100,
        description: `Sales Receipt: ${receiptId}`,
        branch: activeBranch,
        tenantId: currentUser ? currentUser.uid : null,
        user: loggedInUser,
        tender: selectedTender,
        rate: rate
      });
    }

    markQuoteSold(batch, activeBranch, receiptId, saleTime);
    markInvoicePaid(batch, receiptId, saleTime);
    const confirmedByServer = await commitOrQueue(batch, `Sale ${receiptId}`);

    lastSale = { ...receiptDetails, branch: activeBranch, receiptId: receiptId, total: totalAmount, cart: currentCart, date: new Date(), cashier: loggedInUser };
    prepareReceipt(lastSale);
    showSaleComplete(receiptId, confirmedByServer);
    finishCheckoutUI();

  } catch (error) {
    alert("Checkout failed: " + error.message);
    if(checkoutBtn) {
        checkoutBtn.innerText = "Complete Sale";
        checkoutBtn.disabled = false;
    }
  }
}

function finishCheckoutUI() {
  currentCart = [];
  activeQuote = null;
  activeInvoice = null;
  if(document.getElementById('amountReceived')) document.getElementById('amountReceived').value = ''; 
  if(document.getElementById('customerName')) document.getElementById('customerName').value = '';
  if(document.getElementById('customerPhone')) document.getElementById('customerPhone').value = '';
  if(document.getElementById('tenderType')) document.getElementById('tenderType').value = 'Cash (USD)';
  if(document.getElementById('creditRuleSelect')) document.getElementById('creditRuleSelect').value = '';
  if(document.getElementById('creditDescription')) document.getElementById('creditDescription').value = '';
  document.getElementById('laybyDueDate').value = '';
  document.getElementById('depositTender').value = 'Cash (USD)';
  
  toggleLaybyUI(); 
  updateCartUI();
  
  const checkoutBtn = document.getElementById('checkoutBtn');
  if(checkoutBtn) {
      checkoutBtn.innerText = "Complete Sale";
      checkoutBtn.disabled = false;
  }
}

// ⚡ The sale is already saved by now. This only asks whether to print the receipt.
// Must run before finishCheckoutUI(), which clears the total and change it shows.
function showSaleComplete(receiptId, confirmedByServer) {
  document.getElementById('saleCompleteOffline').style.display = confirmedByServer ? 'none' : 'block';
  document.getElementById('saleCompleteReceiptId').textContent = receiptId;
  document.getElementById('saleCompleteTotal').textContent = document.getElementById('receipt-total-amount').textContent;
  document.getElementById('saleCompleteChangeLabel').textContent = document.getElementById('changeLabel').textContent.replace(':', '');
  document.getElementById('saleCompleteChange').textContent =
    document.getElementById('changeCurrencySymbol').textContent + document.getElementById('changeDueAmount').textContent;
  document.getElementById('saleCompleteModal').style.display = 'flex';
  document.getElementById('printReceiptBtn').focus();
}

// print: true for the till receipt, 'invoice' for an A4 invoice, false for nothing
function closeSaleComplete(print) {
  document.getElementById('saleCompleteModal').style.display = 'none';
  if (print === 'invoice') printSaleInvoice(lastSale);
  else if (print) printPreparedReceipt();
  loadProducts(); // Refresh stock levels ready for the next customer
}

// Fills in the hidden receipt; printing happens only if the cashier asks for it.
// received and change may be missing on sales made before they were saved.
function prepareReceipt(sale) {
  const set = (id, text) => { document.getElementById(id).textContent = text; };
  const sym = globalBaseSymbol || '$';
  set('receipt-branch', sale.branch);
  set('receipt-note', sale.note || '');
  set('receipt-date', sale.date ? sale.date.toLocaleString() : 'Unknown');
  set('receipt-id', sale.receiptId);
  set('receipt-cashier', sale.cashier);
  set('receipt-tender', sale.paymentType);
  set('receipt-total-amount', sym + Number(sale.total).toFixed(2));

  document.getElementById('receipt-items').innerHTML = sale.cart.map(item => `
    <tr>
      <td style="text-align: left;">${escapeHtml(item.name)}</td>
      <td style="text-align: center;">${escapeHtml(qtyText(item.quantity, item.unit))}</td>
      <td style="text-align: right;">${sym}${lineTotal(item).toFixed(2)}</td>
    </tr>`).join('');

  const isCredit = sale.paymentType === 'Layby' || sale.paymentType === 'Credit Sale';
  // Sales made before the rate was saved with them used a local rate for all three
  const localRate = TENDER_RATES[sale.paymentType] && sale.rate !== 1;
  const paidIn = localRate ? "ZiG " : sym;

  const lines = [];
  if (sale.invoiceNo) lines.push(`Invoice: ${escapeHtml(sale.invoiceNo)}`);
  if (sale.customerName) lines.push(`Customer: ${escapeHtml(sale.customerName)} (${escapeHtml(sale.customerPhone)})`);
  if (sale.creditPackage) lines.push(`Package: ${escapeHtml(sale.creditPackage)}`);
  if (sale.creditCharges) lines.push(`Cash price ${sym}${Number(sale.cashPrice).toFixed(2)} + credit charges ${sym}${Number(sale.creditCharges).toFixed(2)}`);
  if (sale.received !== undefined) {
    lines.push(`${isCredit ? 'Deposit Paid' : 'Tendered'}: ${paidIn}${Number(sale.received).toFixed(2)}`);
    lines.push(isCredit
      ? `<b>BALANCE DUE AT SALE: ${sym}${Number(sale.change).toFixed(2)}</b>`
      : `Change: ${paidIn}${Number(sale.change).toFixed(2)}`);
  }

  document.querySelector('#print-receipt .receipt-footer').innerHTML = `
    <div style="text-align: right; font-size: 12px; margin-top: 5px; margin-bottom: 15px; font-family: 'Courier New', Courier, monospace;">
      ${lines.join('<br>')}
    </div>
    <p style="font-weight: bold; margin-bottom: 5px;">Thank you for your business!</p>
    <p>Returns accepted within 7 days.<br>Original receipt required.</p>
    <p style="margin-top: 10px; color: gray;">Powered by Steady Core POS — Steady Core PBC</p>
  `;
}

function printPreparedReceipt() {
  document.body.classList.add('printing-receipt');
  window.print();
  document.body.classList.remove('printing-receipt');
}

// ==========================================
// HISTORY & VOIDING (FIREBASE)
// ==========================================
let historySales = []; // the sales loaded for the chosen dates
let historyLoadId = 0; // so a slow, older load can't overwrite a newer one

function canVoidSales() {
  return currentUserRole === "Admin" || currentUserRole === "Manager";
}

// A date as the YYYY-MM-DD a date box needs, in local time
function toDateInput(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// Quick ranges: (0, 0) is today, (1, 1) is yesterday, (6, 0) is the last 7 days
function setHistoryRange(daysBackStart, daysBackEnd) {
  setDateRange('history', daysBackStart, daysBackEnd);
  fetchHistory();
}

function daysAgo(days) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return toDateInput(date);
}

function setDateRange(prefix, daysBackStart, daysBackEnd) {
  document.getElementById(prefix + 'StartDate').value = daysAgo(daysBackStart);
  document.getElementById(prefix + 'EndDate').value = daysAgo(daysBackEnd);
}

// Highlights the quick range button that matches the chosen dates
function markDateRange(prefix, buttonsId) {
  const start = document.getElementById(prefix + 'StartDate').value;
  const end = document.getElementById(prefix + 'EndDate').value;
  document.querySelectorAll(`#${buttonsId} button`).forEach(btn => {
    if (!btn.dataset.range) return; // e.g. "This month": highlighted by its own screen
    const [from, to] = btn.dataset.range.split(',').map(daysAgo);
    btn.setAttribute('aria-pressed', from === start && to === end);
  });
}

async function fetchHistory() {
  const loadId = ++historyLoadId;
  const activeBranch = document.getElementById('activeBranch').value;
  const startStr = document.getElementById('historyStartDate').value;
  const endStr = document.getElementById('historyEndDate').value;
  historySales = [];
  showLoadError('historyError', null);
  document.getElementById('historyTotals').style.display = 'none';
  document.getElementById('historyTableBody').innerHTML = '<tr><td class="inv-empty">Loading sales...</td></tr>';

  try {
    let queryRef = db.collection('history').where('tenantId', '==', currentTenantId()).orderBy('date', 'desc');
    if (startStr) queryRef = queryRef.where('date', '>=', new Date(startStr + 'T00:00:00'));
    if (endStr) queryRef = queryRef.where('date', '<=', new Date(endStr + 'T23:59:59.999'));
    const snapshot = await queryRef.get();
    if (loadId !== historyLoadId) return;

    snapshot.forEach(doc => {
      const sale = { id: doc.id, ...doc.data({ serverTimestamps: 'estimate' }) };
      // Filtered here rather than in the query, so every branch shares one Firestore index with the dashboard
      if (activeBranch !== "HQ" && sale.branch !== activeBranch) return;
      if (currentUserRole === "Cashier" && sale.processedBy !== loggedInUser) return;
      sale.cart = sale.cart || [];
      // Sales made before paymentType was saved only have the tender text
      sale.paymentType = sale.paymentType || (String(sale.tender).startsWith('Credit:') ? 'Credit Sale' : sale.tender);
      historySales.push(sale);
    });
    renderHistory();
  } catch (error) {
    if (loadId !== historyLoadId) return;
    document.getElementById('historyTableBody').innerHTML = '<tr><td class="inv-empty">Nothing to show.</td></tr>';
    showLoadError('historyError', error);
  }
}

function getFilteredHistory() {
  const searchTxt = document.getElementById('historySearch').value.trim().toLowerCase();
  return historySales.filter(sale =>
    [sale.receiptId, sale.invoiceNo, sale.processedBy, sale.tender, sale.customerName, sale.customerPhone, ...sale.cart.map(i => i.name)]
      .some(text => String(text || '').toLowerCase().includes(searchTxt)));
}

function renderHistory() {
  const sales = getFilteredHistory();
  const sym = globalBaseSymbol || '$';
  const money = amount => sym + Number(amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const isHQ = document.getElementById('activeBranch').value === "HQ";

  markDateRange('history', 'historyRanges');

  // Each column: heading, style, cell contents. The heading doubles as the label on phone cards.
  const columns = [
    { head: 'Sale', cls: 'inv-item', cell: s => `<strong>${s.date ? escapeHtml(s.date.toDate().toLocaleString()) : 'Unknown date'}</strong><small>${escapeHtml(s.receiptId)}</small>` },
    { head: 'Items', cls: 'hist-items', cell: s => s.cart.map(i => `${escapeHtml(qtyText(i.quantity, i.unit))}${isMeasured(i.unit) ? '' : 'x'} ${escapeHtml(i.name)}`).join('<br>') }
  ];
  if (isHQ) columns.push({ head: 'Branch', cls: '', cell: s => escapeHtml(branchLabel(s.branch)) });
  columns.push(
    { head: 'Payment', cls: '', cell: s => `${escapeHtml(s.tender)}${s.customerName ? `<small>${escapeHtml(s.customerName)} ${escapeHtml(s.customerPhone)}</small>` : ''}` },
    { head: 'Cashier', cls: '', cell: s => escapeHtml(s.processedBy) },
    { head: 'Total', cls: 'inv-num hist-total', cell: s => `<strong>${money(s.totalAmount)}</strong>` },
    { head: 'Actions', cls: 'inv-actions no-print', cell: s => `
      <button type="button" onclick="reprintReceipt('${escapeHtml(s.id)}')">Receipt</button>
      ${planAllowsView('invoices') ? `<button type="button" onclick="printHistoryInvoice('${escapeHtml(s.id)}')">Invoice</button>` : ''}
      ${canVoidSales() && !s.voided ? `<button type="button" class="inv-delete" onclick="openVoidModal('${escapeHtml(s.id)}')">Void</button>` : ''}` }
  );

  document.querySelector('#view-history thead').innerHTML =
    `<tr>${columns.map(c => `<th class="${c.cls}">${c.head}</th>`).join('')}</tr>`;

  const voidNote = s => s.voided ? `<div class="void-note"><b>VOIDED</b> by ${escapeHtml(s.voidedBy)}, ${escapeHtml(s.voidedAt.toDate().toLocaleString())}: ${escapeHtml(s.voidReason)}</div>` : '';
  const emptyText = historySales.length === 0 ? 'No sales for these dates.' : 'No sales match your search.';
  document.getElementById('historyTableBody').innerHTML = sales.map(sale =>
    `<tr class="${sale.voided ? 'voided' : ''}">${columns.map((c, n) => `<td class="${c.cls}" data-label="${c.head}">${c.cell(sale)}${n === 0 ? voidNote(sale) : ''}</td>`).join('')}</tr>`
  ).join('') || `<tr><td class="inv-empty" colspan="${columns.length}">${emptyText}</td></tr>`;

  // Totals leave out voided sales, and are hidden from cashiers
  const valid = sales.filter(s => !s.voided);
  const byPayment = {};
  valid.forEach(s => { byPayment[s.paymentType] = (byPayment[s.paymentType] || 0) + Number(s.totalAmount); });
  document.getElementById('historyTotals').style.display = currentUserRole === "Cashier" ? 'none' : '';
  document.getElementById('hist-count').textContent = valid.length + (sales.length > valid.length ? ` (+${sales.length - valid.length} voided)` : '');
  document.getElementById('hist-revenue').textContent = money(valid.reduce((sum, s) => sum + Number(s.totalAmount), 0));
  document.getElementById('hist-payments').innerHTML = Object.entries(byPayment).map(([type, total]) => `<div>${escapeHtml(type)}: ${money(total)}</div>`).join('') || '-';
}

function printAuditReport() {
  const start = document.getElementById('historyStartDate').value || 'the beginning';
  const end = document.getElementById('historyEndDate').value || 'now';
  let summary = `Branch: ${branchLabel(document.getElementById('activeBranch').value)} · ${start} to ${end}`;
  if (currentUserRole !== "Cashier") {
    summary += ` · Sales: ${document.getElementById('hist-count').textContent} · Revenue: ${document.getElementById('hist-revenue').textContent}`;
  }
  document.getElementById('audit-print-meta').textContent = `${summary} · Printed ${new Date().toLocaleString()} by ${loggedInUser}`;
  document.body.classList.add('printing-audit');
  window.print();
  document.body.classList.remove('printing-audit');
}

function reprintReceipt(saleId) {
  const sale = historySales.find(s => s.id === saleId);
  if (!sale) return;
  prepareReceipt({
    ...sale,
    total: sale.totalAmount,
    date: sale.date ? sale.date.toDate() : null,
    cashier: sale.processedBy,
    note: sale.voided ? "VOIDED - NOT VALID" : "REPRINT"
  });
  printPreparedReceipt();
}

// --- Voiding a sale ---
let voidingSale = null;

function openVoidModal(saleId) {
  if (!canVoidSales()) return;
  voidingSale = historySales.find(s => s.id === saleId && !s.voided);
  if (!voidingSale) return;
  document.getElementById('voidSaleName').textContent =
    `${voidingSale.receiptId} · ${globalBaseSymbol}${Number(voidingSale.totalAmount).toFixed(2)} · ${voidingSale.processedBy}`;
  document.getElementById('voidReason').value = '';
  document.getElementById('voidModal').style.display = 'flex';
  document.getElementById('voidReason').focus();
}

function closeVoidModal() {
  document.getElementById('voidModal').style.display = 'none';
}

async function confirmVoid() {
  if (!canVoidSales()) return;
  const reason = document.getElementById('voidReason').value.trim();
  if (!reason) return alert("Enter the reason for voiding this sale.");
  if (!navigator.onLine) return alert("Voiding needs an internet connection, so the same sale can't be voided twice.");

  const btn = document.getElementById('confirmVoidBtn');
  btn.disabled = true;
  btn.textContent = "Voiding...";
  try {
    const missing = await voidSale(voidingSale, reason);
    closeVoidModal();
    if (missing.length) alert(`Sale voided. These products have since been deleted, so their stock was not returned: ${missing.join(', ')}`);
    fetchHistory();
    refreshProductLists();
  } catch (error) {
    alert("The sale was not voided: " + error.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Void Sale";
  }
}

// Undoes a sale: returns the stock, takes the money back out of Finance, cancels the debt,
// and marks the sale as voided. It all happens together, or not at all.
// Returns the names of any products that no longer exist.
async function voidSale(sale, reason) {
  const tenantId = currentTenantId();
  const findFinance = description => db.collection('finance').where('tenantId', '==', tenantId).where('description', '==', description).get();
  const [paidInFull, deposits, debts] = await Promise.all([
    findFinance(`Sales Receipt: ${sale.receiptId}`),
    findFinance(`Layby/Credit Deposit for Receipt ${sale.receiptId}`),
    db.collection('debtors').where('tenantId', '==', tenantId).where('receiptId', '==', sale.receiptId).get()
  ]);
  const payments = [...paidInFull.docs, ...deposits.docs].map(doc => doc.data());
  const depositTotal = deposits.docs.reduce((sum, doc) => sum + Number(doc.data().amount), 0);

  // The same product can only be in the cart once, but add up quantities to be safe
  const quantities = {};
  sale.cart.forEach(item => { quantities[item.sku] = (quantities[item.sku] || 0) + Number(item.quantity); });
  const saleRef = db.collection('history').doc(sale.id);
  const invoiceRef = sale.invoiceId ? db.collection('invoices').doc(sale.invoiceId) : null;
  const productRefs = Object.keys(quantities).map(sku => db.collection('products').doc(sku));

  return db.runTransaction(async tx => {
    // Firestore needs every read to come before the first write
    const saleSnap = await tx.get(saleRef);
    const debtSnaps = await Promise.all(debts.docs.map(doc => tx.get(doc.ref)));
    const productSnaps = await Promise.all(productRefs.map(ref => tx.get(ref)));

    const invoiceSnap = invoiceRef ? await tx.get(invoiceRef) : null;

    if (!saleSnap.exists) throw new Error("It hasn't finished uploading yet. Try again in a minute.");
    if (saleSnap.data().voided) throw new Error("It has already been voided.");
    debtSnaps.forEach(snap => {
      const debt = snap.data();
      const paidSince = Number(debt.paid) - depositTotal;
      if (paidSince > 0.005) {
        throw new Error(`${debt.name} has paid ${globalBaseSymbol}${paidSince.toFixed(2)} since the sale. Settle that with them first.`);
      }
    });

    const missing = [];
    productSnaps.forEach((snap, n) => {
      const sku = Object.keys(quantities)[n];
      const name = sale.cart.find(item => item.sku === sku).name;
      if (!snap.exists) return missing.push(name);
      tx.update(productRefs[n], { stock: firebase.firestore.FieldValue.increment(quantities[sku]) });
      logStockChange(tx, "Voided sale", sku, name, sale.branch, quantities[sku]);
    });

    // A matching minus entry, under the same cashier and payment type, so their shift report balances
    payments.forEach(payment => tx.set(db.collection('finance').doc(), {
      date: firebase.firestore.FieldValue.serverTimestamp(),
      type: "Income",
      amount: -Number(payment.amount),
      description: `VOIDED by ${loggedInUser}: ${payment.description}`,
      branch: payment.branch,
      tenantId: tenantId,
      user: payment.user,
      tender: payment.tender,
      ...(payment.rate ? { rate: payment.rate } : {}) // older sales didn't save one
    }));

    debtSnaps.forEach(snap => tx.update(snap.ref, { balance: 0, status: "Voided" }));
    // The invoice this sale paid is owed again
    if (invoiceSnap && invoiceSnap.exists && invoiceSnap.data().receiptId === sale.receiptId) {
      tx.update(invoiceRef, { status: 'Unpaid', receiptId: null, paidAt: null, paidTo: null });
      if (invoiceSnap.data().quoteId) tx.update(db.collection('quotes').doc(invoiceSnap.data().quoteId), { status: 'Invoiced', receiptId: null });
    }
    tx.update(saleRef, {
      voided: true,
      voidedBy: loggedInUser,
      voidedAt: firebase.firestore.FieldValue.serverTimestamp(),
      voidReason: reason
    });
    return missing;
  });
}

// ==========================================
// LAYBYS & DEBTORS (customer accounts)
// ==========================================
// Both are kept in the `debtors` collection, one record per layby or credit sale:
//   kind 'layby'  — the goods stay in the shop until paid in full, then the customer collects them
//   kind 'credit' — the customer takes the goods now on a credit package and pays it off
// status: Active (still owing) · Paid (layby paid in full, not collected yet) · Collected ·
//         Settled (credit paid off) · Cancelled (layby cancelled) · Voided (the sale was voided)
// Every payment is a Finance entry carrying the account's id (accountId), so each account's
// payments can be listed. Records made before `kind` existed are told apart by the credit item description.

const ACCOUNT_OPEN = ['Active', 'Paid'];
const ACCOUNT_CLOSED = ['Collected', 'Settled', 'Cancelled', 'Voided'];
const ACCOUNT_LABELS = {
  layby: { Active: 'Paying', Paid: 'Paid — ready to collect', Collected: 'Collected', Cancelled: 'Cancelled', Voided: 'Voided' },
  credit: { Active: 'Owing', Settled: 'Paid off', Voided: 'Voided' }
};
const accountLists = { layby: [], credit: [] };
const accountFilters = { layby: 'open', credit: 'open' };
const accountLoadIds = { layby: 0, credit: 0 };
let paymentTarget = null; // the account being paid

function accountKind(d) {
  return d.kind || (d.assetDescription ? 'credit' : 'layby');
}

// Older records stayed "Active" after they were paid off
function accountState(d) {
  if (d.status === 'Active' && Number(d.balance) <= 0.005) return accountKind(d) === 'layby' ? 'Paid' : 'Settled';
  return d.status || 'Active';
}

function accountDate(value) {
  if (!value) return null;
  return value.toDate ? value.toDate() : new Date(value);
}

function shortDate(value) {
  const d = accountDate(value);
  return d ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
}

function isAccountOverdue(d) {
  const due = accountDate(d.dueDate);
  return accountState(d) === 'Active' && !!due && due.getTime() < Date.now();
}

function accountBodyId(kind) {
  return kind === 'layby' ? 'laybyTableBody' : 'creditTableBody';
}

async function loadAccounts(kind) {
  const loadId = ++accountLoadIds[kind];
  const errorId = kind === 'layby' ? 'laybyError' : 'creditError';
  showLoadError(errorId, null);
  document.getElementById(accountBodyId(kind)).innerHTML = '<tr><td class="inv-empty" colspan="8">Loading...</td></tr>';
  try {
    // Closed accounts are only fetched when asked for, so the list stays quick as the years go by
    const statuses = accountFilters[kind] === 'closed' ? ACCOUNT_OPEN.concat(ACCOUNT_CLOSED) : ACCOUNT_OPEN;
    const snap = await db.collection('debtors')
      .where('tenantId', '==', currentTenantId())
      .where('status', 'in', statuses).get();
    if (loadId !== accountLoadIds[kind]) return;
    const branch = document.getElementById('activeBranch').value;
    accountLists[kind] = snap.docs
      .map(doc => Object.assign({ id: doc.id }, doc.data({ serverTimestamps: 'estimate' })))
      .filter(d => accountKind(d) === kind && (branch === 'HQ' || d.branch === branch));
    renderAccounts(kind);
  } catch (error) {
    if (loadId !== accountLoadIds[kind]) return;
    document.getElementById(accountBodyId(kind)).innerHTML = '<tr><td class="inv-empty" colspan="8">Nothing to show.</td></tr>';
    showLoadError(errorId, error);
  }
}

function setAccountFilter(kind, filter) {
  const wasClosed = accountFilters[kind] === 'closed';
  accountFilters[kind] = filter;
  document.querySelectorAll(`#${kind}Filters button`).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.filter === filter)));
  // Switching to or from closed accounts needs a different set from the database
  if (wasClosed !== (filter === 'closed')) loadAccounts(kind);
  else renderAccounts(kind);
}

function renderAccounts(kind) {
  const all = accountLists[kind];
  const open = all.filter(d => accountState(d) === 'Active');
  const sum = list => list.reduce((total, d) => total + (Number(d.balance) || 0), 0);
  const overdue = open.filter(isAccountOverdue);
  const set = (id, text) => { document.getElementById(id).textContent = text; };

  set(kind + '-owed', moneyText(sum(open)));
  set(kind + '-count', open.length);
  set(kind + '-overdue', `${overdue.length} · ${moneyText(sum(overdue))}`);
  if (kind === 'layby') set('layby-ready', all.filter(d => accountState(d) === 'Paid').length);

  const filter = accountFilters[kind];
  const search = document.getElementById(kind + 'Search').value.trim().toLowerCase();
  const rows = all
    .filter(d => {
      const state = accountState(d);
      if (filter === 'open') return state === 'Active' || state === 'Paid';
      if (filter === 'ready') return state === 'Paid';
      if (filter === 'overdue') return isAccountOverdue(d);
      return ACCOUNT_CLOSED.includes(state);
    })
    .filter(d => !search || [d.name, d.phone, d.receiptId, d.items, d.assetDescription]
      .some(text => String(text || '').toLowerCase().includes(search)))
    // Overdue first, then the soonest due
    .sort((a, b) => (isAccountOverdue(b) - isAccountOverdue(a)) || ((accountDate(a.dueDate) || 0) - (accountDate(b.dueDate) || 0)));

  const body = document.getElementById(accountBodyId(kind));
  if (!rows.length) {
    const empty = all.length ? 'Nothing matches.' : (kind === 'layby' ? 'No laybys here.' : 'No debtors here.');
    body.innerHTML = `<tr><td class="inv-empty" colspan="8">${empty}</td></tr>`;
    return;
  }
  body.innerHTML = rows.map(d => accountRow(kind, d)).join('');
}

function accountRow(kind, d) {
  const id = escapeHtml(d.id);
  const state = accountState(d);
  const late = isAccountOverdue(d);
  const customer = `<strong>${escapeHtml(d.name)}</strong><small>${escapeHtml(d.phone)}</small>` +
    `<small>${escapeHtml(d.receiptId)} · ${shortDate(d.dateAdded)}${d.branch ? ' · ' + escapeHtml(branchLabel(d.branch)) : ''}</small>`;

  let what;
  if (kind === 'layby') {
    what = escapeHtml(d.items || 'See the sale receipt');
  } else {
    const terms = d.terms || {};
    const plan = d.instalment ? `${moneyText(d.instalment)} ${escapeHtml(String(d.frequency || '').toLowerCase())} × ${d.periods}` : '';
    what = `<strong>${escapeHtml(d.assetDescription || d.items || '')}</strong>` +
      (terms.name ? `<small>${escapeHtml(terms.name)}${terms.interestRate ? ` · ${escapeHtml(terms.interestRate)}% interest` : ''}</small>` : '') +
      (plan ? `<small>${plan}</small>` : '');
  }

  const actions = [];
  if (state === 'Active') actions.push(`<button type="button" class="inv-restock" onclick="openPaymentModal('${kind}', '${id}')">Pay</button>`);
  if (kind === 'layby' && state === 'Paid') actions.push(`<button type="button" class="inv-restock" onclick="markLaybyCollected('${id}')">Collected</button>`);
  actions.push(`<button type="button" onclick="openAccountHistory('${kind}', '${id}')">Payments</button>`);
  if (kind === 'layby' && (state === 'Active' || state === 'Paid') && canVoidSales()) {
    actions.push(`<button type="button" class="inv-delete" onclick="openCancelLayby('${id}')">Cancel</button>`);
  }

  const status = ACCOUNT_LABELS[kind][state] || state;
  return `<tr>
    <td class="inv-item" data-label="Customer">${customer}</td>
    <td data-label="${kind === 'layby' ? 'Items' : 'Item &amp; package'}">${what}</td>
    <td class="inv-num" data-label="${kind === 'layby' ? 'Price' : 'Total due'}">${moneyText(d.total)}</td>
    <td class="inv-num" data-label="Paid">${moneyText(d.paid)}</td>
    <td class="inv-num" data-label="Balance"><strong class="${Number(d.balance) > 0.005 ? 'money-out' : ''}">${moneyText(d.balance)}</strong></td>
    <td data-label="${kind === 'layby' ? 'Pay by' : 'Due'}" class="${late ? 'money-out' : ''}">${shortDate(d.dueDate)}</td>
    <td data-label="Status">${late ? '<strong class="money-out">Overdue</strong>' : escapeHtml(status)}</td>
    <td class="inv-actions no-print" data-label="Actions">${actions.join(' ')}</td>
  </tr>`;
}

function findAccount(kind, id) {
  return accountLists[kind].find(d => d.id === id);
}

// --- Taking a payment ---
function openPaymentModal(kind, id) {
  const d = findAccount(kind, id);
  if (!d) return;
  paymentTarget = { kind, id };
  document.getElementById('paymentTitle').textContent = kind === 'layby' ? 'Layby payment' : 'Credit account payment';
  document.getElementById('paymentModalCustomer').textContent = `${d.name} · ${d.receiptId} · Balance ${moneyText(d.balance)}`;
  document.getElementById('payAmountLabel').textContent = `Amount (${globalBaseSymbol})`;
  document.getElementById('payTenderType').value = CASH_USD;
  document.getElementById('payAmount').value = kind === 'credit' && d.instalment ? Math.min(d.instalment, d.balance).toFixed(2) : '';
  updatePaymentPreview();
  document.getElementById('paymentModal').style.display = 'flex';
  document.getElementById('payAmount').focus();
}

function closePaymentModal() {
  document.getElementById('paymentModal').style.display = 'none';
}

function updatePaymentPreview() {
  if (!paymentTarget) return;
  const d = findAccount(paymentTarget.kind, paymentTarget.id);
  const amount = Number(document.getElementById('payAmount').value) || 0;
  const tender = document.getElementById('payTenderType').value;
  const rate = tenderRate(tender);
  const parts = [];
  if (amount > 0 && rate !== 1) parts.push(`Collect ${(amount * rate).toFixed(2)} in ${tender}.`);
  if (d && amount > Number(d.balance) + 0.005) parts.push(`That is more than the balance of ${moneyText(d.balance)}.`);
  else if (d && amount > 0) parts.push(`Balance after this payment: ${moneyText(Number(d.balance) - amount)}.`);
  document.getElementById('payPreview').textContent = parts.join(' ');
}

async function submitAccountPayment() {
  const target = paymentTarget;
  const d = target && findAccount(target.kind, target.id);
  if (!d) return;
  const amount = roundMoney(Number(document.getElementById('payAmount').value) || 0);
  const tender = document.getElementById('payTenderType').value;
  if (amount <= 0) return alert("Enter the amount the customer is paying.");
  if (amount > Number(d.balance) + 0.005) return alert(`That is more than the balance of ${moneyText(d.balance)}. Take ${moneyText(d.balance)} at most.`);

  const btn = document.getElementById('savePaymentBtn');
  btn.disabled = true;
  btn.textContent = 'Saving...';
  try {
    const before = Number(d.balance);
    const after = roundMoney(before - amount);
    const batch = db.batch();
    const update = {
      paid: firebase.firestore.FieldValue.increment(amount),
      balance: firebase.firestore.FieldValue.increment(-amount),
      lastPaymentAt: timeNow()
    };
    if (after <= 0.005) update.status = target.kind === 'layby' ? 'Paid' : 'Settled';
    batch.update(db.collection('debtors').doc(d.id), update);
    // Recorded at the branch that owns the account, so that branch's till balances
    batch.set(db.collection('finance').doc(), {
      date: timeNow(),
      type: "Income",
      amount: amount,
      description: `${target.kind === 'layby' ? 'Layby' : 'Credit'} payment: ${d.name} (${d.receiptId})`,
      branch: d.branch,
      tenantId: currentTenantId(),
      user: loggedInUser,
      tender: tender,
      rate: tenderRate(tender),
      accountId: d.id,
      receiptId: d.receiptId
    });
    const confirmed = await commitOrQueue(batch, `Payment from ${d.name}`);

    d.paid = roundMoney(Number(d.paid) + amount);
    d.balance = after;
    if (update.status) d.status = update.status;
    closePaymentModal();
    renderAccounts(target.kind);

    let message = `Payment of ${moneyText(amount)} saved. Balance now ${moneyText(after)}.`;
    if (update.status === 'Paid') message += "\n\nThe layby is paid in full: the customer can collect the goods.";
    if (update.status === 'Settled') message += "\n\nThe account is paid off.";
    if (!confirmed) message += "\n\nNo internet right now: it will upload by itself when the connection is back.";
    if (confirm(message + "\n\nPrint a receipt for the customer?")) {
      printPaymentReceipt({
        branch: d.branch, reference: d.receiptId, tender: tender, rate: tenderRate(tender), amount: amount,
        title: target.kind === 'layby' ? 'LAYBY PAYMENT' : 'ACCOUNT PAYMENT',
        line: `Payment on ${d.receiptId}`,
        details: [
          `Customer: ${d.name} (${d.phone})`,
          d.items ? `Items: ${d.items}` : '',
          `Balance before: ${moneyText(before)}`
        ],
        bold: [
          `BALANCE NOW: ${moneyText(after)}`,
          update.status === 'Paid' ? 'PAID IN FULL — READY TO COLLECT' : '',
          update.status === 'Settled' ? 'ACCOUNT PAID OFF' : ''
        ]
      });
    }
  } catch (error) {
    alert("The payment was not saved: " + error.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Confirm Payment';
  }
}

// A slip on the receipt printer for a payment on a layby or credit account
function printPaymentReceipt(p) {
  const set = (id, text) => { document.getElementById(id).textContent = text; };
  set('receipt-branch', p.branch);
  set('receipt-note', p.title);
  set('receipt-date', new Date().toLocaleString());
  set('receipt-id', p.reference);
  set('receipt-cashier', loggedInUser);
  set('receipt-tender', p.tender);
  set('receipt-total-amount', moneyText(p.amount));
  document.getElementById('receipt-items').innerHTML =
    `<tr><td style="text-align: left;">${escapeHtml(p.line)}</td><td></td><td style="text-align: right;">${moneyText(p.amount)}</td></tr>`;
  const lines = p.details.filter(Boolean).map(escapeHtml);
  if (p.rate && p.rate !== 1) lines.push(`Paid ${(p.amount * p.rate).toFixed(2)} in ${escapeHtml(p.tender)}`);
  p.bold.filter(Boolean).forEach(line => lines.push(`<b>${escapeHtml(line)}</b>`));
  document.querySelector('#print-receipt .receipt-footer').innerHTML = `
    <div style="text-align: right; font-size: 12px; margin-top: 5px; margin-bottom: 15px; font-family: 'Courier New', Courier, monospace;">${lines.join('<br>')}</div>
    <p style="font-weight: bold; margin-bottom: 5px;">Thank you!</p>
    <p style="margin-top: 10px; color: gray;">Powered by Steady Core POS — Steady Core PBC</p>`;
  printPreparedReceipt();
}

// --- Layby collected ---
async function markLaybyCollected(id) {
  const d = findAccount('layby', id);
  if (!d) return;
  if (!confirm(`Has ${d.name} collected the goods?\n\n${d.items || d.receiptId}`)) return;
  try {
    const batch = db.batch();
    batch.update(db.collection('debtors').doc(id), { status: 'Collected', collectedAt: timeNow(), collectedBy: loggedInUser });
    await commitOrQueue(batch, `Layby ${d.receiptId} collected`);
    d.status = 'Collected';
    renderAccounts('layby');
  } catch (error) {
    alert("Could not save: " + error.message);
  }
}

// --- Cancel a layby: the stock goes back, the sale is voided, some or all of the money is refunded ---
let cancellingLaybyId = null;

function openCancelLayby(id) {
  const d = findAccount('layby', id);
  if (!d) return;
  cancellingLaybyId = id;
  document.getElementById('cancelLaybySummary').textContent = `${d.name} · ${d.receiptId} · paid so far ${moneyText(d.paid)}`;
  document.getElementById('cancelRefund').value = Number(d.paid).toFixed(2);
  document.getElementById('cancelRefundTender').value = CASH_USD;
  document.getElementById('cancelReason').value = '';
  document.getElementById('cancelLaybyModal').style.display = 'flex';
}

async function submitCancelLayby() {
  const d = findAccount('layby', cancellingLaybyId);
  if (!d) return;
  const refund = roundMoney(Number(document.getElementById('cancelRefund').value) || 0);
  const tender = document.getElementById('cancelRefundTender').value;
  const reason = document.getElementById('cancelReason').value.trim();
  if (!navigator.onLine) return alert("Cancelling a layby needs an internet connection.");
  if (refund < 0 || refund > Number(d.paid) + 0.005) return alert(`The refund must be between ${moneyText(0)} and what was paid, ${moneyText(d.paid)}.`);
  if (!reason) return alert("Give a reason for cancelling.");

  const btn = document.getElementById('cancelLaybyBtn');
  btn.disabled = true;
  btn.textContent = 'Cancelling...';
  try {
    const accountRef = db.collection('debtors').doc(d.id);
    const saleRef = db.collection('history').doc(d.receiptId);
    const missing = await db.runTransaction(async tx => {
      // Firestore needs every read to come before the first write
      const accountSnap = await tx.get(accountRef);
      const saleSnap = await tx.get(saleRef);
      if (!accountSnap.exists || !ACCOUNT_OPEN.includes(accountSnap.data().status)) throw new Error("This layby is already closed.");
      const sale = saleSnap.exists ? saleSnap.data() : null;
      const returnStock = !!sale && !sale.voided;

      const quantities = {};
      if (returnStock) (sale.cart || []).forEach(item => { quantities[item.sku] = (quantities[item.sku] || 0) + Number(item.quantity); });
      const skus = Object.keys(quantities);
      const productSnaps = await Promise.all(skus.map(sku => tx.get(db.collection('products').doc(sku))));

      const missingNames = [];
      productSnaps.forEach((snap, n) => {
        const sku = skus[n];
        const name = sale.cart.find(item => item.sku === sku).name;
        if (!snap.exists) return missingNames.push(name);
        tx.update(snap.ref, { stock: firebase.firestore.FieldValue.increment(quantities[sku]) });
        logStockChange(tx, "Layby cancelled", sku, name, d.branch, quantities[sku]);
      });

      if (returnStock) tx.update(saleRef, {
        voided: true, voidedBy: loggedInUser, voidedAt: firebase.firestore.FieldValue.serverTimestamp(),
        voidReason: `Layby cancelled: ${reason}`
      });
      tx.update(accountRef, {
        status: 'Cancelled', balance: 0, refunded: refund, cancelReason: reason,
        cancelledBy: loggedInUser, cancelledAt: firebase.firestore.FieldValue.serverTimestamp()
      });
      if (refund > 0) tx.set(db.collection('finance').doc(), {
        date: firebase.firestore.FieldValue.serverTimestamp(),
        type: "Income",
        amount: -refund, // money given back, like a voided sale
        description: `Layby refund: ${d.name} (${d.receiptId}): ${reason}`,
        branch: d.branch,
        tenantId: currentTenantId(),
        user: loggedInUser,
        tender: tender,
        rate: tenderRate(tender),
        accountId: d.id,
        receiptId: d.receiptId
      });
      return missingNames;
    });

    document.getElementById('cancelLaybyModal').style.display = 'none';
    d.status = 'Cancelled';
    d.balance = 0;
    renderAccounts('layby');
    let message = `Layby cancelled. ${refund > 0 ? `Refund ${moneyText(refund)} to ${d.name}.` : 'Nothing was refunded.'}`;
    if (missing.length) message += `\n\nThese products no longer exist, so their stock could not be put back: ${missing.join(', ')}`;
    alert(message);
  } catch (error) {
    alert("The layby was not cancelled: " + error.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Cancel Layby';
  }
}

// --- The payments made on one account: a layby, a credit account or a supplier bill ---
async function openAccountHistory(kind, id) {
  const record = kind === 'bill' ? creditorBills.find(b => b.id === id) : findAccount(kind, id);
  if (!record) return;
  const title = kind === 'bill' ? `${record.supplier}${record.reference ? ' · ' + record.reference : ''}` : `${record.name} · ${record.receiptId}`;
  document.getElementById('accountHistoryTitle').textContent = kind === 'bill' ? 'Payments to the supplier' : 'Payments received';
  document.getElementById('accountHistorySummary').textContent = `${title} · Total ${moneyText(record.total)} · Paid ${moneyText(record.paid)} · Balance ${moneyText(record.balance)}`;
  const body = document.getElementById('accountHistoryBody');
  body.innerHTML = '<tr><td class="inv-empty" colspan="4">Loading...</td></tr>';
  document.getElementById('accountHistoryModal').style.display = 'flex';

  try {
    const finance = db.collection('finance').where('tenantId', '==', currentTenantId());
    const lookups = [finance.where('accountId', '==', id).get()];
    // Deposits taken before payments were linked to their account
    if (kind !== 'bill') lookups.push(finance.where('description', '==', `Layby/Credit Deposit for Receipt ${record.receiptId}`).get());
    const snaps = await Promise.all(lookups);
    const seen = new Set();
    const entries = [];
    snaps.forEach(snap => snap.forEach(doc => {
      if (seen.has(doc.id)) return;
      seen.add(doc.id);
      entries.push(doc.data({ serverTimestamps: 'estimate' }));
    }));
    entries.sort((a, b) => (accountDate(a.date) || 0) - (accountDate(b.date) || 0));

    const rows = entries.map(e => `<tr class="${e.voided ? 'voided' : ''}">
      <td>${e.date ? escapeHtml(accountDate(e.date).toLocaleString()) : '—'}<small>${escapeHtml(e.description)}</small></td>
      <td>${escapeHtml(tenderLabel(entryTender(e)))}</td>
      <td>${escapeHtml(e.user)}</td>
      <td class="inv-num"><strong class="${Number(e.amount) < 0 ? 'money-out' : ''}">${moneyText(e.amount)}</strong></td>
    </tr>`);
    const listed = entries.filter(e => !e.voided && Number(e.amount) > 0).reduce((sum, e) => sum + Number(e.amount), 0);
    const unlisted = roundMoney(Number(record.paid) - listed);
    if (unlisted > 0.005) rows.push(`<tr><td colspan="4"><small>${moneyText(unlisted)} was paid before payments were linked to accounts, so it isn't listed here. It is in Finance.</small></td></tr>`);
    body.innerHTML = rows.join('') || '<tr><td class="inv-empty" colspan="4">No payments yet.</td></tr>';
  } catch (error) {
    body.innerHTML = `<tr><td class="inv-empty" colspan="4">Could not load the payments: ${escapeHtml(error.message)}</td></tr>`;
  }
}

function printAccounts(kind) {
  const label = kind === 'layby' ? 'Laybys' : 'Debtors';
  document.getElementById(kind + '-print-meta').textContent =
    `${label} · Branch: ${branchLabel(document.getElementById('activeBranch').value)} · Still owed: ${document.getElementById(kind + '-owed').textContent} · Printed ${new Date().toLocaleString()} by ${loggedInUser}`;
  document.body.classList.add('printing-audit');
  window.print();
  document.body.classList.remove('printing-audit');
}

// ==========================================
// CREDITORS (supplier bills the shop still has to pay)
// ==========================================
// The `creditors` collection holds one record per supplier bill: supplier, reference, category
// (Stock or Expense), total, paid, balance, due date, branch and status (Active / Paid / Cancelled).
// Paying a bill adds a Finance entry carrying the bill's id (accountId): a stock purchase for stock
// bills, an expense for running costs, so the till and Profit & Loss count it like any other payment.

let creditorBills = [];
let creditorFilter = 'open';
let creditorLoadId = 0;
let payingBillId = null;

async function loadCreditors() {
  if (!canManageStock()) return;
  const loadId = ++creditorLoadId;
  showLoadError('creditorError', null);
  document.getElementById('creditorTableBody').innerHTML = '<tr><td class="inv-empty" colspan="8">Loading bills...</td></tr>';
  try {
    const statuses = creditorFilter === 'closed' ? ['Active', 'Paid', 'Cancelled'] : ['Active'];
    const snap = await db.collection('creditors')
      .where('tenantId', '==', currentTenantId())
      .where('status', 'in', statuses).get();
    if (loadId !== creditorLoadId) return;
    const branch = document.getElementById('activeBranch').value;
    creditorBills = snap.docs
      .map(doc => Object.assign({ id: doc.id }, doc.data({ serverTimestamps: 'estimate' })))
      .filter(b => branch === 'HQ' || b.branch === branch);
    renderCreditors();
  } catch (error) {
    if (loadId !== creditorLoadId) return;
    document.getElementById('creditorTableBody').innerHTML = '<tr><td class="inv-empty" colspan="8">Nothing to show.</td></tr>';
    showLoadError('creditorError', error);
  }
}

function setCreditorFilter(filter) {
  const wasClosed = creditorFilter === 'closed';
  creditorFilter = filter;
  document.querySelectorAll('#creditorFilters button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.filter === filter)));
  if (wasClosed !== (filter === 'closed')) loadCreditors();
  else renderCreditors();
}

function isBillOverdue(b) {
  const due = accountDate(b.dueDate);
  return b.status === 'Active' && !!due && due.getTime() < Date.now();
}

function renderCreditors() {
  const open = creditorBills.filter(b => b.status === 'Active');
  const sum = list => list.reduce((total, b) => total + (Number(b.balance) || 0), 0);
  const overdue = open.filter(isBillOverdue);
  document.getElementById('creditor-owed').textContent = moneyText(sum(open));
  document.getElementById('creditor-count').textContent = open.length;
  document.getElementById('creditor-overdue').textContent = `${overdue.length} · ${moneyText(sum(overdue))}`;

  // The suppliers owed the most
  const bySupplier = {};
  open.forEach(b => { bySupplier[b.supplier] = (bySupplier[b.supplier] || 0) + Number(b.balance); });
  document.getElementById('creditor-by-supplier').innerHTML = Object.entries(bySupplier)
    .sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([name, total]) => `<div>${escapeHtml(name)}: ${moneyText(total)}</div>`).join('');

  // Suppliers already used, offered when typing a new bill
  document.getElementById('supplierNames').innerHTML = [...new Set(creditorBills.map(b => b.supplier))]
    .map(name => `<option value="${escapeHtml(name)}"></option>`).join('');

  const search = document.getElementById('creditorSearch').value.trim().toLowerCase();
  const rows = creditorBills
    .filter(b => creditorFilter === 'open' ? b.status === 'Active'
      : creditorFilter === 'overdue' ? isBillOverdue(b) : b.status !== 'Active')
    .filter(b => !search || [b.supplier, b.phone, b.reference, b.description, b.category]
      .some(text => String(text || '').toLowerCase().includes(search)))
    .sort((a, b) => (isBillOverdue(b) - isBillOverdue(a)) || ((accountDate(a.dueDate) || 0) - (accountDate(b.dueDate) || 0)));

  const body = document.getElementById('creditorTableBody');
  if (!rows.length) {
    body.innerHTML = `<tr><td class="inv-empty" colspan="8">${creditorBills.length ? 'Nothing matches.' : 'No supplier bills here. Add one when you buy on credit.'}</td></tr>`;
    return;
  }
  body.innerHTML = rows.map(b => {
    const id = escapeHtml(b.id);
    const late = isBillOverdue(b);
    const actions = [];
    if (b.status === 'Active') {
      actions.push(`<button type="button" class="inv-restock" onclick="openPayBill('${id}')">Pay</button>`);
      actions.push(`<button type="button" onclick="openBillModal('${id}')">Edit</button>`);
    }
    actions.push(`<button type="button" onclick="openAccountHistory('bill', '${id}')">Payments</button>`);
    if (b.status === 'Active' && Number(b.paid) <= 0.005 && canVoidSales()) {
      actions.push(`<button type="button" class="inv-delete" onclick="cancelBill('${id}')">Cancel</button>`);
    }
    return `<tr>
      <td class="inv-item" data-label="Supplier"><strong>${escapeHtml(b.supplier)}</strong><small>${escapeHtml(b.phone || '')}</small><small>${escapeHtml(branchLabel(b.branch))}</small></td>
      <td data-label="Bill"><strong>${escapeHtml(b.reference || 'No reference')}</strong><small>${escapeHtml(b.description || '')}</small><small>${b.category === 'Stock' ? 'Stock' : 'Running cost'} · ${shortDate(b.billDate)}</small></td>
      <td class="inv-num" data-label="Amount">${moneyText(b.total)}</td>
      <td class="inv-num" data-label="Paid">${moneyText(b.paid)}</td>
      <td class="inv-num" data-label="Balance"><strong class="${Number(b.balance) > 0.005 ? 'money-out' : ''}">${moneyText(b.balance)}</strong></td>
      <td data-label="Due" class="${late ? 'money-out' : ''}">${shortDate(b.dueDate)}</td>
      <td data-label="Status">${late ? '<strong class="money-out">Overdue</strong>' : escapeHtml(b.status === 'Active' ? 'Unpaid' : b.status)}</td>
      <td class="inv-actions no-print" data-label="Actions">${actions.join(' ')}</td>
    </tr>`;
  }).join('');
}

function fillBranchSelect(selectId, selected) {
  const select = document.getElementById(selectId);
  select.innerHTML = allBranches.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name === 'HQ' ? 'Main (head office)' : name)}</option>`).join('');
  select.value = selected && allBranches.includes(selected) ? selected : allBranches[0];
}

function openBillModal(id) {
  const bill = id ? creditorBills.find(b => b.id === id) : null;
  const set = (field, value) => { document.getElementById(field).value = value; };
  document.getElementById('billTitle').textContent = bill ? 'Edit supplier bill' : 'Add supplier bill';
  set('billId', bill ? bill.id : '');
  set('billSupplier', bill ? bill.supplier : '');
  set('billPhone', bill ? bill.phone || '' : '');
  set('billRef', bill ? bill.reference || '' : '');
  set('billCategory', bill ? bill.category : 'Stock');
  set('billDescription', bill ? bill.description || '' : '');
  set('billAmount', bill ? Number(bill.total).toFixed(2) : '');
  const due = new Date();
  due.setDate(due.getDate() + 30);
  set('billDueDate', bill && bill.dueDate ? toDateInput(accountDate(bill.dueDate)) : toDateInput(due));
  set('billDate', bill && bill.billDate ? toDateInput(accountDate(bill.billDate)) : toDateInput(new Date()));
  fillBranchSelect('billBranch', bill ? bill.branch : document.getElementById('activeBranch').value);
  document.getElementById('billModal').style.display = 'flex';
  document.getElementById('billSupplier').focus();
}

async function saveBill() {
  const value = id => document.getElementById(id).value.trim();
  const id = value('billId');
  const existing = id ? creditorBills.find(b => b.id === id) : null;
  const total = roundMoney(Number(value('billAmount')) || 0);
  const supplier = value('billSupplier');
  if (!supplier) return alert("Enter the supplier's name.");
  if (total <= 0) return alert("Enter the amount owed.");
  if (!value('billDueDate') || !value('billDate')) return alert("Enter the bill date and the date to pay by.");
  const paid = existing ? Number(existing.paid) || 0 : 0;
  if (total < paid - 0.005) return alert(`${moneyText(paid)} has already been paid on this bill, so it can't be less than that.`);

  const balance = roundMoney(total - paid);
  const bill = {
    supplier: supplier,
    phone: value('billPhone'),
    reference: value('billRef'),
    category: value('billCategory'),
    description: value('billDescription'),
    total: total,
    balance: balance,
    branch: value('billBranch'),
    billDate: firebase.firestore.Timestamp.fromDate(new Date(value('billDate') + 'T12:00:00')),
    dueDate: firebase.firestore.Timestamp.fromDate(new Date(value('billDueDate') + 'T23:59:59')),
    status: balance <= 0.005 ? 'Paid' : 'Active',
    tenantId: currentTenantId()
  };

  const btn = document.getElementById('saveBillBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    if (existing) {
      batch.update(db.collection('creditors').doc(id), Object.assign(bill, { updatedBy: loggedInUser, updatedAt: timeNow() }));
    } else {
      batch.set(db.collection('creditors').doc(), Object.assign(bill, { paid: 0, createdBy: loggedInUser, createdAt: timeNow() }));
    }
    await commitOrQueue(batch, `Bill from ${supplier}`);
    document.getElementById('billModal').style.display = 'none';
    loadCreditors();
  } catch (error) {
    alert("The bill was not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

async function cancelBill(id) {
  const bill = creditorBills.find(b => b.id === id);
  if (!bill) return;
  const reason = prompt(`Cancel the bill from ${bill.supplier} (${moneyText(bill.total)})?\n\nReason:`, 'Entered by mistake');
  if (reason === null) return;
  try {
    const batch = db.batch();
    batch.update(db.collection('creditors').doc(id), { status: 'Cancelled', balance: 0, cancelReason: reason.trim(), cancelledBy: loggedInUser, cancelledAt: timeNow() });
    await commitOrQueue(batch, `Cancel bill from ${bill.supplier}`);
    loadCreditors();
  } catch (error) {
    alert("Could not cancel: " + error.message);
  }
}

function openPayBill(id) {
  const bill = creditorBills.find(b => b.id === id);
  if (!bill) return;
  payingBillId = id;
  document.getElementById('payBillSummary').textContent = `${bill.supplier}${bill.reference ? ' · ' + bill.reference : ''} · Balance ${moneyText(bill.balance)}`;
  document.getElementById('payBillTender').value = 'Bank / Other';
  fillBranchSelect('payBillBranch', bill.branch);
  document.getElementById('payBillAmountLabel').textContent = `Amount (${globalBaseSymbol})`;
  document.getElementById('payBillAmount').value = Number(bill.balance).toFixed(2);
  updateBillPaymentPreview();
  document.getElementById('payBillModal').style.display = 'flex';
}

function updateBillPaymentPreview() {
  const bill = creditorBills.find(b => b.id === payingBillId);
  const amount = Number(document.getElementById('payBillAmount').value) || 0;
  const tender = document.getElementById('payBillTender').value;
  const rate = tender === CASH_ZIG || tender === 'EcoCash' ? tenderRate(tender) : 1;
  const parts = [];
  if (amount > 0 && rate !== 1) parts.push(`Pay ${(amount * rate).toFixed(2)} in ${tender}.`);
  if (bill && amount > Number(bill.balance) + 0.005) parts.push(`That is more than the balance of ${moneyText(bill.balance)}.`);
  else if (bill && amount > 0) parts.push(`Still owed after this: ${moneyText(Number(bill.balance) - amount)}.`);
  document.getElementById('payBillPreview').textContent = parts.join(' ');
}

async function submitBillPayment() {
  const bill = creditorBills.find(b => b.id === payingBillId);
  if (!bill) return;
  const amount = roundMoney(Number(document.getElementById('payBillAmount').value) || 0);
  const tender = document.getElementById('payBillTender').value;
  const branch = document.getElementById('payBillBranch').value;
  if (amount <= 0) return alert("Enter the amount paid.");
  if (amount > Number(bill.balance) + 0.005) return alert(`That is more than the ${moneyText(bill.balance)} still owed.`);
  if ((tender === CASH_USD || tender === CASH_ZIG) && branch === 'HQ') return alert("Cash comes out of a branch's till: choose that branch.");

  const btn = document.getElementById('payBillBtn');
  btn.disabled = true;
  try {
    const after = roundMoney(Number(bill.balance) - amount);
    const batch = db.batch();
    const update = {
      paid: firebase.firestore.FieldValue.increment(amount),
      balance: firebase.firestore.FieldValue.increment(-amount),
      lastPaymentAt: timeNow()
    };
    if (after <= 0.005) update.status = 'Paid';
    batch.update(db.collection('creditors').doc(bill.id), update);
    const entry = {
      date: timeNow(),
      // Stock bills are stock purchases (their cost counts when the stock sells); the rest are expenses
      type: bill.category === 'Stock' ? 'Inventory Purchase' : 'Expense',
      amount: amount,
      description: `Supplier payment: ${bill.supplier}${bill.reference ? ' (' + bill.reference + ')' : ''}${bill.description ? ': ' + bill.description : ''}`,
      branch: branch,
      tenantId: currentTenantId(),
      user: loggedInUser,
      tender: tender,
      accountId: bill.id
    };
    if (tender === CASH_ZIG || tender === 'EcoCash') entry.rate = tenderRate(tender);
    batch.set(db.collection('finance').doc(), entry);
    const confirmed = await commitOrQueue(batch, `Payment to ${bill.supplier}`);
    document.getElementById('payBillModal').style.display = 'none';
    alert(`Payment of ${moneyText(amount)} to ${bill.supplier} recorded. Still owed: ${moneyText(after)}.` +
      (confirmed ? '' : "\n\nNo internet right now: it will upload by itself when the connection is back."));
    loadCreditors();
  } catch (error) {
    alert("The payment was not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

function printCreditors() {
  document.getElementById('creditor-print-meta').textContent =
    `Branch: ${branchLabel(document.getElementById('activeBranch').value)} · We owe: ${document.getElementById('creditor-owed').textContent} · Printed ${new Date().toLocaleString()} by ${loggedInUser}`;
  document.body.classList.add('printing-audit');
  window.print();
  document.body.classList.remove('printing-audit');
}

// ==========================================
// FINANCE & TILL (FIREBASE)
// ==========================================
// Each branch has one cash drawer. Its contents are worked out from the last Close Shift:
// what was left in it then, plus the cash that came in, less the cash that went out.

const CASH_USD = 'Cash (USD)'; // the base currency, whatever symbol the shop uses
const CASH_ZIG = 'Cash (ZiG)';
const MONEY_IN = ['Income', 'Till Deposit', 'Cash Transfer In'];
const MONEY_OUT = ['Expense', 'Inventory Purchase', 'Owner Withdrawal', 'Cash Transfer Out', 'Cash Banked'];
const ENTRY_LABELS = { 'Income': 'Money in', 'Inventory Purchase': 'Stock purchase', 'Till Deposit': 'Opening float', 'Owner Withdrawal': 'Owner withdrawal', 'Cash Transfer In': 'Cash from branch', 'Cash Transfer Out': 'Cash to branch', 'Cash Banked': 'Cash banked', 'Shift Close': 'Shift closed', 'Shift Open': 'Shift opened' };

// Shift openings and closings only record a count: no money moves
function isShiftRecord(entry) {
  return entry.type === 'Shift Close' || entry.type === 'Shift Open';
}

function moneyText(amount, symbol) {
  const value = Math.abs(amount) < 0.005 ? 0 : Number(amount);
  return (value < 0 ? '-' : '') + (symbol || globalBaseSymbol) +
    Math.abs(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function roundMoney(amount) {
  return Math.round(amount * 100) / 100;
}

// The server's time when online. Offline, the time on this device: the server's would be the upload time.
function timeNow() {
  return navigator.onLine ? firebase.firestore.FieldValue.serverTimestamp() : firebase.firestore.Timestamp.now();
}

// How an entry was paid. Entries from before "Paid from" existed count as till cash, except stock purchases.
function entryTender(entry) {
  if (entry.tender) return entry.tender;
  if (entry.paidFrom) return entry.paidFrom === 'Bank' ? 'Bank / Other' : CASH_USD;
  return entry.type === 'Inventory Purchase' ? 'Bank / Other' : CASH_USD;
}

function tenderLabel(tender) {
  return tender === CASH_USD ? `Cash (${globalBaseSymbol})` : tender;
}

// Plus for money in, minus for money out, 0 for entries that only record something
function signedAmount(entry) {
  const amount = Number(entry.amount) || 0;
  return MONEY_IN.includes(entry.type) ? amount : MONEY_OUT.includes(entry.type) ? -amount : 0;
}

// Cash moved between branches is not income or an expense of the business
function isBranchTransfer(entry) {
  return entry.type === 'Cash Transfer In' || entry.type === 'Cash Transfer Out' ||
    /^Cash (Transferred to|Received from) /.test(entry.description || ''); // entries made before those types existed
}

// Newest first. Filtered by branch here rather than in the query, so every branch shares one Firestore index.
async function fetchFinance(branch, dateFilters) {
  let queryRef = db.collection('finance').where('tenantId', '==', currentTenantId()).orderBy('date', 'desc');
  dateFilters.forEach(([comparison, date]) => { queryRef = queryRef.where('date', comparison, date); });
  const entries = [];
  (await queryRef.get()).forEach(doc => {
    const entry = { ...doc.data({ serverTimestamps: 'estimate' }), id: doc.id };
    if (branch === "HQ" || entry.branch === branch) entries.push(entry);
  });
  return entries;
}

// --- What should be in the till now ---
function tillDoc(branch) {
  return db.collection('settings').doc(`till_${currentTenantId()}_${encodeURIComponent(branch)}`);
}

// The shift open in this branch now, or null. Close Shift replaces the whole record, so an
// opening is only there while its shift is still open.
function openShiftOf(last) {
  return last && last.openedAt && (!last.closedAt || last.openedAt.toMillis() > last.closedAt.toMillis())
    ? { at: last.openedAt.toDate(), by: last.openedBy, usd: Number(last.openUSD) || 0, zig: Number(last.openZiG) || 0 }
    : null;
}

async function loadTill(branch) {
  const doc = await tillDoc(branch).get();
  const last = doc.exists ? doc.data({ serverTimestamps: 'estimate' }) : null;
  const open = openShiftOf(last);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  // From the cash the cashier declared when they opened the shift, or else from the last close
  const since = open ? firebase.firestore.Timestamp.fromDate(open.at) : last && last.closedAt ? last.closedAt : startOfToday;
  const entries = await fetchFinance(branch, [['>', since]]);

  const till = {
    since: open ? open.at : last && last.closedAt ? last.closedAt.toDate() : startOfToday,
    closedBy: last && last.closedAt ? last.closedBy : null,
    open: open,
    usd: { opening: open ? open.usd : last ? Number(last.leftUSD) || 0 : 0, in: 0, out: 0 },
    zig: { opening: open ? open.zig : last ? Number(last.leftZiG) || 0 : 0, in: 0, out: 0 },
    other: {} // Swipe, EcoCash and so on: not in the drawer
  };
  entries.filter(entry => !entry.voided).forEach(entry => {
    const tender = entryTender(entry);
    let amount = signedAmount(entry);
    if (tender !== CASH_USD && tender !== CASH_ZIG) {
      if (entry.type === 'Income') till.other[tender] = (till.other[tender] || 0) + amount;
      return;
    }
    const drawer = tender === CASH_ZIG ? till.zig : till.usd;
    // Amounts are saved in the base currency, but the ZiG notes in the drawer are counted in ZiG
    if (tender === CASH_ZIG) amount = roundMoney(amount * (Number(entry.rate) || globalExchangeRates.ZiG || 1));
    if (amount >= 0) drawer.in += amount; else drawer.out -= amount;
  });
  [till.usd, till.zig].forEach(drawer => {
    drawer.in = roundMoney(drawer.in);
    drawer.out = roundMoney(drawer.out);
    drawer.expected = roundMoney(drawer.opening + drawer.in - drawer.out);
  });
  till.hasZiG = till.zig.opening !== 0 || till.zig.in !== 0 || till.zig.out !== 0;
  return till;
}

let tillLoadId = 0;

async function showTill() {
  const loadId = ++tillLoadId;
  const branch = document.getElementById('activeBranch').value;
  const set = (id, text) => { document.getElementById(id).textContent = text; };
  document.getElementById('tillTotals').style.display = 'none';
  set('tillOther', '');
  showLoadError('tillError', null);
  if (branch === "HQ") return set('tillSince', 'Choose a branch to see what should be in its till.');
  set('tillSince', 'Working out the till...');
  try {
    const till = await loadTill(branch);
    if (loadId !== tillLoadId) return;
    set('tillSince', till.open
      ? `Since ${till.open.by} opened the shift on ${till.since.toLocaleString()}, declaring ${moneyText(till.open.usd)}`
      : till.closedBy
      ? `Since ${till.closedBy} closed the shift on ${till.since.toLocaleString()}`
      : "Since midnight. No shift has been closed here yet: if there was cash in the till this morning, log it as an Opening float.");
    set('till-opening', moneyText(till.usd.opening));
    set('till-in', moneyText(till.usd.in));
    set('till-out', moneyText(till.usd.out));
    set('till-closing', moneyText(till.usd.expected));
    const lines = Object.entries(till.other).map(([tender, total]) => `${tender}: ${moneyText(total)}`);
    if (till.hasZiG) lines.unshift(`ZiG cash that should be in the till: ${moneyText(till.zig.expected, 'ZiG ')}`);
    set('tillOther', lines.length ? `${lines.join(' · ')}` : '');
    document.getElementById('tillTotals').style.display = '';
  } catch (error) {
    if (loadId !== tillLoadId) return;
    set('tillSince', '');
    showLoadError('tillError', error);
  }
}

// --- The list of entries ---
let financeEntries = [];
let financeLoadId = 0;

function setFinanceRange(daysBackStart, daysBackEnd) {
  setDateRange('fin', daysBackStart, daysBackEnd);
  loadFinancialData();
}

async function loadFinancialData() {
  if (!canManageStock()) return;
  showTill();
  const loadId = ++financeLoadId;
  const start = document.getElementById('finStartDate').value;
  const end = document.getElementById('finEndDate').value;
  financeEntries = [];
  showLoadError('financeError', null);
  document.getElementById('financeTotals').style.display = 'none';
  document.getElementById('financeLedgerBody').innerHTML = '<tr><td class="inv-empty">Loading entries...</td></tr>';
  try {
    const filters = [];
    if (start) filters.push(['>=', new Date(start + 'T00:00:00')]);
    if (end) filters.push(['<=', new Date(end + 'T23:59:59.999')]);
    const entries = await fetchFinance(document.getElementById('activeBranch').value, filters);
    if (loadId !== financeLoadId) return;
    financeEntries = entries;
    renderFinance();
  } catch (error) {
    if (loadId !== financeLoadId) return;
    document.getElementById('financeLedgerBody').innerHTML = '<tr><td class="inv-empty">Nothing to show.</td></tr>';
    showLoadError('financeError', error);
  }
}

// Sales, deposits, installments and transfers are tied to other records, so they can't be voided here
function canVoidEntry(entry) {
  if (!canVoidSales() || entry.voided || isBranchTransfer(entry)) return false;
  if (entry.accountId) return false; // layby, credit and supplier payments belong to their account
  if (entry.type === 'Income') return !!entry.manual || !entry.tender;
  return ['Expense', 'Inventory Purchase', 'Owner Withdrawal', 'Till Deposit'].includes(entry.type);
}

function getFilteredFinance() {
  const searchTxt = document.getElementById('financeSearch').value.trim().toLowerCase();
  return financeEntries.filter(e =>
    [e.type, ENTRY_LABELS[e.type], e.description, e.user, entryTender(e), Number(e.amount).toFixed(2)]
      .some(text => String(text || '').toLowerCase().includes(searchTxt)));
}

function renderFinance() {
  const entries = getFilteredFinance();
  const isHQ = document.getElementById('activeBranch').value === "HQ";
  markDateRange('fin', 'financeRanges');

  // Each column: heading, style, cell contents. The heading doubles as the label on phone cards.
  const columns = [
    { head: 'Entry', cls: 'inv-item', cell: e => `<strong>${escapeHtml(ENTRY_LABELS[e.type] || e.type)}</strong><small>${e.date ? escapeHtml(e.date.toDate().toLocaleString()) : 'Unknown date'}</small>` },
    { head: 'Details', cls: 'hist-items', cell: e => escapeHtml(e.description) }
  ];
  if (isHQ) columns.push({ head: 'Branch', cls: '', cell: e => escapeHtml(branchLabel(e.branch)) });
  columns.push(
    { head: 'Paid by', cls: '', cell: e => isShiftRecord(e) ? '' : escapeHtml(tenderLabel(entryTender(e))) },
    { head: 'User', cls: '', cell: e => escapeHtml(e.user) },
    { head: 'Amount', cls: 'inv-num hist-total', cell: e => isShiftRecord(e) ? '' : `<strong class="${signedAmount(e) < 0 ? 'money-out' : ''}">${moneyText(signedAmount(e))}</strong>` },
    { head: 'Actions', cls: 'inv-actions no-print', cell: e =>
      e.type === 'Shift Close' ? `<button type="button" onclick="reprintShift('${escapeHtml(e.id)}')">Print</button>`
      : canVoidEntry(e) ? `<button type="button" class="inv-delete" onclick="openVoidEntry('${escapeHtml(e.id)}')">Void</button>` : '' }
  );

  document.querySelector('#view-finance thead').innerHTML =
    `<tr>${columns.map(c => `<th class="${c.cls}">${c.head}</th>`).join('')}</tr>`;
  const voidNote = e => e.voided ? `<div class="void-note"><b>VOIDED</b> by ${escapeHtml(e.voidedBy)}, ${escapeHtml(e.voidedAt.toDate().toLocaleString())}: ${escapeHtml(e.voidReason)}</div>` : '';
  const emptyText = financeEntries.length === 0 ? 'No entries for these dates.' : 'No entries match your search.';
  document.getElementById('financeLedgerBody').innerHTML = entries.map(entry =>
    `<tr class="${entry.voided ? 'voided' : ''}">${columns.map((c, n) => `<td class="${c.cls}" data-label="${c.head}">${c.cell(entry)}${n === 0 ? voidNote(entry) : ''}</td>`).join('')}</tr>`
  ).join('') || `<tr><td class="inv-empty" colspan="${columns.length}">${emptyText}</td></tr>`;

  // Totals leave out voided entries and cash that only moved: floats, banking and branch transfers
  const real = entries.filter(e => !e.voided && !isBranchTransfer(e) && ['Income', 'Expense', 'Inventory Purchase', 'Owner Withdrawal'].includes(e.type));
  const group = (list, name) => {
    const totals = {};
    list.forEach(e => { totals[name(e)] = (totals[name(e)] || 0) + Number(e.amount); });
    return Object.entries(totals).map(([label, total]) => `<div>${escapeHtml(label)}: ${moneyText(total)}</div>`).join('') || '-';
  };
  const moneyIn = real.filter(e => e.type === 'Income');
  const moneyOut = real.filter(e => e.type !== 'Income');
  const sum = list => list.reduce((total, e) => total + Number(e.amount), 0);
  document.getElementById('fin-in').textContent = moneyText(sum(moneyIn));
  document.getElementById('fin-in-by').innerHTML = group(moneyIn, e => tenderLabel(entryTender(e)));
  document.getElementById('fin-out').textContent = moneyText(sum(moneyOut));
  document.getElementById('fin-out-by').innerHTML = group(moneyOut, e => ENTRY_LABELS[e.type] || e.type);
  document.getElementById('financeTotals').style.display = '';
}

function printFinance() {
  const start = document.getElementById('finStartDate').value || 'the beginning';
  const end = document.getElementById('finEndDate').value || 'now';
  document.getElementById('finance-print-meta').textContent =
    `Branch: ${branchLabel(document.getElementById('activeBranch').value)} · ${start} to ${end} · Money in: ${document.getElementById('fin-in').textContent} · Money out: ${document.getElementById('fin-out').textContent} · Printed ${new Date().toLocaleString()} by ${loggedInUser}`;
  document.body.classList.add('printing-audit');
  window.print();
  document.body.classList.remove('printing-audit');
}

// --- Logging money in or out by hand ---
function openFinanceModal() {
  if (!canManageStock()) return;
  if (document.getElementById('activeBranch').value === "HQ") return alert("Choose a branch first. Each entry belongs to one branch.");
  document.getElementById('finType').value = 'Expense';
  document.getElementById('finAmount').value = '';
  document.getElementById('finDesc').value = '';
  financeTypeChanged();
  document.getElementById('financeModal').style.display = 'flex';
  document.getElementById('finAmount').focus();
}

function closeFinanceModal() {
  document.getElementById('financeModal').style.display = 'none';
}

function financeTypeChanged() {
  const type = document.getElementById('finType').value;
  document.getElementById('finPaidGroup').style.display = type === 'Till Deposit' ? 'none' : ''; // a float always goes in the till
  document.getElementById('finPaidLabel').textContent = type === 'Income' ? 'Paid into' : 'Paid from';
  document.getElementById('finPaidFrom').value = type === 'Inventory Purchase' ? 'Bank' : 'Till';
}

async function submitFinance() {
  if (!canManageStock()) return;
  const branch = document.getElementById('activeBranch').value;
  const type = document.getElementById('finType').value;
  const amount = readAmount('finAmount');
  const description = document.getElementById('finDesc').value.trim();
  if (!amount) return alert("Enter an amount above 0.");
  if (!description) return alert("Enter what it was for.");

  const btn = document.getElementById('btnSaveFinance');
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    const batch = db.batch();
    batch.set(db.collection('finance').doc(), {
      date: timeNow(),
      type: type,
      amount: roundMoney(amount),
      description: description,
      paidFrom: type === 'Till Deposit' ? 'Till' : document.getElementById('finPaidFrom').value,
      manual: true,
      branch: branch,
      tenantId: currentTenantId(),
      user: loggedInUser
    });
    await commitOrQueue(batch, `"${description}"`);
    closeFinanceModal();
    loadFinancialData();
  } catch (error) {
    alert("Could not save the entry: " + error.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Save";
  }
}

// --- Voiding a wrong entry ---
let voidingEntry = null;

function openVoidEntry(entryId) {
  voidingEntry = financeEntries.find(e => e.id === entryId);
  if (!voidingEntry || !canVoidEntry(voidingEntry)) return;
  document.getElementById('voidEntryName').textContent =
    `${ENTRY_LABELS[voidingEntry.type] || voidingEntry.type} · ${moneyText(voidingEntry.amount)} · ${voidingEntry.description}`;
  document.getElementById('voidEntryStock').style.display = voidingEntry.type === 'Inventory Purchase' ? '' : 'none';
  document.getElementById('voidEntryReason').value = '';
  document.getElementById('voidEntryModal').style.display = 'flex';
  document.getElementById('voidEntryReason').focus();
}

function closeVoidEntry() {
  document.getElementById('voidEntryModal').style.display = 'none';
}

// Voided entries are left out of every total. No minus entry is needed, because unlike a refund
// no cash changes hands, and a shift that was already closed was balanced by counting the cash.
async function confirmVoidEntry() {
  if (!canVoidEntry(voidingEntry)) return;
  const reason = document.getElementById('voidEntryReason').value.trim();
  if (!reason) return alert("Enter the reason for voiding this entry.");
  const btn = document.getElementById('confirmVoidEntryBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    batch.update(db.collection('finance').doc(voidingEntry.id), {
      voided: true, voidedBy: loggedInUser, voidedAt: timeNow(), voidReason: reason
    });
    await commitOrQueue(batch, `Voiding "${voidingEntry.description}"`);
    closeVoidEntry();
    loadFinancialData();
  } catch (error) {
    alert("The entry was not voided: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

// --- Close Shift ---
// The cashier counts the cash before seeing what it should be, so the count is honest.
let shiftRecount = false; // the first count didn't match, and they have been asked to count again
let closedShift = null;   // the shift just closed, for printing
var shiftLogoutPending = false; // a cashier closed their shift: log them out when they leave the report

async function openCloseShift() {
  const branch = document.getElementById('activeBranch').value;
  if (branch === "HQ") return alert("Choose a branch first. Each branch has its own till.");
  shiftRecount = false;
  ['shiftCountUSD', 'shiftBankUSD', 'shiftCountZiG', 'shiftBankZiG'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('shiftWarning').textContent = '';
  document.getElementById('shiftSince').textContent = 'Loading...';
  document.getElementById('shiftForm').style.display = '';
  document.getElementById('shiftResult').style.display = 'none';
  document.getElementById('shiftZiG').style.display = 'none';
  document.getElementById('saveShiftBtn').disabled = true;
  showLoadError('shiftError', null);
  document.getElementById('shiftModal').style.display = 'flex';
  try {
    const till = await loadTill(branch);
    document.getElementById('shiftSince').textContent = `${branch}, since ${till.since.toLocaleString()}`;
    document.getElementById('shiftZiG').style.display = till.hasZiG ? '' : 'none';
    document.getElementById('saveShiftBtn').disabled = false;
    document.getElementById('shiftCountUSD').focus();
  } catch (error) {
    document.getElementById('shiftSince').textContent = '';
    showLoadError('shiftError', navigator.onLine ? error : new Error("connect to the internet once, then try again."));
  }
}

function closeShiftModal() {
  document.getElementById('shiftModal').style.display = 'none';
  // A cashier's shift is over once it is closed: back to the PIN screen
  if (shiftLogoutPending) {
    shiftLogoutPending = false;
    systemLogout();
  }
}

// Counted cash and cash taken out, for one currency. Returns an error message if they don't make sense.
function readShiftCount(currency, drawer) {
  const counted = readAmount('shiftCount' + currency);
  const bankText = document.getElementById('shiftBank' + currency).value.trim();
  const banked = bankText === '' ? 0 : readAmount('shiftBank' + currency);
  if (counted === null) return { error: "Count the cash and enter the amount. Enter 0 if the till is empty." };
  if (banked === null || banked > counted) return { error: "The cash taken out can't be more than the cash you counted." };
  return {
    opening: drawer.opening, cashIn: drawer.in, cashOut: drawer.out, expected: drawer.expected,
    counted: roundMoney(counted), banked: roundMoney(banked), left: roundMoney(counted - banked),
    difference: roundMoney(counted - drawer.expected)
  };
}

function differenceText(difference, symbol) {
  if (!difference) return "Balanced";
  return `${difference > 0 ? 'Over' : 'Short'} by ${moneyText(Math.abs(difference), symbol)}`;
}

async function saveShift() {
  const branch = document.getElementById('activeBranch').value;
  const btn = document.getElementById('saveShiftBtn');
  btn.disabled = true;
  btn.textContent = "Checking...";
  try {
    const till = await loadTill(branch); // again, in case something was sold while counting
    if (till.hasZiG && document.getElementById('shiftZiG').style.display === 'none') {
      document.getElementById('shiftZiG').style.display = '';
      return alert("ZiG cash has been taken since you started. Count that too.");
    }
    const usd = readShiftCount('USD', till.usd);
    const zig = till.hasZiG ? readShiftCount('ZiG', till.zig) : null;
    const problem = usd.error || (zig && zig.error);
    if (problem) return alert(problem);

    // A cashier is never told whether the count matches, or they could hand over what the till
    // should hold and keep the rest. They confirm their count, and the manager sees the result.
    if (currentUserRole === "Cashier") {
      let check = `Close the shift with ${moneyText(usd.counted)} counted`;
      if (zig) check += ` and ${moneyText(zig.counted, 'ZiG ')}`;
      if (!confirm(`${check}?\n\nCount again first if you are not sure. You can't change it after.`)) return;
    } else if (!shiftRecount && (usd.difference || (zig && zig.difference))) {
      shiftRecount = true;
      document.getElementById('shiftWarning').textContent = "The count doesn't match what the till should have. Please count again. If you get the same amount, press Close Shift to save it.";
      return;
    }

    const when = timeNow();
    const shift = { since: firebase.firestore.Timestamp.fromDate(till.since), usd: usd, zig: zig, other: till.other,
      openedBy: till.open ? till.open.by : null,
      openedAt: till.open ? firebase.firestore.Timestamp.fromDate(till.open.at) : null };
    const common = { date: when, branch: branch, tenantId: currentTenantId(), user: loggedInUser };
    const batch = db.batch();
    let description = `Counted ${moneyText(usd.counted)}, expected ${moneyText(usd.expected)}: ${differenceText(usd.difference)}`;
    if (zig) description += `. Counted ${moneyText(zig.counted, 'ZiG ')}, expected ${moneyText(zig.expected, 'ZiG ')}: ${differenceText(zig.difference, 'ZiG ')}`;
    const closeRef = db.collection('finance').doc();
    batch.set(closeRef, { ...common, type: 'Shift Close', amount: 0, description: description, shift: shift });
    // Saved at the same moment as the close, so the next shift starts from what was left
    if (usd.banked) batch.set(db.collection('finance').doc(), { ...common, type: 'Cash Banked', amount: usd.banked, tender: CASH_USD, description: 'Taken out at Close Shift' });
    if (zig && zig.banked) {
      const rate = globalExchangeRates.ZiG || 1;
      batch.set(db.collection('finance').doc(), { ...common, type: 'Cash Banked', amount: roundMoney(zig.banked / rate), rate: rate, tender: CASH_ZIG, description: `Taken out at Close Shift: ${moneyText(zig.banked, 'ZiG ')}` });
    }
    // The till record also carries this shift's report, which the owner's and managers' devices
    // watch (watchShiftReports), so they hear about it the moment it is closed
    const report = (d) => d && { opening: d.opening, expected: d.expected, counted: d.counted, difference: d.difference, banked: d.banked };
    batch.set(tillDoc(branch), {
      tenantId: currentTenantId(), branch: branch, closedAt: when, closedBy: loggedInUser, leftUSD: usd.left, leftZiG: zig ? zig.left : 0,
      lastReport: { openedBy: shift.openedBy, openedAt: shift.openedAt, closedBy: loggedInUser, closedAt: when, usd: report(usd), zig: report(zig) }
    });
    const confirmed = await commitOrQueue(batch, "Close Shift");
    queueShiftNotify(closeRef.id); // the report goes to the shop's WhatsApp phones

    closedShift = { ...shift, branch: branch, user: loggedInUser, date: new Date(), blind: currentUserRole === "Cashier" };
    showShiftResult(closedShift, confirmed);
    shiftStatus = { branch: branch, open: null };
    showShiftStatus();
    if (document.getElementById('view-finance').style.display === 'block') loadFinancialData();
    if (document.getElementById('view-shifts').style.display === 'block') loadShiftReports();
  } catch (error) {
    alert("The shift was not closed: " + error.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Close Shift";
  }
}

// The lines of a closed shift, for the screen and the printout. A line without an amount is a heading.
// A cashier's copy (shift.blind) only has what they counted, not what the till should have held.
function shiftLines(shift) {
  const times = [];
  if (shift.openedAt) times.push(['Opened', `${shift.openedBy || ''}, ${shift.openedAt.toDate().toLocaleString()}`.replace(/^, /, '')]);
  if (shift.date) times.push(['Closed', `${shift.user || ''}, ${shift.date.toLocaleString()}`.replace(/^, /, '')]);
  return times.concat(shiftCashLines(shift));
}

function shiftCashLines(shift) {
  if (shift.blind) {
    const counted = (title, d, symbol) => [
      [title],
      ['Counted', moneyText(d.counted, symbol)],
      ...(d.banked ? [['Taken out', moneyText(d.banked, symbol)]] : []),
      ['Left for next shift', moneyText(d.left, symbol)]
    ];
    const lines = counted(tenderLabel(CASH_USD), shift.usd);
    if (shift.zig) lines.push(...counted('ZiG cash', shift.zig, 'ZiG '));
    return lines;
  }
  const drawer = (title, d, symbol) => [
    [title],
    ['Opening cash', moneyText(d.opening, symbol)],
    ['Cash in', moneyText(d.cashIn, symbol)],
    ['Cash out', moneyText(-d.cashOut, symbol)],
    ['Should be in till', moneyText(d.expected, symbol)],
    ['Counted', moneyText(d.counted, symbol)],
    ['Result', differenceText(d.difference, symbol), d.difference ? 'bad' : 'good'],
    ...(d.banked ? [['Taken out', moneyText(d.banked, symbol)]] : []),
    ['Left for next shift', moneyText(d.left, symbol)]
  ];
  const lines = drawer(tenderLabel(CASH_USD), shift.usd);
  if (shift.zig) lines.push(...drawer('ZiG cash', shift.zig, 'ZiG '));
  const other = Object.entries(shift.other || {});
  if (other.length) lines.push(['Not in the till'], ...other.map(([tender, total]) => [tender, moneyText(total)]));
  return lines;
}

function showShiftResult(shift, confirmed) {
  shiftLogoutPending = !!shift.blind;
  document.getElementById('shiftLogoutNote').style.display = shift.blind ? '' : 'none';
  document.getElementById('shiftDoneBtn').textContent = shift.blind ? 'Log Out' : 'Done';
  document.getElementById('shiftForm').style.display = 'none';
  document.getElementById('shiftOffline').style.display = confirmed ? 'none' : '';
  document.getElementById('shiftLines').innerHTML = shiftLines(shift).map(([label, value, style]) => value === undefined
    ? `<h3>${escapeHtml(label)}</h3>`
    : `<div class="shift-line ${style || ''}"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('');
  document.getElementById('shiftResult').style.display = '';
}

function printShift(shift) {
  document.getElementById('z-branch').textContent = shift.branch;
  document.getElementById('z-cashier').textContent = shift.user;
  document.getElementById('z-since').textContent = shift.since.toDate().toLocaleString();
  document.getElementById('z-date').textContent = shift.date.toLocaleString();
  document.getElementById('z-report-items').innerHTML = shiftLines(shift).map(([label, value]) => value === undefined
    ? `<tr><td colspan="2" style="font-weight: bold; padding-top: 8px;">${escapeHtml(label)}</td></tr>`
    : `<tr><td style="text-align: left;">${escapeHtml(label)}</td><td style="text-align: right;">${escapeHtml(value)}</td></tr>`).join('');
  document.body.classList.add('printing-zreport');
  window.print();
  document.body.classList.remove('printing-zreport');
}

function reprintShift(entryId) {
  const entry = financeEntries.concat(shiftEntries).find(e => e.id === entryId);
  if (entry) printShift({ ...entry.shift, branch: entry.branch, user: entry.user, date: entry.date.toDate() });
}

// --- Open Shift ---
// Before selling, the cashier counts the cash in the drawer and declares it. The shift's cash is
// worked out from that amount, so each cashier answers only for their own shift. What the till
// should have held at that moment is saved too, for the manager, but never shown to the cashier.
var shiftStatus = null; // { branch, open } for the branch on screen; null until checked

function showShiftStatus() {
  const label = document.getElementById('shiftStatus');
  const openBtn = document.getElementById('posOpenShiftBtn');
  if (!label || !openBtn) return;
  const branch = document.getElementById('activeBranch').value;
  const known = shiftStatus && shiftStatus.branch === branch;
  const open = known ? shiftStatus.open : null;
  label.textContent = branch === "HQ" || !known ? '' : open ? `Shift open: ${open.by}, since ${open.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'No shift open';
  label.className = 'shift-status ' + (open ? 'is-open' : known && branch !== "HQ" ? 'is-closed' : '');
  openBtn.style.display = branch === "HQ" || open ? 'none' : '';
}

// Checks which shift is open in this branch. A cashier with no open shift is asked to open one.
async function refreshShiftStatus(promptCashier) {
  const branch = document.getElementById('activeBranch').value;
  if (branch === "HQ" || !currentTenantId()) { showShiftStatus(); return; }
  try {
    const doc = await tillDoc(branch).get();
    shiftStatus = { branch: branch, open: openShiftOf(doc.exists ? doc.data({ serverTimestamps: 'estimate' }) : null) };
  } catch (error) {
    console.warn('Could not check the shift:', error.message);
    return;
  }
  showShiftStatus();
  if (promptCashier && currentUserRole === "Cashier" && !shiftStatus.open
      && document.getElementById('view-pos').style.display === 'block') {
    openOpenShift();
  }
}

// Before a cashier's sale: true when a shift is open in this branch, or else asks them to open one
async function ensureShiftOpen(branch) {
  if (!shiftStatus || shiftStatus.branch !== branch) await refreshShiftStatus(false);
  if (shiftStatus && shiftStatus.branch === branch && shiftStatus.open) return true;
  if (!shiftStatus || shiftStatus.branch !== branch) return true; // couldn't check (offline with nothing saved): don't stop the sale
  alert("Open your shift first: count the cash in the till and declare it.");
  openOpenShift();
  return false;
}

async function openOpenShift() {
  const branch = document.getElementById('activeBranch').value;
  if (branch === "HQ") return alert("Choose a branch first. Each branch has its own till.");
  ['openCountUSD', 'openCountZiG'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('openShiftSince').textContent = 'Loading...';
  document.getElementById('openShiftZiG').style.display = 'none';
  document.getElementById('saveOpenShiftBtn').disabled = true;
  showLoadError('openShiftError', null);
  document.getElementById('openShiftModal').style.display = 'flex';
  try {
    const till = await loadTill(branch);
    if (till.open) {
      document.getElementById('openShiftModal').style.display = 'none';
      shiftStatus = { branch: branch, open: till.open };
      showShiftStatus();
      return alert(`${till.open.by}'s shift is already open here, since ${till.open.at.toLocaleString()}. Close it before opening a new one.`);
    }
    document.getElementById('openShiftSince').textContent = `${branch} · ${loggedInUser}`;
    document.getElementById('openShiftZiG').style.display = till.hasZiG ? '' : 'none';
    document.getElementById('saveOpenShiftBtn').disabled = false;
    document.getElementById('openCountUSD').focus();
  } catch (error) {
    document.getElementById('openShiftSince').textContent = '';
    showLoadError('openShiftError', navigator.onLine ? error : new Error("connect to the internet once, then try again."));
  }
}

function closeOpenShiftModal() {
  document.getElementById('openShiftModal').style.display = 'none';
}

async function saveOpenShift() {
  const branch = document.getElementById('activeBranch').value;
  const btn = document.getElementById('saveOpenShiftBtn');
  btn.disabled = true;
  btn.textContent = "Checking...";
  try {
    const till = await loadTill(branch);
    if (till.open) { closeOpenShiftModal(); return alert(`${till.open.by}'s shift is already open here.`); }
    const usdCount = readAmount('openCountUSD');
    if (usdCount === null) return alert("Count the cash in the till and enter the amount. Enter 0 if it is empty.");
    let zigCount = 0;
    if (till.hasZiG) {
      if (document.getElementById('openShiftZiG').style.display === 'none') {
        document.getElementById('openShiftZiG').style.display = '';
        return alert("There is ZiG cash in this till. Count that too.");
      }
      zigCount = readAmount('openCountZiG');
      if (zigCount === null) return alert("Count the ZiG cash and enter the amount. Enter 0 if there is none.");
    }
    let check = `Open your shift with ${moneyText(usdCount)} in the till`;
    if (till.hasZiG) check += ` and ${moneyText(zigCount, 'ZiG ')}`;
    if (!confirm(`${check}?\n\nYou can't change it after.`)) return;

    const declared = (count, drawer) => ({ expected: drawer.expected, counted: roundMoney(count), difference: roundMoney(count - drawer.expected) });
    const usd = declared(usdCount, till.usd);
    const zig = till.hasZiG ? declared(zigCount, till.zig) : null;
    let description = `Declared ${moneyText(usd.counted)}, expected ${moneyText(usd.expected)}: ${differenceText(usd.difference)}`;
    if (zig) description += `. Declared ${moneyText(zig.counted, 'ZiG ')}, expected ${moneyText(zig.expected, 'ZiG ')}: ${differenceText(zig.difference, 'ZiG ')}`;

    const when = timeNow();
    const batch = db.batch();
    const openRef = db.collection('finance').doc();
    batch.set(openRef, {
      date: when, branch: branch, tenantId: currentTenantId(), user: loggedInUser,
      type: 'Shift Open', amount: 0, description: description, shift: { usd: usd, zig: zig }
    });
    batch.set(tillDoc(branch), { tenantId: currentTenantId(), branch: branch, openedAt: when, openedBy: loggedInUser, openUSD: usd.counted, openZiG: zig ? zig.counted : 0 }, { merge: true });
    await commitOrQueue(batch, "Open Shift");
    queueShiftNotify(openRef.id); // the report goes to the shop's WhatsApp phones

    shiftStatus = { branch: branch, open: { at: new Date(), by: loggedInUser, usd: usd.counted, zig: zig ? zig.counted : 0 } };
    showShiftStatus();
    closeOpenShiftModal();
    if (document.getElementById('view-shifts').style.display === 'block') loadShiftReports();
  } catch (error) {
    alert("The shift was not opened: " + error.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Open Shift";
  }
}

// --- Shift reports on WhatsApp ---
// The server (netlify/functions/shift-notify.mjs) reads the saved record and sends it to the phones
// linked under Admin Settings → WhatsApp, once. Made offline, the request waits on this device
// until the record has uploaded.
const SHIFT_NOTIFY_KEY = 'scShiftNotify';
var shiftNotifyRunning = false;
var shiftNotifyTimer = null;

function readShiftNotify() {
  try { return JSON.parse(localStorage.getItem(SHIFT_NOTIFY_KEY) || '[]'); } catch (e) { return []; }
}

function queueShiftNotify(entryId) {
  const list = readShiftNotify();
  list.push({ id: entryId, at: Date.now() });
  try { localStorage.setItem(SHIFT_NOTIFY_KEY, JSON.stringify(list)); } catch (e) {}
  flushShiftNotify();
}

async function flushShiftNotify() {
  const user = firebase.auth().currentUser;
  if (shiftNotifyRunning || !navigator.onLine || !user) return;
  shiftNotifyRunning = true;
  const list = readShiftNotify();
  const done = new Set(list.filter(item => Date.now() - item.at > 3 * 24 * 60 * 60 * 1000).map(item => item.id)); // too old to be news
  try {
    const token = await user.getIdToken();
    for (const item of list) {
      if (done.has(item.id)) continue;
      try {
        const res = await fetch('/api/shift-notify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ entryId: item.id })
        });
        // 404: not uploaded yet. 401: the sign-in needs renewing. 502 and the like: the server or
        // WhatsApp had trouble. In each case, try again later.
        if (![401, 404].includes(res.status) && (res.status < 500 || res.status === 503)) done.add(item.id);
      } catch (e) {
        // No connection: it stays on the list
      }
    }
  } catch (e) {
    console.warn('Could not send shift reports to WhatsApp yet:', e.message);
  } finally {
    shiftNotifyRunning = false;
  }
  // Read again: a shift may have been opened or closed while the others were being sent
  const left = readShiftNotify().filter(item => !done.has(item.id));
  try { localStorage.setItem(SHIFT_NOTIFY_KEY, JSON.stringify(left)); } catch (e) {}
  clearTimeout(shiftNotifyTimer);
  const isNew = left.some(item => !list.some(sent => sent.id === item.id));
  if (left.length) shiftNotifyTimer = setTimeout(flushShiftNotify, isNew ? 1000 : 60 * 1000);
}

window.addEventListener('online', () => setTimeout(flushShiftNotify, 5000));

// --- Telling the owner and managers when a shift closes ---
// Each branch's till record carries the report of its last closed shift (saveShift). Owner, Admin
// and Manager sessions watch those few records, and show every close they haven't seen yet,
// including ones made while this device was off. Seen ones are remembered on this device.
var stopShiftAlerts = null;
var shiftAlertReports = [];

function shiftSeenKey() {
  return 'scShiftSeen_' + currentTenantId();
}

function shiftSeenAt() {
  let seen = 0;
  try { seen = Number(localStorage.getItem(shiftSeenKey())) || 0; } catch (e) {}
  return Math.max(seen, Date.now() - 7 * 24 * 60 * 60 * 1000); // nothing older than a week
}

function watchShiftReports() {
  if (stopShiftAlerts || !currentTenantId()) return;
  stopShiftAlerts = db.collection('settings').where('tenantId', '==', currentTenantId()).onSnapshot(snap => {
    const seen = shiftSeenAt();
    shiftAlertReports = snap.docs
      .filter(doc => doc.id.startsWith('till_'))
      .map(doc => ({ branch: doc.data().branch, ...(doc.data({ serverTimestamps: 'estimate' }).lastReport || {}) }))
      .filter(r => r.closedAt && r.closedAt.toMillis() > seen && r.closedBy !== loggedInUser)
      .sort((a, b) => b.closedAt.toMillis() - a.closedAt.toMillis());
    renderShiftAlerts();
  }, error => console.warn('Could not watch for closed shifts:', error.message));
}

function stopWatchingShiftReports() {
  if (stopShiftAlerts) { stopShiftAlerts(); stopShiftAlerts = null; }
  shiftAlertReports = [];
  renderShiftAlerts();
}

function shiftAlertText(r) {
  const time = t => t.toDate().toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const usd = r.usd || {};
  let text = `${r.closedBy} closed the shift at ${r.branch}. `;
  text += r.openedAt ? `Opened ${time(r.openedAt)} with ${moneyText(usd.opening)}` : `Started with ${moneyText(usd.opening)}`;
  text += `, closed ${time(r.closedAt)}. Should have ${moneyText(usd.expected)}, counted ${moneyText(usd.counted)}: ${differenceText(usd.difference)}.`;
  if (r.zig) text += ` ZiG: should have ${moneyText(r.zig.expected, 'ZiG ')}, counted ${moneyText(r.zig.counted, 'ZiG ')}: ${differenceText(r.zig.difference, 'ZiG ')}.`;
  return text;
}

function renderShiftAlerts() {
  const box = document.getElementById('shift-alerts');
  if (!box) return;
  box.innerHTML = shiftAlertReports.map(r => {
    const off = (r.usd && r.usd.difference) || (r.zig && r.zig.difference);
    return `<div class="plan-banner ${off ? 'bad' : ''}"><span>🧾 ${escapeHtml(shiftAlertText(r))}</span></div>`;
  }).join('');
  if (shiftAlertReports.length) {
    box.innerHTML += `<div class="shift-alert-actions"><button type="button" onclick="dismissShiftAlerts(true)">See Shift Reports</button><button type="button" onclick="dismissShiftAlerts(false)">Dismiss</button></div>`;
  }
}

function dismissShiftAlerts(open) {
  try { localStorage.setItem(shiftSeenKey(), String(Date.now())); } catch (e) {}
  shiftAlertReports = [];
  renderShiftAlerts();
  if (open) switchView('shifts');
}

// --- Shift Reports (managers and admins) ---
var shiftEntries = [];
let shiftsLoadId = 0;

function setShiftsRange(daysBackStart, daysBackEnd) {
  setDateRange('shifts', daysBackStart, daysBackEnd);
  loadShiftReports();
}

async function loadShiftReports() {
  if (!canManageStock()) return;
  const loadId = ++shiftsLoadId;
  const start = document.getElementById('shiftsStartDate').value;
  const end = document.getElementById('shiftsEndDate').value;
  const body = document.getElementById('shiftsTableBody');
  shiftEntries = [];
  showLoadError('shiftsError', null);
  document.getElementById('shiftsTotals').style.display = 'none';
  body.innerHTML = '<tr><td class="inv-empty">Loading shifts...</td></tr>';
  markDateRange('shifts', 'shiftsRanges');
  try {
    const filters = [];
    if (start) filters.push(['>=', new Date(start + 'T00:00:00')]);
    if (end) filters.push(['<=', new Date(end + 'T23:59:59.999')]);
    const entries = await fetchFinance(document.getElementById('activeBranch').value, filters);
    if (loadId !== shiftsLoadId) return;
    shiftEntries = entries.filter(e => isShiftRecord(e) && e.shift);
    renderShiftReports();
  } catch (error) {
    if (loadId !== shiftsLoadId) return;
    body.innerHTML = '<tr><td class="inv-empty">Nothing to show.</td></tr>';
    showLoadError('shiftsError', error);
  }
}

function renderShiftReports() {
  const isHQ = document.getElementById('activeBranch').value === "HQ";
  const usd = e => e.shift.usd || {};
  const result = e => {
    const parts = [differenceText(usd(e).difference)];
    if (e.shift.zig) parts.push(differenceText(e.shift.zig.difference, 'ZiG '));
    const bad = usd(e).difference || (e.shift.zig && e.shift.zig.difference);
    return `<strong class="${bad ? 'money-out' : ''}">${escapeHtml(parts.join(' · '))}</strong>`;
  };
  const columns = [
    { head: 'When', cls: 'inv-item', cell: e => `<strong>${escapeHtml(ENTRY_LABELS[e.type])}</strong><small>${e.date ? escapeHtml(e.date.toDate().toLocaleString()) : 'Unknown date'}</small>` },
    { head: 'Cashier', cls: '', cell: e => escapeHtml(e.user) }
  ];
  if (isHQ) columns.push({ head: 'Branch', cls: '', cell: e => escapeHtml(branchLabel(e.branch)) });
  columns.push(
    { head: 'Should have', cls: 'inv-num', cell: e => moneyText(usd(e).expected) + (e.shift.zig ? `<br><small>${moneyText(e.shift.zig.expected, 'ZiG ')}</small>` : '') },
    { head: 'Counted', cls: 'inv-num', cell: e => moneyText(usd(e).counted) + (e.shift.zig ? `<br><small>${moneyText(e.shift.zig.counted, 'ZiG ')}</small>` : '') },
    { head: 'Result', cls: 'inv-num hist-total', cell: result },
    { head: 'Actions', cls: 'inv-actions', cell: e => e.type === 'Shift Close' ? `<button type="button" onclick="reprintShift('${escapeHtml(e.id)}')">Print</button>` : '' }
  );
  document.querySelector('#view-shifts thead').innerHTML = `<tr>${columns.map(c => `<th class="${c.cls}">${c.head}</th>`).join('')}</tr>`;
  document.getElementById('shiftsTableBody').innerHTML = shiftEntries.map(e =>
    `<tr>${columns.map(c => `<td class="${c.cls}" data-label="${c.head}">${c.cell(e)}</td>`).join('')}</tr>`
  ).join('') || `<tr><td class="inv-empty" colspan="${columns.length}">No shifts opened or closed on these dates.</td></tr>`;

  // Over and short, in the base currency, across opening and closing counts
  const diffs = shiftEntries.map(e => Number(usd(e).difference) || 0);
  document.getElementById('shifts-count').textContent = shiftEntries.filter(e => e.type === 'Shift Close').length;
  document.getElementById('shifts-short').textContent = moneyText(diffs.filter(d => d < 0).reduce((a, d) => a - d, 0));
  document.getElementById('shifts-over').textContent = moneyText(diffs.filter(d => d > 0).reduce((a, d) => a + d, 0));
  document.getElementById('shiftsTotals').style.display = '';
}

// ==========================================
// INTERBRANCH TRANSFER LOGIC (FIREBASE)
// ==========================================
async function loadTransferLogs() {
  if (document.getElementById('transStartDate') && !document.getElementById('transStartDate').value) {
     document.getElementById('transStartDate').valueAsDate = new Date();
     if(document.getElementById('transEndDate')) document.getElementById('transEndDate').valueAsDate = new Date();
  }
  const activeBranch = document.getElementById('activeBranch').value;
  
  const startInput = document.getElementById('transStartDate');
  const startStr = startInput ? startInput.value : "";
  const endInput = document.getElementById('transEndDate');
  const endStr = endInput ? endInput.value : "";
  
  const startD = new Date(startStr); startD.setHours(0,0,0,0);
  const endD = new Date(endStr); endD.setHours(23,59,59,999);

  const destSelect = document.getElementById('transferToBranch');
  if(destSelect) {
      destSelect.innerHTML = '<option value="">Select Destination Branch...</option>';
      allBranches.forEach(b => {
        if (b !== activeBranch && b !== "HQ") destSelect.innerHTML += branchOption(b);
      });
  }

  const tBody = document.getElementById('transferLedgerBody');
  if(!tBody) return;
  tBody.innerHTML = '<tr><td colspan="6" style="padding: 15px; text-align: center;">Loading transfers...</td></tr>';
  let sym = (typeof globalBaseSymbol !== 'undefined' && globalBaseSymbol) ? globalBaseSymbol : '$';

  try {
    let queryRef = db.collection('transfers')
      .where('tenantId', '==', currentTenantId())
      .where('date', '>=', startD)
      .where('date', '<=', endD)
      .orderBy('date', 'desc');

    const snapshot = await queryRef.get();
    tBody.innerHTML = '';

    let hasData = false;
    snapshot.forEach(doc => {
      const row = doc.data();
      
      if (activeBranch !== "HQ" && row.from !== activeBranch && row.to !== activeBranch) return;

      hasData = true;
      let isCash = row.type === "Cash";
      let dateStr = row.date ? row.date.toDate().toLocaleString() : "Unknown";

      tBody.innerHTML += `
        <tr style="border-bottom: 1px solid #eee;">
          <td style="padding: 10px; font-size: 0.85rem; color: gray;">${dateStr}</td>
          <td style="padding: 10px; font-weight: bold; color: ${isCash ? '#10b981' : 'var(--text-main)'};">${row.itemName}</td>
          <td style="padding: 10px; text-align: center; font-weight: bold; font-size: 1.1rem;">${isCash ? sym+row.qty.toFixed(2) : row.qty}</td>
          <td style="padding: 10px; color: #ef4444; font-weight: bold;">${row.from}</td>
          <td style="padding: 10px; color: #8b5cf6; font-weight: bold;">${row.to}</td>
          <td style="padding: 10px; color: var(--primary-color); font-weight: bold;">${row.user}</td>
        </tr>
      `;
    });

    if (!hasData) {
       tBody.innerHTML = '<tr><td colspan="6" style="padding: 15px; text-align: center; color: gray;">No transfers found for this period.</td></tr>';
    }
  } catch(e) {
    tBody.innerHTML = `<tr><td colspan="6" style="padding: 15px; color: red;">Error: ${e.message}</td></tr>`;
  }
}

function toggleTransferUI() {
  const typeElement = document.getElementById('transferType');
  const type = typeElement ? typeElement.value : 'Stock';
  
  if (type === 'Stock') {
    if(document.getElementById('transferStockUI')) document.getElementById('transferStockUI').style.display = 'block';
    if(document.getElementById('transferCashUI')) document.getElementById('transferCashUI').style.display = 'none';
    if (globalInventoryData.length === 0) fetchInventory(); 
  } else {
    if(document.getElementById('transferStockUI')) document.getElementById('transferStockUI').style.display = 'none';
    if(document.getElementById('transferCashUI')) document.getElementById('transferCashUI').style.display = 'block';
  }
}

function searchTransferItem() {
  const searchInput = document.getElementById('transferItemSearch');
  const searchTxt = searchInput ? searchInput.value.toLowerCase() : "";
  const resultBox = document.getElementById('transferItemResults');
  if(!resultBox) return;
  
  if (searchTxt.length < 2) {
    resultBox.style.display = 'none';
    return;
  }

  const matches = globalInventoryData.filter(item => 
    item.name.toLowerCase().includes(searchTxt) || item.sku.toLowerCase().includes(searchTxt)
  );

  resultBox.innerHTML = '';
  if (matches.length === 0) {
    resultBox.innerHTML = '<li style="padding: 5px; color: gray;">No items found.</li>';
  } else {
    matches.forEach(m => {
      resultBox.innerHTML += `<li style="padding: 8px; border-bottom: 1px solid #eee; cursor: pointer; background: white;" onclick="selectTransferItem('${m.sku}', '${m.name.replace(/'/g, "\\'")}')"><strong>${m.name}</strong> <small>(Stock: ${m.stock})</small></li>`;
    });
  }
  resultBox.style.display = 'block';
}

function selectTransferItem(sku, name) {
  if(document.getElementById('transferSelectedSku')) document.getElementById('transferSelectedSku').value = sku;
  if(document.getElementById('transferItemSearch')) document.getElementById('transferItemSearch').value = name; 
  if(document.getElementById('transferItemResults')) document.getElementById('transferItemResults').style.display = 'none'; 
}

async function submitTransfer() {
  const transferType = document.getElementById('transferType').value;
  const fromBranch = document.getElementById('activeBranch').value;
  const toBranch = document.getElementById('transferToBranch').value;
  
  if (!toBranch) return alert("Please select a destination branch.");
  if (fromBranch === "HQ") return alert("Choose the shop the stock is coming from first. Main shows all shops together.");

  let sku = "";
  let itemName = "Cash";
  let qty = 0;

  if (transferType === "Cash") {
    qty = parseFloat(document.getElementById('transferCashAmount').value);
    if (!qty || qty <= 0) return alert("Enter a valid cash amount.");
  } else {
    sku = document.getElementById('transferSelectedSku').value;
    itemName = document.getElementById('transferItemSearch').value;
    if (!sku) return alert("Please search and select an item to transfer.");
    const item = globalInventoryData.find(i => i.sku === sku);
    const measured = item && isMeasured(item.unit);
    qty = cleanQty(readAmount('transferQty', !measured));
    if (qty <= 0) return alert(measured ? `Enter how many ${item.unit} to transfer.` : "Enter a valid quantity to transfer, as a whole number.");
  }

  const btn = document.getElementById('btnSaveTransfer');
  if(btn) { btn.innerText = "Processing..."; btn.disabled = true; }

  try {
    const batch = db.batch();

    // ⚡ For stock transfers, check the source item and find (or prepare) the matching item at the destination
    let fromItemRef = null;
    let sourceItem = null;
    let destItemRef = null;
    let destExists = false;
    const currentUser = firebase.auth().currentUser;

    if (!currentUser) throw new Error("You must be signed in to make transfers, not just a PIN.");

    if (transferType === "Stock") {

      fromItemRef = db.collection('products').doc(sku);
      const fromSnap = await fromItemRef.get();
      if (!fromSnap.exists) throw new Error("This item no longer exists. Reload inventory and try again.");
      sourceItem = fromSnap.data();

      if (sourceItem.branch !== fromBranch) throw new Error(`"${sourceItem.name}" belongs to ${sourceItem.branch}, not ${fromBranch}. Search for the item again.`);
      if ((Number(sourceItem.stock) || 0) < qty) throw new Error(`Only ${Number(sourceItem.stock) || 0} of "${sourceItem.name}" in stock at ${fromBranch}.`);

      // Each branch keeps its own copy of a product, matched by barcode if it has one, otherwise by name
      const destItems = db.collection('products').where('tenantId', '==', currentUser.uid).where('branch', '==', toBranch);
      let destSnap = sourceItem.barcode ? await destItems.where('barcode', '==', sourceItem.barcode).limit(1).get() : null;
      if (!destSnap || destSnap.empty) destSnap = await destItems.where('name', '==', sourceItem.name).limit(1).get();

      if (!destSnap.empty) {
        destItemRef = destSnap.docs[0].ref;
        destExists = true;
      } else {
        destItemRef = db.collection('products').doc("SKU-" + Math.random().toString(36).substr(2, 9).toUpperCase());
      }
    }

    const transferRef = db.collection('transfers').doc();
    batch.set(transferRef, {
      date: firebase.firestore.FieldValue.serverTimestamp(),
      type: transferType,
      itemName: itemName,
      sku: sku,
      qty: qty,
      from: fromBranch,
      to: toBranch,
      tenantId: currentUser.uid,
      user: loggedInUser
    });

    if (transferType === "Stock") {
      batch.update(fromItemRef, { stock: firebase.firestore.FieldValue.increment(-qty) });

      if (destExists) {
        batch.update(destItemRef, { stock: firebase.firestore.FieldValue.increment(qty) });
      } else {
        // The destination branch has never stocked this item: create its copy with the same details
        batch.set(destItemRef, {
          name: sourceItem.name,
          barcode: sourceItem.barcode || "",
          category: sourceItem.category || "General",
          unit: sourceItem.unit || "Pcs",
          photo: sourceItem.photo || "",
          costPrice: Number(sourceItem.costPrice) || 0,
          price: Number(sourceItem.price) || 0,
          stock: qty,
          branch: toBranch,
          tenantId: currentUser.uid,
          addedBy: loggedInUser || "Admin",
          transferredFrom: sku,
          dateAdded: firebase.firestore.FieldValue.serverTimestamp()
        });
      }
    } else {
      const finOutRef = db.collection('finance').doc();
      batch.set(finOutRef, {
        date: firebase.firestore.FieldValue.serverTimestamp(),
        type: "Cash Transfer Out",
        paidFrom: "Till",
        amount: qty,
        description: `Cash Transferred to ${toBranch}`,
        branch: fromBranch,
        tenantId: currentUser.uid,
        user: loggedInUser
      });
      
      const finInRef = db.collection('finance').doc();
      batch.set(finInRef, {
        date: firebase.firestore.FieldValue.serverTimestamp(),
        type: "Cash Transfer In",
        paidFrom: "Till",
        amount: qty,
        description: `Cash Received from ${fromBranch}`,
        branch: toBranch,
        tenantId: currentUser.uid,
        user: loggedInUser
      });
    }

    await batch.commit();

    alert("Transfer executed successfully!");
    if(document.getElementById('transferCashAmount')) document.getElementById('transferCashAmount').value = '';
    if(document.getElementById('transferSelectedSku')) document.getElementById('transferSelectedSku').value = '';
    if(document.getElementById('transferItemSearch')) document.getElementById('transferItemSearch').value = '';
    if(document.getElementById('transferQty')) document.getElementById('transferQty').value = '';
    
    fetchInventory();
    loadProducts();
    loadTransferLogs();

  } catch (error) {
    alert("Transfer Error: " + error.message);
  } finally {
    if(btn) { btn.innerText = "Execute Transfer"; btn.disabled = false; }
  }
}

// ==========================================
// BUSINESS INSIGHTS & AI ENGINE (NEW)
// ==========================================
async function loadInsights() {
  const activeBranch = document.getElementById('activeBranch').value;
  let sym = (typeof globalBaseSymbol !== 'undefined' && globalBaseSymbol) ? globalBaseSymbol : '$';
  
  if(document.getElementById('insight-revenue')) document.getElementById('insight-revenue').innerText = "Analyzing...";
  if(document.getElementById('insight-profit')) document.getElementById('insight-profit').innerText = "Analyzing...";
  if(document.getElementById('insight-sales')) document.getElementById('insight-sales').innerText = "Analyzing...";
  if(document.getElementById('insight-lowstock-count')) document.getElementById('insight-lowstock-count').innerText = "Analyzing...";
  if(document.getElementById('insight-ai-advice')) document.getElementById('insight-ai-advice').innerText = "Crunching data patterns...";
  
  try {
    let invQuery = db.collection('products').where('tenantId', '==', currentTenantId());
    if (activeBranch !== "HQ") invQuery = invQuery.where("branch", "==", activeBranch);
    const invSnap = await invQuery.get();
    
    let lowStockItems = [];
    let totalStockValue = 0;
    
    invSnap.forEach(doc => {
      const data = doc.data();
      totalStockValue += (Number(data.costPrice) * Number(data.stock));
      if (Number(data.stock) <= LOW_STOCK_LEVEL) {
        lowStockItems.push(`${data.name} (Only ${data.stock} left)`);
      }
    });

    const startOfToday = new Date();
    startOfToday.setHours(0,0,0,0);
    
    let histQuery = db.collection('history').where('tenantId', '==', currentTenantId()).where('date', '>=', startOfToday);
    if (activeBranch !== "HQ") histQuery = db.collection('history').where('tenantId', '==', currentTenantId()).where('date', '>=', startOfToday).where('branch', '==', activeBranch);
    const histSnap = await histQuery.get();

    let todayRev = 0;
    let todaySalesCount = 0;
    
    histSnap.forEach(doc => {
      if (doc.data().voided) return;
      todayRev += Number(doc.data().totalAmount);
      todaySalesCount++;
    });

    if(document.getElementById('insight-revenue')) document.getElementById('insight-revenue').innerText = sym + todayRev.toFixed(2);
    if(document.getElementById('insight-profit')) document.getElementById('insight-profit').innerText = sym + (todayRev * 0.3).toFixed(2);
    if(document.getElementById('insight-sales')) document.getElementById('insight-sales').innerText = todaySalesCount;
    if(document.getElementById('insight-lowstock-count')) document.getElementById('insight-lowstock-count').innerText = lowStockItems.length;

    let adviceText = `Steady Core POS analysis complete for ${activeBranch}. `;
    if (todaySalesCount > 0) adviceText += `Sales velocity is steady with ${todaySalesCount} transactions today. `;
    else adviceText += `Traffic is currently low. Consider running a flash promotion. `;
    
    if (lowStockItems.length > 5) adviceText += `WARNING: Critical inventory shortage detected. Immediate restock required to prevent revenue loss.`;
    else if (lowStockItems.length > 0) adviceText += `A few items require your attention for restocking.`;
    else adviceText += `Inventory levels are perfectly optimal.`;

    if(document.getElementById('insight-ai-advice')) document.getElementById('insight-ai-advice').innerText = adviceText;

    const listEl = document.getElementById('insight-lowstock-list');
    if(listEl) {
        listEl.innerHTML = '';
        if (lowStockItems.length === 0) {
          listEl.innerHTML = '<li>All inventory is healthy. No items below minimum threshold.</li>';
        } else {
          lowStockItems.forEach(item => {
            listEl.innerHTML += `<li><strong style="color: #ef4444;">Restock Required:</strong> ${item}</li>`;
          });
        }
    }

  } catch (e) {
    if(document.getElementById('insight-ai-advice')) document.getElementById('insight-ai-advice').innerText = "AI Analysis failed to connect: " + e.message;
  }
}

// ==========================================
// DASHBOARD & CHART LOGIC
// ==========================================
let salesChartInstance = null;

function renderSalesChart(labels, dataPoints) {
  const canvasElement = document.getElementById('salesTrendChart');
  if (!canvasElement) return;

  if (typeof Chart === 'undefined') {
    canvasElement.parentElement.innerHTML = '<div style="display:flex; height:100%; align-items:center; justify-content:center; color:#9ca3af; font-style:italic; font-weight:500;">📊 Chart waiting for network connection...</div>';
    return;
  }

  const ctx = canvasElement.getContext('2d');
  if (salesChartInstance) salesChartInstance.destroy();

  const gradient = ctx.createLinearGradient(0, 0, 0, 250);
  gradient.addColorStop(0, 'rgba(0, 136, 255, 0.45)'); 
  gradient.addColorStop(1, 'rgba(0, 136, 255, 0.0)'); 

  salesChartInstance = new Chart(ctx, {
    type: 'line',
    data: {
      labels: labels,
      datasets: [{
        label: 'Daily Revenue',
        data: dataPoints,
        borderColor: '#0088ff', 
        backgroundColor: gradient,
        borderWidth: 3,
        pointBackgroundColor: '#ffffff',
        pointBorderColor: '#041229', 
        pointBorderWidth: 2,
        pointRadius: 4,
        pointHoverRadius: 7,
        fill: true,
        tension: 0.4 
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false }, 
        tooltip: {
          backgroundColor: '#041229', padding: 12, titleFont: { size: 13, family: 'Inter' }, bodyFont: { size: 15, weight: 'bold', family: 'Inter' },
          displayColors: false, callbacks: { label: function(context) { return 'Revenue: ' + globalBaseSymbol + Number(context.raw).toFixed(2); } }
        }
      },
      scales: {
        x: { grid: { display: false }, ticks: { font: { family: 'Inter' }, color: '#9ca3af' } },
        y: { border: { display: false }, grid: { color: '#f1f5f9' }, ticks: { font: { family: 'Inter', weight: '500' }, color: '#6b7280', callback: function(value) { return globalBaseSymbol + value; } } }
      }
    }
  });
}

// ==========================================
// CORE DATA-FETCHING FUNCTIONS (TENANT-FILTERED)
// ==========================================

// Shows why a screen couldn't load. A missing Firestore index comes with a link that creates it.
function showLoadError(boxId, error) {
  const box = document.getElementById(boxId);
  box.style.display = error ? 'block' : 'none';
  if (!error) return;
  const link = (String(error.message).match(/https:\/\/console\.firebase\.google\.com\S+/) || [])[0];
  box.textContent = link
    ? "This screen needs a one-time setup in Firebase. Open the link, click Create, wait until it says Enabled, then come back here: "
    : "Could not load: " + error.message;
  if (link) {
    const a = document.createElement('a');
    a.href = link;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = "Create the index";
    box.appendChild(a);
  }
}

let dashboardLoadId = 0; // so a slow, older load can't overwrite a newer one

async function loadDashboardUI() {
  const currentUser = firebase.auth().currentUser;
  if (!currentUser) return;
  const loadId = ++dashboardLoadId;
  updateQuickAddBranches();

  const activeBranchElement = document.getElementById('activeBranch');
  const activeBranch = activeBranchElement ? activeBranchElement.value : "HQ";
  
  if(document.getElementById('dash-today-rev')) document.getElementById('dash-today-rev').innerText = "...";
  if(document.getElementById('dash-today-cogs')) document.getElementById('dash-today-cogs').innerText = "...";
  if(document.getElementById('dash-today-profit')) document.getElementById('dash-today-profit').innerText = "...";

  try {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const sevenDaysAgo = new Date(startOfToday);
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6); 

    // Newest first, and filtered by branch below, so every branch shares one Firestore index with Transaction History
    const snapshot = await db.collection('history')
      .where('tenantId', '==', currentUser.uid)
      .where('date', '>=', sevenDaysAgo)
      .orderBy('date', 'desc')
      .get();
    if (loadId !== dashboardLoadId) return;
    showLoadError('dashError', null);

    let chartLabels = [];
    let chartData = [0, 0, 0, 0, 0, 0, 0];

    for (let i = 6; i >= 0; i--) {
        let d = new Date(startOfToday);
        d.setDate(d.getDate() - i);
        let dayName = d.toLocaleDateString('en-US', { weekday: 'short' });
        if (i === 0) dayName = "Today";
        chartLabels.push(dayName);
    }

    let todayRev = 0;
    let todayCOGS = 0;

    snapshot.forEach(doc => {
        const data = doc.data({ serverTimestamps: 'estimate' }); // counts sales still waiting to upload
        if (!data.date) return;
        if (activeBranch !== "HQ" && data.branch !== activeBranch) return;
        if (data.voided) return;

        const docDate = data.date.toDate();
        const docTotal = Number(data.totalAmount) || 0;

        const diffTime = startOfToday.getTime() - new Date(docDate.getFullYear(), docDate.getMonth(), docDate.getDate()).getTime();
        const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));
        const bucketIndex = 6 - diffDays; 

        if (bucketIndex >= 0 && bucketIndex <= 6) {
            chartData[bucketIndex] += docTotal;
        }

        if (docDate >= startOfToday) {
            todayRev += docTotal;
            if (data.cart && Array.isArray(data.cart)) {
                data.cart.forEach(item => {
                    todayCOGS += (Number(item.cost) || 0) * (Number(item.quantity) || 1);
                });
            }
        }
    });

    renderSalesChart(chartLabels, chartData);

    let todayProfit = todayRev - todayCOGS;

    if(document.getElementById('dash-today-rev')) document.getElementById('dash-today-rev').innerText = todayRev.toFixed(2);
    if(document.getElementById('dash-today-cogs')) document.getElementById('dash-today-cogs').innerText = todayCOGS.toFixed(2);
    
    const profitEl = document.getElementById('dash-today-profit');
    if(profitEl) {
        profitEl.innerText = todayProfit.toFixed(2);
        profitEl.style.color = todayProfit >= 0 ? "var(--primary-color)" : "#ef4444";
    }

  } catch(e) {
     if (loadId !== dashboardLoadId) return;
     console.error("Dashboard Error: ", e);
     showLoadError('dashError', e);
     if(document.getElementById('dash-today-rev')) document.getElementById('dash-today-rev').innerText = "-";
     if(document.getElementById('dash-today-cogs')) document.getElementById('dash-today-cogs').innerText = "-";
     if(document.getElementById('dash-today-profit')) document.getElementById('dash-today-profit').innerText = "-";
  }
}

// ==========================================
// P&L LOAD FUNCTION
// ==========================================
async function loadPnLData() {
  const activeBranch = document.getElementById('activeBranch').value;

  if(document.getElementById('pnl-revenue')) document.getElementById('pnl-revenue').innerText = "...";
  if(document.getElementById('pnl-cogs')) document.getElementById('pnl-cogs').innerText = "...";
  if(document.getElementById('pnl-expenses')) document.getElementById('pnl-expenses').innerText = "...";
  if(document.getElementById('pnl-net')) document.getElementById('pnl-net').innerText = "...";

  try {
    const startInput = document.getElementById('pnlStartDate');
    const startStr = startInput ? startInput.value : "";
    const endInput = document.getElementById('pnlEndDate');
    const endStr = endInput ? endInput.value : "";
    
    // Filtered by branch below, so this shares its Firestore indexes with Transaction History and Finance
    const filters = [];
    if (startStr) filters.push(['>=', new Date(startStr + 'T00:00:00')]);
    if (endStr) filters.push(['<=', new Date(endStr + 'T23:59:59.999')]);
    let histQuery = db.collection('history').where('tenantId', '==', currentTenantId()).orderBy('date', 'desc');
    filters.forEach(([comparison, date]) => { histQuery = histQuery.where('date', comparison, date); });

    const histSnap = await histQuery.get();
    let totalRev = 0;
    let totalCOGS = 0;

    histSnap.forEach(doc => {
      const data = doc.data();
      if (data.voided || (activeBranch !== "HQ" && data.branch !== activeBranch)) return;
      totalRev += Number(data.totalAmount) || 0;
      if (data.cart && Array.isArray(data.cart)) {
          data.cart.forEach(item => {
              totalCOGS += (Number(item.cost) || 0) * (Number(item.quantity) || 1);
          });
      }
    });

    const entries = await fetchFinance(activeBranch, filters);
    const totalExpenses = entries
      .filter(e => e.type === 'Expense' && !e.voided && !isBranchTransfer(e))
      .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
    showLoadError('pnlError', null);

    let netProfit = totalRev - totalCOGS - totalExpenses;

    if(document.getElementById('pnl-revenue')) document.getElementById('pnl-revenue').innerText = totalRev.toFixed(2);
    if(document.getElementById('pnl-cogs')) document.getElementById('pnl-cogs').innerText = totalCOGS.toFixed(2);
    if(document.getElementById('pnl-expenses')) document.getElementById('pnl-expenses').innerText = totalExpenses.toFixed(2);
    
    const netEl = document.getElementById('pnl-net');
    if(netEl) {
        netEl.innerText = netProfit.toFixed(2);
        netEl.style.color = netProfit >= 0 ? "var(--primary-color)" : "#ef4444";
    }

  } catch(e) {
    ['pnl-revenue', 'pnl-cogs', 'pnl-expenses', 'pnl-net'].forEach(id => { document.getElementById(id).innerText = "-"; });
    showLoadError('pnlError', e);
  }
}

// ==========================================
// HISTORICAL DATA MIGRATION FUNCTIONS
// ==========================================
function downloadTemplate() {
    const csvContent = "data:text/csv;charset=utf-8,Client Name,Entity Type (Individual/SME),ID Number,Phone,Unit,Group Name,Product Name,Original Principal,Current Balance,First Repayment Date (YYYY-MM-DD)\nJohn Doe,Individual,63-1234567A00,0771234567,1,,Hire Purchase: Long-Term,500,450,2026-05-01";
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", "SteadyCore_POS_Migration_Template.csv");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

function importLegacyCSV(event) {
    const file = event.target.files[0];
    if (!file) return;
    alert(`File "${file.name}" selected.\n\nSteady Core POS will process these records in the background, reconstruct the amortization schedules based on the assigned Product Factory rules, and route the GL 3000 opening balances to bypass live cash.`);
    event.target.value = ""; 
}

// ==========================================
// EXPORT INVENTORY TO EXCEL (CSV FORMAT)
// ==========================================
function exportInventoryToExcel() {
  if (globalInventoryData.length === 0) return alert("There are no products to export.");
  const showCosts = canManageStock(); // cashiers get the list without cost and profit
  const activeBranch = document.getElementById('activeBranch').value;

  const quote = text => `"${String(text).replace(/"/g, '""')}"`;
  // A leading = + - or @ would make Excel run the text as a formula
  const textCell = text => quote(/^[=+\-@]/.test(text) ? "'" + text : text);
  // Written as ="..." so Excel keeps leading zeros and doesn't turn long barcodes into 6E+12
  const codeCell = code => /^\d+$/.test(code) ? quote(`="${code}"`) : textCell(code);

  const columns = [
    ["Item Name", i => textCell(i.name)],
    ["Category", i => textCell(i.category)],
    ["Barcode", i => codeCell(i.barcode)],
    ["SKU", i => textCell(i.sku)],
    ["Branch", i => textCell(i.branch)],
    ["Stock Level", i => i.stock],
    ["Unit", i => i.unit],
    ["Cost Price", i => i.cost.toFixed(2), true],
    ["Selling Price", i => i.price.toFixed(2)],
    ["Profit Per Unit", i => i.profit.toFixed(2), true],
    ["Date Added", i => textCell(i.dateAdded)],
    ["Added By", i => textCell(i.addedBy)]
  ].filter(([, , isCost]) => showCosts || !isCost);

  const rows = [columns.map(([head]) => head).join(",")];
  globalInventoryData.forEach(item => rows.push(columns.map(([, cell]) => cell(item)).join(",")));

  // The ﻿ mark tells Excel the file is UTF-8, so accented names show correctly
  const url = URL.createObjectURL(new Blob(["﻿" + rows.join("\r\n")], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `SteadyCore_POS_Inventory_${activeBranch}_${new Date().toISOString().split('T')[0]}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function registerBusiness() {
    const email = document.getElementById('regEmail').value.trim();
    const password = document.getElementById('regPassword').value.trim();
    const bName = document.getElementById('regBusinessName').value.trim();
    const phone = document.getElementById('regPhone').value.trim();
    const shopName = document.getElementById('regShopName').value.trim();

    if (!email || !password || !bName) return alert("Enter the business name, email and password.");
    const nameProblem = shopName && branchNameProblem(shopName);
    if (nameProblem) return alert(nameProblem);

    try {
        // The account check (checkShopAccess) records the business in `tenants` on the free
        // trial, using these details, and then the shop opens
        pendingRegistration = { businessName: bName, whatsapp: phone };
        pendingShopName = shopName;
        const userCredential = await firebase.auth().createUserWithEmailAndPassword(email, password);
        localStorage.removeItem('posPinLocked'); // the new owner goes straight in, even where another shop's till was locked
        await checkShopAccess(userCredential.user);
    } catch (error) {
        pendingRegistration = null;
        pendingShopName = '';
        console.error("Registration Error:", error);
        alert("Registration Failed: " + error.message);
    }
}
// ==========================================
// SUPER ADMIN MODULE: client onboarding
// ==========================================
// Only the emails in STEADY_SUPER_ADMINS (top of this file) see this module. Signed in with
// that email it opens straight away; on an Admin staff PIN it asks for that email's password
// first, and cashiers never see it. The Firestore rules enforce the same email list.
// It manages the `tenants` collection: one record per client shop, named by the shop's
// login uid, with status pending / active / suspended, plan (trial / starter / business / pro),
// branches paid for, paid-until date and notes. It also confirms "I sent EcoCash myself"
// payments (`paymentClaims`) and shows Paynow payments that need a look (`payments`).

let saTenants = [];
let saFilter = 'all';
let saEditingId = null;
let saStopListener = null;
let saUnlocked = false; // the password was entered during this PIN session
let saClaims = [];
let saReview = [];
let saStopClaims = null;
let saStopReview = null;

// This device is signed in with a super admin email
function canSeeSuperAdmin() {
  const u = firebase.auth().currentUser;
  return !!u && !isTillDevice() && isSuperAdminEmail(u.email); // never on a linked till
}

// ...and the person at the till is the owner (email sign-in) or on an Admin PIN
function canOpenSuperAdmin() {
  return canSeeSuperAdmin() && (!isPinLocked() || currentUserRole === 'Admin');
}

// Runs whenever someone signs in, logs in on a PIN or logs out: the module locks again
function refreshSuperAdminNav() {
  const nav = document.getElementById('nav-superadmin');
  if (!nav) return;
  saUnlocked = false;
  if (saStopListener) { saStopListener(); saStopListener = null; }
  if (saStopClaims) { saStopClaims(); saStopClaims = null; }
  if (saStopReview) { saStopReview(); saStopReview = null; }
  if (typeof saStopPayments === 'function') saStopPayments();
  document.getElementById('view-superadmin').style.display = 'none';
  nav.classList.remove('active');
  nav.style.display = canOpenSuperAdmin() ? 'block' : 'none';
}

function openSuperAdmin() {
  const user = firebase.auth().currentUser;
  if (!user) return;
  const locked = isPinLocked() && !saUnlocked;
  const confirmed = user.emailVerified;
  document.getElementById('saLock').style.display = locked ? 'block' : 'none';
  document.getElementById('saLockEmail').textContent = user.email;
  document.getElementById('saVerify').style.display = !locked && !confirmed ? 'block' : 'none';
  document.getElementById('saBody').style.display = !locked && confirmed ? '' : 'none';
  document.getElementById('saAddBtn').style.display = !locked && confirmed ? '' : 'none';
  if (locked) { document.getElementById('saLockPassword').focus(); return; }
  if (!confirmed || saStopListener) return;

  // Kept live: new registrations appear as they happen
  saStopListener = db.collection('tenants').onSnapshot(snap => {
    saTenants = snap.docs.map(d => Object.assign({ id: d.id }, d.data()));
    saRender();
  }, err => {
    saStopListener = null;
    document.getElementById('saRows').innerHTML = `<tr><td colspan="6" class="sa-empty">Could not load clients: ${escapeHtml(err.message)}<br>If you just confirmed your email, sign out and in again.</td></tr>`;
  });

  // EcoCash payments shops say they sent, waiting for a check against Steady Core's EcoCash messages
  saStopClaims = db.collection('paymentClaims').where('status', '==', 'pending').onSnapshot(snap => {
    saClaims = snap.docs.map(d => Object.assign({ id: d.id }, d.data()));
    saRenderClaims();
  }, err => console.warn('Could not load EcoCash payments:', err.message));
  // Paynow payments whose amount didn't match: rare, sorted out by hand
  saStopReview = db.collection('payments').where('status', '==', 'review').onSnapshot(snap => {
    saReview = snap.docs.map(d => Object.assign({ id: d.id }, d.data()));
    saRenderClaims();
  }, err => console.warn('Could not load Paynow payments:', err.message));
  saWatchPayments(); // every payment received, with the period it paid for
}

// On a staff PIN: check the super admin email's password with Firebase before opening
async function saUnlock(event) {
  event.preventDefault();
  const user = firebase.auth().currentUser;
  const input = document.getElementById('saLockPassword');
  const btn = document.getElementById('saLockBtn');
  btn.disabled = true;
  try {
    const credential = firebase.auth.EmailAuthProvider.credential(user.email, input.value);
    await user.reauthenticateWithCredential(credential);
    saUnlocked = true;
    input.value = '';
    openSuperAdmin();
  } catch (e) {
    const wrong = ['auth/wrong-password', 'auth/invalid-credential', 'auth/invalid-login-credentials'].includes(e.code);
    alert(wrong ? "Wrong password." : "Could not unlock: " + e.message);
  } finally {
    btn.disabled = false;
  }
}

function saDate(ts) {
  if (!ts) return null;
  if (ts.toDate) return ts.toDate();
  const d = new Date(ts);
  return isNaN(d) ? null : d;
}

function saFmtDate(ts) {
  const d = saDate(ts);
  return d ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
}

function saFmtAgo(ts) {
  const d = saDate(ts);
  if (!d) return 'Never';
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 30) return days + ' days ago';
  return saFmtDate(ts);
}

// <input type="date"> value ⇄ Firestore Timestamp (end of that day, local time)
function saDateInput(ts) {
  const d = saDate(ts);
  if (!d) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function saTimestamp(value) {
  if (!value) return null;
  const [y, m, d] = value.split('-').map(Number);
  return firebase.firestore.Timestamp.fromDate(new Date(y, m - 1, d, 23, 59, 59));
}

// The paid-until date has passed: in the 3-day grace period, or locked
function saIsOverdue(t) {
  const kind = billingState(t).kind;
  return t.status === 'active' && (kind === 'grace' || kind === 'expired');
}

function saMe() {
  return firebase.auth().currentUser.email.toLowerCase();
}

function saStamp() {
  return { updatedAt: firebase.firestore.FieldValue.serverTimestamp(), updatedBy: saMe() };
}

function saSetFilter(value) {
  saFilter = value;
  if (typeof saShowTab === 'function' && document.getElementById('saClientsTab')) saShowTab('clients');
  document.querySelectorAll('#saChips .sa-chip').forEach(c => c.setAttribute('aria-pressed', String(c.dataset.filter === value)));
  saRender();
}

const SA_STATUS_ORDER = { pending: 0, active: 1, suspended: 2 };
const SA_STATUS_LABEL = { pending: 'Waiting', active: 'Active', suspended: 'Suspended' };

function saMatchesFilter(t) {
  if (saFilter === 'all') return true;
  if (saFilter === 'overdue') return saIsOverdue(t);
  if (saFilter === 'trial') return t.status === 'active' && billingState(t).kind === 'trial';
  if (saFilter === 'paying') return t.status === 'active' && billingState(t).kind === 'paid';
  return t.status === saFilter;
}

function saRender() {
  const counts = { pending: 0, suspended: 0, overdue: 0, trial: 0, paying: 0 };
  saTenants.forEach(t => {
    if (counts[t.status] !== undefined) counts[t.status]++;
    if (saIsOverdue(t)) counts.overdue++;
    if (t.status === 'active' && billingState(t).kind === 'trial') counts.trial++;
    if (t.status === 'active' && billingState(t).kind === 'paid') counts.paying++;
  });
  document.getElementById('saStatTrial').textContent = counts.trial;
  document.getElementById('saStatPaying').textContent = counts.paying;
  document.getElementById('saStatSuspended').textContent = counts.suspended;
  document.getElementById('saStatOverdue').textContent = counts.overdue;
  saRenderNav();
  saRenderMigrate();

  const search = document.getElementById('saSearch').value.trim().toLowerCase();
  const rows = saTenants
    .filter(saMatchesFilter)
    .filter(t => !search || [t.businessName, t.email, t.whatsapp, t.plan, t.notes]
      .some(v => String(v || '').toLowerCase().includes(search)))
    .sort((a, b) => ((SA_STATUS_ORDER[a.status] ?? 9) - (SA_STATUS_ORDER[b.status] ?? 9))
      || ((saDate(b.createdAt) || 0) - (saDate(a.createdAt) || 0)));

  const body = document.getElementById('saRows');
  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="6" class="sa-empty">${saTenants.length ? 'No clients match.' : 'No clients yet. New registrations appear here.'}</td></tr>`;
    return;
  }

  body.innerHTML = rows.map(t => {
    const id = escapeHtml(t.id);
    const wa = whatsappLink(t.whatsapp);
    const contact = [
      escapeHtml(t.email),
      t.whatsapp ? (wa ? `<a href="${escapeHtml(wa)}" target="_blank" rel="noopener">💬 ${escapeHtml(t.whatsapp)}</a>` : escapeHtml(t.whatsapp)) : ''
    ].filter(Boolean).join(' · ');
    const notes = [
      t.status === 'suspended' && t.suspendedReason ? 'Suspended: ' + escapeHtml(t.suspendedReason) : '',
      t.notes ? '📝 ' + escapeHtml(t.notes) : '',
      t.legacy ? 'Existing shop before approvals' : ''
    ].filter(Boolean).map(n => `<div class="sa-meta">${n}</div>`).join('');

    let actions = '';
    if (t.status === 'pending') actions += `<button class="sa-btn go" onclick="saAction('approve','${id}')">Approve</button>`;
    if (t.status === 'suspended') actions += `<button class="sa-btn go" onclick="saAction('reactivate','${id}')">Reactivate</button>`;
    if (t.status === 'active') actions += `<button class="sa-btn stop" onclick="saAction('suspend','${id}')">Suspend</button>`;
    if (!t.billingExempt) actions += `<button class="sa-btn go" onclick="saOpenRecord('${id}')">Record payment</button><button class="sa-btn" onclick="saShowShopPayments('${id}')">Payments</button>`;
    actions += `<button class="sa-btn" onclick="saOpenEdit('${id}')">Edit</button>`;

    const late = saIsOverdue(t);
    const state = billingState(t);
    const when = t.billingExempt ? '—' : saFmtDate(t.paidUntil);
    const lateNote = !late ? '' : state.kind === 'grace' ? `In grace: locks in ${state.daysLeft} day${state.daysLeft === 1 ? '' : 's'}` : 'Locked: not paid';
    return `<tr>
      <td><div class="sa-name">${escapeHtml(t.businessName || '(no name)')}</div><div class="sa-meta">${contact}</div>${notes}</td>
      <td data-label="Status"><span class="sa-badge ${escapeHtml(t.status)}">${escapeHtml(SA_STATUS_LABEL[t.status] || t.status)}</span></td>
      <td data-label="Plan">${escapeHtml(planLabel(t))}${t.production ? `<div class="sa-meta">${t.production === 'poultry' ? '🐔 Poultry' : '🏭 Production'}</div>` : ''}</td>
      <td data-label="Paid until" class="${late ? 'sa-late' : ''}">${when}${late ? `<div class="sa-meta sa-late">${lateNote}</div>` : ''}<div class="sa-meta" data-last-paid="${id}"></div></td>
      <td data-label="Registered">${saFmtDate(t.createdAt)}<div class="sa-meta">Seen: ${saFmtAgo(t.lastSeenAt)}</div></td>
      <td class="sa-actions">${actions}</td>
    </tr>`;
  }).join('');
  saRenderLastPaid();
}

async function saAction(action, id) {
  const t = saTenants.find(x => x.id === id);
  if (!t) return;
  const name = t.businessName || t.email;
  const ref = db.collection('tenants').doc(id);
  try {
    if (action === 'approve') {
      if (!confirm(`Approve ${name}? The shop can start using Steady Core POS straight away.`)) return;
      await ref.update(Object.assign({ status: 'active', approvedAt: firebase.firestore.FieldValue.serverTimestamp(), approvedBy: saMe() }, saStamp()));
    } else if (action === 'reactivate') {
      if (!confirm(`Reactivate ${name}?`)) return;
      await ref.update(Object.assign({ status: 'active', suspendedReason: firebase.firestore.FieldValue.delete() }, saStamp()));
    } else if (action === 'suspend') {
      if (id === firebase.auth().currentUser.uid) return alert("You can't suspend your own shop.");
      const reason = prompt(`Suspend ${name}?\n\nEvery till in this shop is locked at once, and sales made offline will not upload until you reactivate it.\n\nReason (shown to the shop):`, saIsOverdue(t) ? 'Subscription payment overdue' : '');
      if (reason === null) return;
      await ref.update(Object.assign({ status: 'suspended', suspendedReason: reason.trim(), suspendedAt: firebase.firestore.FieldValue.serverTimestamp(), suspendedBy: saMe() }, saStamp()));
    }
  } catch (e) {
    alert("Could not save: " + e.message);
  }
}

function saToggleReason() {
  document.getElementById('saEditReasonWrap').style.display = document.getElementById('saEditStatus').value === 'suspended' ? '' : 'none';
}

function saOpenEdit(id) {
  const t = saTenants.find(x => x.id === id);
  if (!t) return;
  saEditingId = id;
  document.getElementById('saEditTitle').textContent = t.businessName || 'Edit client';
  document.getElementById('saEditSub').textContent = `${t.email || ''} · registered ${saFmtDate(t.createdAt)}${t.approvedBy ? ' · approved by ' + t.approvedBy : ''}`;
  document.getElementById('saEditName').value = t.businessName || '';
  document.getElementById('saEditWhatsapp').value = t.whatsapp || '';
  document.getElementById('saEditStatus').value = t.status || 'pending';
  document.getElementById('saEditPlan').value = billingStarted(t) && !t.billingExempt ? t.plan : '';
  document.getElementById('saEditBranches').value = Math.max(1, Number(t.branchesPaid) || 1);
  document.getElementById('saEditExempt').checked = t.billingExempt === true;
  document.getElementById('saEditPaidUntil').value = saDateInput(t.paidUntil);
  document.getElementById('saEditReason').value = t.suspendedReason || '';
  document.getElementById('saEditNotes').value = t.notes || '';
  document.getElementById('saEditProduction').value = t.production || '';
  saToggleReason();
  document.getElementById('saEditDialog').showModal();
}

async function saSaveEdit(event) {
  event.preventDefault();
  const t = saTenants.find(x => x.id === saEditingId);
  if (!t) return document.getElementById('saEditDialog').close();

  const status = document.getElementById('saEditStatus').value;
  if (status === 'suspended' && saEditingId === firebase.auth().currentUser.uid) return alert("You can't suspend your own shop.");
  const update = Object.assign({
    businessName: document.getElementById('saEditName').value.trim(),
    whatsapp: document.getElementById('saEditWhatsapp').value.trim(),
    status: status,
    paidUntil: saTimestamp(document.getElementById('saEditPaidUntil').value),
    billingExempt: document.getElementById('saEditExempt').checked,
    production: document.getElementById('saEditProduction').value,
    notes: document.getElementById('saEditNotes').value.trim()
  }, saStamp());
  const plan = document.getElementById('saEditPlan').value;
  if (plan) {
    update.plan = plan;
    update.branchesPaid = Math.max(1, Math.floor(Number(document.getElementById('saEditBranches').value)) || 1);
  }
  if (!update.billingExempt && billingStarted(Object.assign({}, t, update)) && !update.paidUntil) {
    return alert("Set the paid-until date (or the trial's end date). Without one the shop is locked.");
  }
  if (status === 'suspended') {
    update.suspendedReason = document.getElementById('saEditReason').value.trim();
    if (t.status !== 'suspended') { update.suspendedAt = firebase.firestore.FieldValue.serverTimestamp(); update.suspendedBy = saMe(); }
  } else {
    update.suspendedReason = firebase.firestore.FieldValue.delete();
  }
  if (status === 'active' && !t.approvedAt) {
    update.approvedAt = firebase.firestore.FieldValue.serverTimestamp();
    update.approvedBy = saMe();
  }

  const btn = document.getElementById('saEditSave');
  btn.disabled = true;
  try {
    await db.collection('tenants').doc(saEditingId).update(update);
    document.getElementById('saEditDialog').close();
  } catch (e) {
    alert("Could not save: " + e.message);
  } finally {
    btn.disabled = false;
  }
}

function saOpenAdd() {
  document.getElementById('saAddForm').reset();
  saAddPlanChanged();
  document.getElementById('saAddMsg').textContent = '';
  document.getElementById('saAddPassword').value = 'SC-' + Math.random().toString(36).slice(2, 8).toUpperCase();
  document.getElementById('saAddDialog').showModal();
}

async function saSaveAdd(event) {
  event.preventDefault();
  const name = document.getElementById('saAddName').value.trim();
  const email = document.getElementById('saAddEmail').value.trim();
  const password = document.getElementById('saAddPassword').value;
  const msg = document.getElementById('saAddMsg');
  const btn = document.getElementById('saAddSave');
  btn.disabled = true;
  msg.textContent = 'Creating the shop login…';

  // The client's login is created in a separate Firebase instance, so you stay signed in here
  const helper = firebase.initializeApp(STEADY_FIREBASE_CONFIG, 'onboarding-' + Date.now());
  let uid;
  try {
    await helper.auth().setPersistence(firebase.auth.Auth.Persistence.NONE);
    const cred = await helper.auth().createUserWithEmailAndPassword(email, password);
    uid = cred.user.uid;
    await helper.auth().signOut();
  } catch (e) {
    msg.textContent = e.code === 'auth/email-already-in-use' ? 'That email already has a login.' : e.message;
    btn.disabled = false;
    helper.delete().catch(() => {});
    return;
  }
  helper.delete().catch(() => {});

  const plan = document.getElementById('saAddPlan').value;
  const paidUntil = saTimestamp(document.getElementById('saAddPaidUntil').value)
    || firebase.firestore.Timestamp.fromDate(new Date(Date.now() + (plan === 'trial' ? TRIAL_DAYS : PERIOD_DAYS) * DAY_MS));
  try {
    await db.collection('tenants').doc(uid).set({
      businessName: name,
      email: email,
      whatsapp: document.getElementById('saAddWhatsapp').value.trim(),
      status: 'active',
      legacy: false,
      plan,
      branchesPaid: plan === 'trial' ? 0 : Math.max(1, Math.floor(Number(document.getElementById('saAddBranches').value)) || 1),
      paidUntil,
      notes: document.getElementById('saAddNotes').value.trim(),
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      onboardedBy: saMe(),
      approvedAt: firebase.firestore.FieldValue.serverTimestamp(),
      approvedBy: saMe()
    });
    document.getElementById('saAddDialog').close();
    alert(`${name} is ready to use Steady Core POS.\n\nSend the client these login details:\nEmail: ${email}\nPassword: ${password}`);
  } catch (e) {
    // The login exists but has no shop record: it shows up as "Waiting" when the client first signs in
    msg.textContent = 'The login was created but the shop record could not be saved: ' + e.message;
  } finally {
    btn.disabled = false;
  }
}

// The onboarding form: with no date typed in, a trial ends TRIAL_DAYS from today and a paid plan PERIOD_DAYS
function saAddPlanChanged() {
  const trial = document.getElementById('saAddPlan').value === 'trial';
  document.getElementById('saAddBranchesWrap').style.display = trial ? 'none' : '';
  document.getElementById('saAddPaidHint').textContent = `Leave empty for ${trial ? TRIAL_DAYS : PERIOD_DAYS} days from today.`;
}

function saRenderNav() {
  const waiting = saTenants.filter(t => t.status === 'pending').length + saClaims.length + saReview.length;
  document.getElementById('nav-superadmin').textContent = waiting ? `🛡️ Super Admin (${waiting})` : '🛡️ Super Admin';
}

// ---------- Moving shops from before billing onto the free trial (done once) ----------
function saShopsToMove() {
  return saTenants.filter(t => !billingStarted(t));
}

function saRenderMigrate() {
  const box = document.getElementById('saMigrate');
  const shops = saShopsToMove();
  box.style.display = shops.length ? '' : 'none';
  document.getElementById('saMigrateCount').textContent = shops.length;
}

async function saStartBilling() {
  const shops = saShopsToMove();
  if (!shops.length) return;
  const ours = shops.filter(t => isSuperAdminEmail(t.email));
  const clients = shops.filter(t => !isSuperAdminEmail(t.email));
  if (!confirm(`Move ${clients.length} client shop${clients.length === 1 ? '' : 's'} onto the new plans?\n\nEach one gets a fresh ${TRIAL_DAYS}-day free trial from now, with every feature. Shops waiting for approval are opened. Suspended shops stay suspended.\n\n${ours.length ? ours.length + " Steady Core shop(s) (super admin emails) are marked 'no charge'.\n\n" : ''}After this, publish the new firestore.rules.`)) return;
  const until = firebase.firestore.Timestamp.fromDate(new Date(Date.now() + TRIAL_DAYS * DAY_MS));
  try {
    for (let i = 0; i < shops.length; i += 400) {
      const batch = db.batch();
      shops.slice(i, i + 400).forEach(t => {
        const ref = db.collection('tenants').doc(t.id);
        if (isSuperAdminEmail(t.email)) return batch.update(ref, Object.assign({ billingExempt: true }, saStamp()));
        const update = Object.assign({ plan: 'trial', paidUntil: until, branchesPaid: 0, oldPlan: t.plan || '' }, saStamp());
        if (t.status === 'pending') Object.assign(update, { status: 'active', approvedAt: firebase.firestore.FieldValue.serverTimestamp(), approvedBy: saMe() });
        batch.update(ref, update);
      });
      await batch.commit();
    }
    alert(`Done. ${clients.length} shop${clients.length === 1 ? ' is' : 's are'} on the free trial until ${saFmtDate(until)}.\n\nNow publish the new firestore.rules in the Firebase console.`);
  } catch (e) {
    alert("Could not move every shop: " + e.message);
  }
}

// ---------- Payments to confirm ----------
function saRenderClaims() {
  saRenderNav();
  const wrap = document.getElementById('saClaimsWrap');
  const items = saClaims.slice().sort((a, b) => (saDate(a.createdAt) || 0) - (saDate(b.createdAt) || 0));
  document.getElementById('saStatClaims').textContent = items.length + saReview.length;
  wrap.style.display = items.length || saReview.length ? '' : 'none';
  document.getElementById('saClaimRows').innerHTML = items.map(c => {
    const plan = STEADY_PLANS[c.plan];
    return `<tr>
      <td><div class="sa-name">${escapeHtml(c.businessName || c.email)}</div><div class="sa-meta">${escapeHtml(c.email)}</div></td>
      <td>${escapeHtml(plan ? plan.name : c.plan)} × ${Number(c.branches)}</td>
      <td><b>${money(c.amount)}</b></td>
      <td><b>${escapeHtml(c.ecocashReference)}</b><div class="sa-meta">from ${escapeHtml(c.senderPhone || '—')}</div></td>
      <td>${saFmtAgo(c.createdAt)}</td>
      <td class="sa-actions"><button class="sa-btn go" onclick="saConfirmClaim('${escapeHtml(c.id)}')">Confirm</button><button class="sa-btn stop" onclick="saRejectClaim('${escapeHtml(c.id)}')">Reject</button></td>
    </tr>`;
  }).join('') + saReview.map(p => `<tr>
      <td><div class="sa-name">${escapeHtml(p.businessName || p.tenantId)}</div><div class="sa-meta">Paynow · needs a look</div></td>
      <td>${escapeHtml((STEADY_PLANS[p.plan] || {}).name || p.plan)} × ${Number(p.branches)}</td>
      <td><b>${money(p.amount)}</b><div class="sa-meta sa-late">Paynow says ${money(p.paynowAmount || 0)}</div></td>
      <td>${escapeHtml(p.paynowReference || p.reference)}</td>
      <td>${saFmtAgo(p.createdAt)}</td>
      <td class="sa-actions"><span class="sa-meta">Check it in Paynow, then set the plan with Edit</span></td>
    </tr>`).join('');
}

async function saConfirmClaim(id) {
  const c = saClaims.find(x => x.id === id);
  const t = c && saTenants.find(x => x.id === c.tenantId);
  if (!c || !t) return alert("Can't find that shop.");
  if (!STEADY_PLANS[c.plan]) return alert("Unknown plan.");
  const until = previewPaidUntil(t, c.plan, c.branches);
  if (!confirm(`Confirm ${money(c.amount)} from ${t.businessName || t.email}?\n\nOnly confirm once you've seen EcoCash reference ${c.ecocashReference} for ${money(c.amount)} in your EcoCash messages.\n\nThe shop moves to ${STEADY_PLANS[c.plan].name} for ${c.branches} branch${c.branches > 1 ? 'es' : ''}, paid until ${saFmtDate(until)}.`)) return;
  const paidUntil = firebase.firestore.Timestamp.fromDate(until);
  const batch = db.batch();
  const update = Object.assign({ plan: c.plan, branchesPaid: c.branches, paidUntil, lastPaymentAt: firebase.firestore.FieldValue.serverTimestamp(), lastPaymentId: 'ecocash:' + id }, saStamp());
  if (t.status === 'pending') update.status = 'active';
  batch.update(db.collection('tenants').doc(t.id), update);
  batch.update(db.collection('paymentClaims').doc(id), { status: 'confirmed', method: 'ecocash', paidFrom: firebase.firestore.Timestamp.now(), paidUntil, confirmedAt: firebase.firestore.FieldValue.serverTimestamp(), confirmedBy: saMe() });
  try { await batch.commit(); } catch (e) { alert("Could not save: " + e.message); }
}

async function saRejectClaim(id) {
  const c = saClaims.find(x => x.id === id);
  if (!c) return;
  const reason = prompt(`Reject the EcoCash payment ${c.ecocashReference} from ${c.businessName || c.email}?\n\nReason (shown to the shop):`, 'Payment not found in our EcoCash messages');
  if (reason === null) return;
  try {
    await db.collection('paymentClaims').doc(id).update({ status: 'rejected', rejectReason: reason.trim(), rejectedAt: firebase.firestore.FieldValue.serverTimestamp(), rejectedBy: saMe() });
  } catch (e) {
    alert("Could not save: " + e.message);
  }
}

// ==========================================
// SUPPORT: who to contact when something is wrong (menu → Support, and the sign-in screen)
// ==========================================
const SUPPORT_NAME = "Blessing Masvingise";
const SUPPORT_PHONE = "0776 001 822";
const SUPPORT_PHONE_INTL = "263776001822";
const SUPPORT_EMAIL = "blessingmasvingise22@gmail.com";

function openSupport() {
  const shop = (typeof currentTenant !== 'undefined' && currentTenant && currentTenant.businessName) || '';
  const about = shop ? `Steady Core POS help: ${shop}` : 'Steady Core POS help';
  document.getElementById('supportName').textContent = SUPPORT_NAME;
  const call = document.getElementById('supportCall');
  call.href = 'tel:+' + SUPPORT_PHONE_INTL;
  call.textContent = '📞 Call ' + SUPPORT_PHONE;
  document.getElementById('supportWhatsApp').href = `https://wa.me/${SUPPORT_PHONE_INTL}?text=${encodeURIComponent(about + '\n\n')}`;
  const mail = document.getElementById('supportEmail');
  mail.href = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(about)}`;
  mail.textContent = '✉️ ' + SUPPORT_EMAIL;
  document.getElementById('supportModal').style.display = 'flex';
}

function closeSupport() {
  document.getElementById('supportModal').style.display = 'none';
}

// ==========================================
// QUOTATIONS: prices given to a customer before they buy.
// A quotation moves no stock and records no money. "Sell" loads it into the cart at the quoted
// prices while it is still valid, and the sale marks it as sold.
// ==========================================
const QUOTE_DAYS = 14;        // how long a quotation's prices are held, unless changed when saving
let quoteList = [];
let quoteFilter = 'open';
let quoteLoadId = 0;
let activeQuote = null;       // the quotation loaded into the cart: { id, quoteNo, branch }

function quoteDate(value) {
  if (!value) return null;
  return value.toDate ? value.toDate() : new Date(value);
}

// Open, Expired (still open but past its date), Invoiced, Sold or Cancelled
function quoteState(q) {
  if (q.status !== 'Open') return q.status || 'Open';
  const until = quoteDate(q.validUntil);
  return until && until.getTime() < Date.now() ? 'Expired' : 'Open';
}

function openQuoteModal() {
  if (currentCart.length === 0) return alert("Add the items to the cart first, then save them as a quotation.");
  if (activeInvoice) return alert(`The cart is for invoice ${activeInvoice.invoiceNo}.`);
  const branch = document.getElementById('activeBranch').value;
  if (branch === "HQ") return alert("Choose a branch first. Each quotation belongs to one branch.");
  if (branch !== cartBranch) return alert(`These items were picked at ${cartBranch}. Switch back to that branch, or empty the cart.`);
  document.getElementById('quoteCustomer').value = document.getElementById('customerName').value.trim();
  document.getElementById('quotePhone').value = document.getElementById('customerPhone').value.trim();
  document.getElementById('quoteDays').value = QUOTE_DAYS;
  document.getElementById('quoteNotes').value = '';
  document.getElementById('quoteTotal').textContent = moneyText(cartCashPrice());
  document.getElementById('quoteModal').style.display = 'flex';
  document.getElementById('quoteCustomer').focus();
}

function closeQuoteModal() {
  document.getElementById('quoteModal').style.display = 'none';
}

async function saveQuotation() {
  const branch = document.getElementById('activeBranch').value;
  if (currentCart.length === 0 || branch !== cartBranch) return closeQuoteModal();
  const customerName = document.getElementById('quoteCustomer').value.trim();
  const customerPhone = document.getElementById('quotePhone').value.trim();
  const notes = document.getElementById('quoteNotes').value.trim().slice(0, 500);
  const days = Math.round(Number(document.getElementById('quoteDays').value));
  if (!customerName) return alert("Enter the customer's name. It goes on the quotation.");
  if (!(days >= 1 && days <= 365)) return alert("Enter how many days the prices are held: 1 to 365.");

  const validUntil = new Date();
  validUntil.setDate(validUntil.getDate() + days);
  validUntil.setHours(23, 59, 59, 0);
  const quoteNo = `QUO-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const items = documentItems(currentCart);
  const quote = {
    quoteNo, branch, items,
    total: cartCashPrice(),
    customerName, customerPhone, notes,
    validUntil: firebase.firestore.Timestamp.fromDate(validUntil),
    status: 'Open',
    createdBy: loggedInUser,
    date: timeNow(),
    tenantId: currentTenantId()
  };

  const btn = document.getElementById('saveQuoteBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    batch.set(db.collection('quotes').doc(quoteNo), quote);
    await commitOrQueue(batch, `Quotation ${quoteNo}`);
    closeQuoteModal();
    finishCheckoutUI(); // the quotation is saved: the till is ready for the next customer
    await printQuotation(Object.assign({}, quote, { date: new Date(), validUntil }));
  } catch (error) {
    alert("Could not save the quotation: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

function printQuotation(q) {
  return printDocument({
    title: 'QUOTATION', number: q.quoteNo, branch: q.branch,
    meta: [
      ['For', [q.customerName, q.customerPhone].filter(Boolean).join(' · ')],
      ['Date', documentDate(q.date)],
      ['Valid until', documentDate(q.validUntil)],
      ['Prepared by', q.createdBy]
    ],
    items: q.items,
    totals: [['TOTAL', q.total]],
    notes: q.notes,
    foot: 'This is a quotation, not a receipt or an invoice. Prices are held until the date above, as long as the items are in stock.'
  });
}

async function loadQuotes() {
  const loadId = ++quoteLoadId;
  showLoadError('quotesError', null);
  const body = document.getElementById('quotesTableBody');
  body.innerHTML = '<tr><td class="inv-empty" colspan="7">Loading quotations...</td></tr>';
  try {
    const snap = await db.collection('quotes').where('tenantId', '==', currentTenantId()).get();
    if (loadId !== quoteLoadId) return;
    const branch = document.getElementById('activeBranch').value;
    quoteList = snap.docs
      .map(doc => Object.assign({ id: doc.id }, doc.data({ serverTimestamps: 'estimate' })))
      .filter(q => branch === 'HQ' || q.branch === branch)
      .sort((a, b) => ((quoteDate(b.date) || 0) - (quoteDate(a.date) || 0)));
    renderQuotes();
  } catch (error) {
    if (loadId !== quoteLoadId) return;
    body.innerHTML = '<tr><td class="inv-empty" colspan="7">Nothing to show.</td></tr>';
    showLoadError('quotesError', error);
  }
}

function setQuoteFilter(filter) {
  quoteFilter = filter;
  document.querySelectorAll('#quoteFilters button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.filter === filter)));
  renderQuotes();
}

function renderQuotes() {
  const isHQ = document.getElementById('activeBranch').value === 'HQ';
  const search = document.getElementById('quotesSearch').value.trim().toLowerCase();
  const open = quoteList.filter(q => quoteState(q) === 'Open');
  document.getElementById('quotes-open').textContent = open.length;
  document.getElementById('quotes-open-value').textContent = moneyText(open.reduce((s, q) => s + (Number(q.total) || 0), 0));
  document.getElementById('quotes-sold').textContent = quoteList.filter(q => q.status === 'Sold').length;

  const rows = quoteList
    .filter(q => {
      const state = quoteState(q);
      if (quoteFilter === 'open') return state === 'Open';
      if (quoteFilter === 'sold') return state === 'Sold';
      return true;
    })
    .filter(q => !search || [q.quoteNo, q.customerName, q.customerPhone, q.createdBy, (q.items || []).map(i => i.name).join(' ')]
      .some(text => String(text || '').toLowerCase().includes(search)));

  const stateBadge = {
    Open: '<span class="q-badge q-open">Open</span>',
    Expired: '<span class="q-badge q-expired">Expired</span>',
    Invoiced: '<span class="q-badge q-open">Invoiced</span>',
    Sold: '<span class="q-badge q-sold">Sold</span>',
    Cancelled: '<span class="q-badge q-cancelled">Cancelled</span>'
  };
  const sym = globalBaseSymbol || '$';
  document.getElementById('quotesTableBody').innerHTML = rows.map(q => {
    const state = quoteState(q);
    const id = escapeHtml(q.id);
    const date = quoteDate(q.date);
    const until = quoteDate(q.validUntil);
    const canCancel = state === 'Open' || state === 'Expired';
    const actions = [`<button type="button" onclick="reprintQuotation('${id}')">Print</button>`];
    if (canCancel) actions.push(`<button type="button" onclick="sellQuotation('${id}')">Sell</button>`);
    if (state === 'Open') actions.push(`<button type="button" onclick="invoiceQuotation('${id}')">Invoice</button>`);
    if (canCancel && (canManageStock() || q.createdBy === loggedInUser)) actions.push(`<button type="button" class="inv-delete" onclick="cancelQuotation('${id}')">Cancel</button>`);
    return `<tr>
      <td class="inv-item" data-label="Quotation"><strong>${escapeHtml(q.quoteNo)}</strong><small>${date ? escapeHtml(date.toLocaleString()) : ''} · ${escapeHtml(q.createdBy || '')}${isHQ ? ' · ' + escapeHtml(branchLabel(q.branch)) : ''}</small></td>
      <td data-label="Customer">${escapeHtml(q.customerName || '')}<small>${escapeHtml(q.customerPhone || '')}</small></td>
      <td class="hist-items" data-label="Items">${escapeHtml(cartSummary(q.items || []))}</td>
      <td class="inv-num" data-label="Total"><strong>${sym}${Number(q.total || 0).toFixed(2)}</strong></td>
      <td data-label="Valid until">${until ? escapeHtml(until.toLocaleDateString()) : ''}</td>
      <td data-label="Status">${stateBadge[state] || escapeHtml(state)}${q.receiptId || q.invoiceNo ? `<small>${escapeHtml(q.receiptId || q.invoiceNo)}</small>` : ''}</td>
      <td class="inv-actions no-print" data-label="Actions">${actions.join(' ')}</td>
    </tr>`;
  }).join('') || `<tr><td class="inv-empty" colspan="7">${quoteList.length ? 'No quotations match.' : 'No quotations yet. Add items to the cart at the till and press "Save as Quotation".'}</td></tr>`;
}

function reprintQuotation(id) {
  const q = quoteList.find(x => x.id === id);
  if (q) printQuotation(q);
}

// Finds a quotation's or invoice's items in the branch's stock and makes cart lines of them.
// `problems` lists the items that can't be supplied in full.
async function cartFromDocument(branch, items, useTodaysPrices) {
  const snaps = await Promise.all(items.map(i => db.collection('products').doc(i.sku).get()));
  const cart = [], problems = [];
  items.forEach((item, n) => {
    const snap = snaps[n];
    const p = snap.exists ? snap.data() : null;
    if (!p || p.branch !== branch) { problems.push(`${item.name}: no longer in stock list`); return; }
    const stock = cleanQty(p.stock);
    const quantity = Math.min(Number(item.quantity), stock);
    if (quantity <= 0) { problems.push(`${item.name}: out of stock`); return; }
    if (quantity < Number(item.quantity)) problems.push(`${item.name}: only ${qtyText(stock, p.unit || item.unit)} in stock`);
    cart.push({
      sku: item.sku, name: p.name || item.name, unit: p.unit || item.unit || 'Pcs',
      cost: Number(p.costPrice) || 0,
      price: useTodaysPrices ? Number(p.price) : Number(item.price),
      stock, quantity
    });
  });
  return { cart, problems };
}

// Puts a quotation's items in the cart. Valid quotations keep their quoted prices; expired ones
// use today's prices. Stock is checked again, because the quotation didn't hold any.
async function sellQuotation(id) {
  const q = quoteList.find(x => x.id === id);
  if (!q) return;
  const branch = document.getElementById('activeBranch').value;
  if (branch !== q.branch) return alert(`This quotation is for ${q.branch}. Choose that branch first.`);
  if (currentCart.length > 0 && !confirm("Replace the items in the cart with this quotation?")) return;
  const expired = quoteState(q) === 'Expired';

  try {
    const { cart, problems } = await cartFromDocument(q.branch, q.items || [], expired);
    if (cart.length === 0) return alert("None of this quotation's items can be sold now:\n\n" + problems.join('\n'));

    switchView('pos');
    currentCart = cart;
    cartBranch = q.branch;
    activeInvoice = null;
    activeQuote = { id: q.id, quoteNo: q.quoteNo, branch: q.branch };
    document.getElementById('customerName').value = q.customerName || '';
    document.getElementById('customerPhone').value = q.customerPhone || '';
    updateCartUI();
    const notes = [];
    if (expired) notes.push("This quotation has expired, so today's prices are used.");
    if (problems.length) notes.push("Some items changed:\n" + problems.join('\n'));
    if (notes.length) alert(notes.join('\n\n'));
  } catch (error) {
    alert("Could not load the quotation: " + error.message);
  }
}

async function cancelQuotation(id) {
  const q = quoteList.find(x => x.id === id);
  if (!q || !confirm(`Cancel quotation ${q.quoteNo} for ${q.customerName || 'this customer'}?`)) return;
  try {
    const batch = db.batch();
    batch.update(db.collection('quotes').doc(id), { status: 'Cancelled', cancelledBy: loggedInUser, cancelledAt: timeNow() });
    await commitOrQueue(batch, `Cancel ${q.quoteNo}`);
    loadQuotes();
  } catch (error) {
    alert("Could not cancel the quotation: " + error.message);
  }
}

// Called by submitCheckout: the sale that came from a quotation marks it as sold
function markQuoteSold(batch, branch, receiptId, saleTime) {
  if (!activeQuote || activeQuote.branch !== branch) return;
  batch.update(db.collection('quotes').doc(activeQuote.id), { status: 'Sold', receiptId, soldAt: saleTime, soldBy: loggedInUser });
}

function showCartQuoteNote() {
  const note = document.getElementById('cartQuoteNote');
  if (!note) return;
  if (currentCart.length === 0) activeQuote = activeInvoice = null;
  note.style.display = activeQuote || activeInvoice ? '' : 'none';
  document.getElementById('cartQuoteLabel').textContent = activeInvoice ? 'Payment for invoice' : 'From quotation';
  document.getElementById('cartQuoteNo').textContent = activeInvoice ? activeInvoice.invoiceNo : activeQuote ? activeQuote.quoteNo : '';
}

function detachQuote() {
  activeQuote = null;
  activeInvoice = null;
  showCartQuoteNote();
}

// ==========================================
// INVOICES: a bill for goods the customer has not paid for yet.
// An invoice moves no stock and records no money. "Take Payment" loads it into the cart at the
// invoiced prices, and the sale marks it as paid. Voiding that sale makes it unpaid again.
// Numbers run in order (INV-0001...), so making, paying and cancelling one needs internet.
// ==========================================
const INVOICE_DAYS = 14;      // how long the customer has to pay, unless changed when saving
let invoiceList = [];
let invoiceFilter = 'unpaid';
let invoiceLoadId = 0;
let activeInvoice = null;     // the invoice being paid in the cart: { id, invoiceNo, branch, items, total, quoteId, billTo }
let invoiceDraft = null;      // what the invoice window is about to save: { branch, items, total, quoteId, fromCart }
let lastSale = null;          // the sale just made, for "Print A4 Invoice"

// Unpaid, Overdue (unpaid and past its date), Paid or Cancelled
function invoiceState(inv) {
  if (inv.status !== 'Unpaid') return inv.status || 'Unpaid';
  const due = quoteDate(inv.dueDate);
  return due && due.getTime() < Date.now() ? 'Overdue' : 'Unpaid';
}

function invoiceBillTo(inv) {
  return [inv.customerName, inv.customerPhone, inv.customerAddress].filter(Boolean).join('\n');
}

// No cost prices: quotations and invoices are for the customer to see
function documentItems(cart) {
  return cart.map(i => ({ sku: i.sku, name: i.name, unit: i.unit || 'Pcs', price: Number(i.price), quantity: Number(i.quantity) }));
}

function openInvoiceFromCart() {
  if (currentCart.length === 0) return alert("Add the items to the cart first, then save them as an invoice.");
  if (activeInvoice) return alert(`The cart is already for invoice ${activeInvoice.invoiceNo}.`);
  const branch = document.getElementById('activeBranch').value;
  if (branch === "HQ") return alert("Choose a branch first. Each invoice belongs to one branch.");
  if (branch !== cartBranch) return alert(`These items were picked at ${cartBranch}. Switch back to that branch, or empty the cart.`);
  openInvoiceModal({
    branch, items: documentItems(currentCart), total: cartCashPrice(), fromCart: true,
    quoteId: activeQuote && activeQuote.branch === branch ? activeQuote.id : null,
    customerName: document.getElementById('customerName').value.trim(),
    customerPhone: document.getElementById('customerPhone').value.trim()
  });
}

function invoiceQuotation(id) {
  const q = quoteList.find(x => x.id === id);
  if (!q) return;
  if (quoteState(q) !== 'Open') return alert("Only an open quotation can be invoiced.");
  openInvoiceModal({
    branch: q.branch, items: documentItems(q.items || []), total: Number(q.total), fromCart: false, quoteId: q.id,
    customerName: q.customerName || '', customerPhone: q.customerPhone || '', notes: q.notes || ''
  });
}

function openInvoiceModal(draft) {
  if (!navigator.onLine) return alert("Invoices need an internet connection, so that each one gets its own number.");
  invoiceDraft = draft;
  const due = new Date();
  due.setDate(due.getDate() + INVOICE_DAYS);
  document.getElementById('invoiceCustomer').value = draft.customerName;
  document.getElementById('invoicePhone').value = draft.customerPhone;
  document.getElementById('invoiceAddress').value = '';
  document.getElementById('invoiceDue').value = toDateInput(due);
  document.getElementById('invoiceNotes').value = draft.notes || '';
  document.getElementById('invoiceTotal').textContent = moneyText(draft.total);
  document.getElementById('invoiceModal').style.display = 'flex';
  document.getElementById('invoiceCustomer').focus();
}

function closeInvoiceModal() {
  document.getElementById('invoiceModal').style.display = 'none';
  invoiceDraft = null;
}

async function saveInvoice() {
  const draft = invoiceDraft;
  if (!draft) return closeInvoiceModal();
  const customerName = document.getElementById('invoiceCustomer').value.trim();
  const dueValue = document.getElementById('invoiceDue').value;
  if (!customerName) return alert("Enter the customer's name. It goes on the invoice.");
  if (!dueValue) return alert("Choose the date the invoice must be paid by.");
  const dueDate = new Date(dueValue + 'T23:59:59');
  if (dueDate < new Date()) return alert("The pay-by date can't be in the past.");
  if (!navigator.onLine) return alert("Invoices need an internet connection, so that each one gets its own number.");

  const tenantId = currentTenantId();
  const invoice = {
    branch: draft.branch, items: draft.items, total: roundMoney(draft.total),
    customerName,
    customerPhone: document.getElementById('invoicePhone').value.trim(),
    customerAddress: document.getElementById('invoiceAddress').value.trim().slice(0, 200),
    notes: document.getElementById('invoiceNotes').value.trim().slice(0, 500),
    dueDate: firebase.firestore.Timestamp.fromDate(dueDate),
    quoteId: draft.quoteId || null,
    status: 'Unpaid',
    createdBy: loggedInUser,
    date: firebase.firestore.FieldValue.serverTimestamp(),
    tenantId
  };

  const btn = document.getElementById('saveInvoiceBtn');
  btn.disabled = true;
  try {
    const counterRef = db.collection('settings').doc('invoiceCounter_' + tenantId);
    const quoteRef = draft.quoteId ? db.collection('quotes').doc(draft.quoteId) : null;
    // A transaction, so two tills can't take the same number or invoice the same quotation twice
    const invoiceNo = await db.runTransaction(async tx => {
      const counter = await tx.get(counterRef);
      const quoteSnap = quoteRef ? await tx.get(quoteRef) : null;
      if (quoteSnap && (!quoteSnap.exists || quoteSnap.data().status !== 'Open')) {
        throw new Error("This quotation has already been invoiced, sold or cancelled.");
      }
      const next = (counter.exists ? Number(counter.data().last) || 0 : 0) + 1;
      const number = 'INV-' + String(next).padStart(4, '0');
      const invoiceId = `${tenantId}_${number}`;
      tx.set(counterRef, { last: next, tenantId });
      tx.set(db.collection('invoices').doc(invoiceId), Object.assign({ invoiceNo: number }, invoice));
      if (quoteRef) tx.update(quoteRef, { status: 'Invoiced', invoiceNo: number });
      return number;
    });
    closeInvoiceModal();
    if (draft.fromCart) finishCheckoutUI(); // the till is ready for the next customer
    if (document.getElementById('view-quotes').style.display === 'block') loadQuotes();
    await printInvoice(Object.assign({}, invoice, { invoiceNo, date: new Date(), dueDate }));
  } catch (error) {
    alert("Could not save the invoice: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

function printInvoice(inv) {
  const state = invoiceState(inv);
  const due = quoteDate(inv.dueDate);
  const total = Number(inv.total);
  const paid = state === 'Paid';
  return printDocument({
    title: 'INVOICE', number: inv.invoiceNo, branch: inv.branch,
    stamp: state === 'Cancelled' ? 'CANCELLED - NOT VALID' : state.toUpperCase(),
    meta: [
      ['Bill to', invoiceBillTo(inv)],
      ['Date', documentDate(inv.date)],
      ['Pay by', due ? due.toLocaleDateString() : ''],
      ['Paid on', paid ? documentDate(inv.paidAt) : ''],
      ['Receipt', paid ? inv.receiptId : ''],
      ['Prepared by', inv.createdBy]
    ],
    items: inv.items,
    totals: [['TOTAL', total], ['Paid', paid ? total : 0], ['BALANCE DUE', paid || state === 'Cancelled' ? 0 : total]],
    notes: inv.notes,
    showPayment: state === 'Unpaid' || state === 'Overdue',
    foot: state === 'Unpaid' || state === 'Overdue' ? `Please use ${inv.invoiceNo} as your payment reference.` : ''
  });
}

// An A4 invoice for a sale that has already been made, in place of the till receipt
function printSaleInvoice(sale) {
  const suggested = sale.billTo || [sale.customerName, sale.customerPhone].filter(Boolean).join(', ');
  const billTo = sale.billTo || prompt("Customer to show on the invoice (optional):", suggested);
  if (billTo === null) return;
  const isCredit = sale.paymentType === 'Layby' || sale.paymentType === 'Credit Sale';
  const total = Number(sale.total);
  const charges = Number(sale.creditCharges) || 0;
  const totals = [];
  if (charges) totals.push(['Cash price', Number(sale.cashPrice)], ['Credit charges', charges]);
  totals.push(['TOTAL', total]);
  let stamp = 'PAID';
  if (isCredit) {
    // Laybys and credit sales are paid off in Laybys and Debtors: this shows how it stood at the sale
    stamp = sale.paymentType.toUpperCase();
    if (sale.received !== undefined) {
      totals.push(['Deposit paid', Number(sale.received)], ['BALANCE DUE AT SALE', roundMoney(total - Number(sale.received))]);
    }
  } else {
    totals.push(['Paid', total], ['BALANCE DUE', 0]);
  }
  return printDocument({
    title: 'INVOICE', number: sale.invoiceNo || sale.receiptId, branch: sale.branch,
    stamp: sale.voided ? 'VOIDED - NOT VALID' : stamp,
    meta: [
      ['Bill to', billTo.trim()],
      ['Date', documentDate(sale.date)],
      ['Receipt', sale.invoiceNo ? sale.receiptId : ''],
      ['Payment', sale.paymentType],
      ['Served by', sale.cashier]
    ],
    items: sale.cart, totals,
    showPayment: isCredit && !sale.voided
  });
}

function printHistoryInvoice(saleId) {
  const sale = historySales.find(s => s.id === saleId);
  if (sale) printSaleInvoice({ ...sale, total: sale.totalAmount, cashier: sale.processedBy });
}

async function loadInvoices() {
  const loadId = ++invoiceLoadId;
  showLoadError('invoicesError', null);
  const body = document.getElementById('invoicesTableBody');
  body.innerHTML = '<tr><td class="inv-empty" colspan="7">Loading invoices...</td></tr>';
  try {
    const snap = await db.collection('invoices').where('tenantId', '==', currentTenantId()).get();
    if (loadId !== invoiceLoadId) return;
    const branch = document.getElementById('activeBranch').value;
    invoiceList = snap.docs
      .map(doc => Object.assign({ id: doc.id }, doc.data({ serverTimestamps: 'estimate' })))
      .filter(inv => branch === 'HQ' || inv.branch === branch)
      .sort((a, b) => ((quoteDate(b.date) || 0) - (quoteDate(a.date) || 0)));
    renderInvoices();
  } catch (error) {
    if (loadId !== invoiceLoadId) return;
    invoiceList = [];
    body.innerHTML = '<tr><td class="inv-empty" colspan="7">Nothing to show.</td></tr>';
    showLoadError('invoicesError', error);
  }
}

function setInvoiceFilter(filter) {
  invoiceFilter = filter;
  document.querySelectorAll('#invoiceFilters button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.filter === filter)));
  renderInvoices();
}

function renderInvoices() {
  const isHQ = document.getElementById('activeBranch').value === 'HQ';
  const search = document.getElementById('invoicesSearch').value.trim().toLowerCase();
  const sum = list => list.reduce((s, inv) => s + (Number(inv.total) || 0), 0);
  const overdue = invoiceList.filter(inv => invoiceState(inv) === 'Overdue');
  const unpaid = invoiceList.filter(inv => inv.status === 'Unpaid'); // overdue ones too
  document.getElementById('invoices-unpaid').textContent = unpaid.length;
  document.getElementById('invoices-unpaid-value').textContent = moneyText(sum(unpaid));
  document.getElementById('invoices-overdue-value').textContent = moneyText(sum(overdue));

  const rows = invoiceList
    .filter(inv => {
      if (invoiceFilter === 'unpaid') return inv.status === 'Unpaid';
      if (invoiceFilter === 'overdue') return invoiceState(inv) === 'Overdue';
      if (invoiceFilter === 'paid') return inv.status === 'Paid';
      return true;
    })
    .filter(inv => !search || [inv.invoiceNo, inv.customerName, inv.customerPhone, inv.createdBy, inv.receiptId, (inv.items || []).map(i => i.name).join(' ')]
      .some(text => String(text || '').toLowerCase().includes(search)));

  const badges = { Unpaid: 'q-open', Overdue: 'q-expired', Paid: 'q-sold', Cancelled: 'q-cancelled' };
  document.getElementById('invoicesTableBody').innerHTML = rows.map(inv => {
    const state = invoiceState(inv);
    const id = escapeHtml(inv.id);
    const date = quoteDate(inv.date);
    const due = quoteDate(inv.dueDate);
    const owing = inv.status === 'Unpaid';
    const actions = [`<button type="button" onclick="reprintInvoice('${id}')">Print</button>`];
    if (owing) actions.push(`<button type="button" onclick="payInvoice('${id}')">Take Payment</button>`);
    if (owing && (canManageStock() || inv.createdBy === loggedInUser)) actions.push(`<button type="button" class="inv-delete" onclick="cancelInvoice('${id}')">Cancel</button>`);
    return `<tr>
      <td class="inv-item" data-label="Invoice"><strong>${escapeHtml(inv.invoiceNo)}</strong><small>${date ? escapeHtml(date.toLocaleString()) : ''} · ${escapeHtml(inv.createdBy || '')}${isHQ ? ' · ' + escapeHtml(branchLabel(inv.branch)) : ''}</small></td>
      <td data-label="Customer">${escapeHtml(inv.customerName || '')}<small>${escapeHtml(inv.customerPhone || '')}</small></td>
      <td class="hist-items" data-label="Items">${escapeHtml(cartSummary(inv.items || []))}</td>
      <td class="inv-num" data-label="Total"><strong>${moneyText(inv.total || 0)}</strong></td>
      <td data-label="Pay by">${due ? escapeHtml(due.toLocaleDateString()) : ''}</td>
      <td data-label="Status"><span class="q-badge ${badges[state] || ''}">${escapeHtml(state)}</span>${inv.receiptId ? `<small>${escapeHtml(inv.receiptId)}</small>` : ''}</td>
      <td class="inv-actions no-print" data-label="Actions">${actions.join(' ')}</td>
    </tr>`;
  }).join('') || `<tr><td class="inv-empty" colspan="7">${invoiceList.length ? 'No invoices match.' : 'No invoices yet. Add items to the cart at the till and press "Save as Invoice".'}</td></tr>`;
}

function reprintInvoice(id) {
  const inv = invoiceList.find(x => x.id === id);
  if (inv) printInvoice(inv);
}

// Throws unless the server says the invoice is still unpaid (another till may have been quicker)
async function checkInvoiceUnpaid(id) {
  if (!navigator.onLine) throw new Error("Paying an invoice needs an internet connection, so it can't be paid twice.");
  const snap = await db.collection('invoices').doc(id).get({ source: 'server' });
  if (!snap.exists) throw new Error("This invoice no longer exists.");
  if (snap.data().status !== 'Unpaid') throw new Error(`This invoice is already ${String(snap.data().status).toLowerCase()}.`);
  return Object.assign({ id: snap.id }, snap.data());
}

// Puts an invoice in the cart to be paid. All of it or nothing: a part of it can't be marked as paid.
async function payInvoice(id) {
  const listed = invoiceList.find(x => x.id === id);
  if (!listed) return;
  const branch = document.getElementById('activeBranch').value;
  if (branch !== listed.branch) return alert(`This invoice is for ${listed.branch}. Choose that branch first.`);
  if (currentCart.length > 0 && !confirm("Replace the items in the cart with this invoice?")) return;
  try {
    const inv = await checkInvoiceUnpaid(id);
    const { cart, problems } = await cartFromDocument(inv.branch, inv.items || [], false);
    if (problems.length) {
      return alert(`Invoice ${inv.invoiceNo} can't be paid yet, because some items can't be supplied:\n\n${problems.join('\n')}\n\nAdd the stock first, or cancel this invoice and make a new one.`);
    }
    switchView('pos');
    currentCart = cart;
    cartBranch = inv.branch;
    activeQuote = null;
    activeInvoice = { id: inv.id, invoiceNo: inv.invoiceNo, branch: inv.branch, items: inv.items, total: Number(inv.total), quoteId: inv.quoteId || null, billTo: invoiceBillTo(inv) };
    document.getElementById('customerName').value = inv.customerName || '';
    document.getElementById('customerPhone').value = inv.customerPhone || '';
    updateCartUI();
    showPOSCart();
  } catch (error) {
    alert("Could not load the invoice: " + error.message);
  }
}

// Called by submitCheckout before the sale is saved. Returns the reason it can't go ahead, or ''.
async function invoicePaymentProblem(branch, tender) {
  if (!activeInvoice) return '';
  const no = activeInvoice.invoiceNo;
  const detach = `press ✕ next to "Payment for invoice ${no}" to sell without it`;
  if (activeInvoice.branch !== branch) return `Invoice ${no} is for ${activeInvoice.branch}.`;
  if (tender === 'Layby' || tender === 'Credit Sale') return `An invoice is paid in full. Choose another payment type, or ${detach}.`;
  const lines = items => items.map(i => `${i.sku}|${cleanQty(i.quantity)}|${roundMoney(Number(i.price))}`).sort().join('\n');
  if (lines(currentCart) !== lines(activeInvoice.items)) {
    return `The cart no longer matches invoice ${no}. Load it again from Invoices, or ${detach}.`;
  }
  try {
    await checkInvoiceUnpaid(activeInvoice.id);
    return '';
  } catch (error) {
    return error.message;
  }
}

// Called by submitCheckout: the sale that pays an invoice marks it (and the quotation behind it)
function markInvoicePaid(batch, receiptId, saleTime) {
  if (!activeInvoice) return;
  batch.update(db.collection('invoices').doc(activeInvoice.id), { status: 'Paid', receiptId, paidAt: saleTime, paidTo: loggedInUser });
  if (activeInvoice.quoteId) {
    batch.update(db.collection('quotes').doc(activeInvoice.quoteId), { status: 'Sold', receiptId, soldAt: saleTime, soldBy: loggedInUser });
  }
}

async function cancelInvoice(id) {
  const inv = invoiceList.find(x => x.id === id);
  if (!inv || !confirm(`Cancel invoice ${inv.invoiceNo} for ${inv.customerName || 'this customer'}?`)) return;
  if (!navigator.onLine) return alert("Cancelling an invoice needs an internet connection.");
  try {
    const ref = db.collection('invoices').doc(id);
    await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data().status !== 'Unpaid') throw new Error("It has already been paid or cancelled.");
      tx.update(ref, { status: 'Cancelled', cancelledBy: loggedInUser, cancelledAt: firebase.firestore.FieldValue.serverTimestamp() });
      // The quotation it came from can be used again
      if (snap.data().quoteId) tx.update(db.collection('quotes').doc(snap.data().quoteId), { status: 'Open', invoiceNo: null });
    });
    if (activeInvoice && activeInvoice.id === id) detachQuote();
    loadInvoices();
  } catch (error) {
    alert("Could not cancel the invoice: " + error.message);
  }
}

// ---------- The A4 page shared by quotations and invoices ----------
function documentDate(value) {
  const date = quoteDate(value);
  return date ? date.toLocaleDateString() : '';
}

// doc: { title, number, branch, stamp, meta: [[label, text]], items, totals: [[label, amount]], notes, showPayment, foot }
async function printDocument(doc) {
  const sym = globalBaseSymbol || '$';
  const d = shopDetails;
  const shop = (currentTenant && currentTenant.businessName) || 'Steady Core POS';
  const contact = [
    d.address,
    [d.phone, d.email].filter(Boolean).join(' · '),
    [d.tin && `TIN: ${d.tin}`, d.vat && `VAT No: ${d.vat}`].filter(Boolean).join(' · ')
  ].filter(Boolean).join('\n');
  const money = amount => sym + Number(amount).toFixed(2);
  const logo = safeLogo(d.logo);
  const page = document.getElementById('print-quote');
  page.innerHTML = `
    <div class="quote-head">
      <div>${logo ? `<img class="doc-logo" alt="" src="${logo}">` : ''}<h1>${escapeHtml(shop)}</h1><p>${escapeHtml(branchLabel(doc.branch))}</p><p class="doc-lines">${escapeHtml(contact)}</p></div>
      <div class="quote-title"><h2>${escapeHtml(doc.title)}</h2><p>No. ${escapeHtml(doc.number)}</p>${doc.stamp ? `<p class="doc-stamp">${escapeHtml(doc.stamp)}</p>` : ''}</div>
    </div>
    <table class="quote-meta">${doc.meta.filter(([, text]) => text).map(([label, text]) =>
      `<tr><td>${escapeHtml(label)}</td><td class="doc-lines">${escapeHtml(text)}</td></tr>`).join('')}</table>
    <table class="quote-items">
      <thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Amount</th></tr></thead>
      <tbody>${(doc.items || []).map(i => `
        <tr>
          <td>${escapeHtml(i.name)}</td>
          <td class="num">${escapeHtml(qtyText(i.quantity, i.unit))}</td>
          <td class="num">${money(i.price)}</td>
          <td class="num">${money(lineTotal(i))}</td>
        </tr>`).join('')}</tbody>
      <tbody class="doc-totals">${doc.totals.map(([label, amount]) =>
        `<tr><td colspan="3" class="num">${escapeHtml(label)}</td><td class="num">${money(amount)}</td></tr>`).join('')}</tbody>
    </table>
    ${doc.notes ? `<p class="doc-lines"><b>Notes:</b> ${escapeHtml(doc.notes)}</p>` : ''}
    ${doc.showPayment && d.payment ? `<div class="doc-pay"><b>How to pay</b><p class="doc-lines">${escapeHtml(d.payment)}</p></div>` : ''}
    <p class="quote-foot">${doc.foot ? escapeHtml(doc.foot) + '<br>' : ''}Powered by Steady Core POS</p>`;
  const img = page.querySelector('img');
  if (img) { try { await img.decode(); } catch (e) { img.remove(); } } // or it prints before the logo is ready
  const pageTitle = document.title;
  document.title = `${doc.title} ${doc.number}`; // the file name when saved as PDF
  document.body.classList.add('printing-quote');
  window.print();
  document.body.classList.remove('printing-quote');
  document.title = pageTitle;
}

// ---------- Shop details on quotations and invoices (Admin Settings → Invoice Details) ----------
let shopDetails = {};
let stopShopDetailsListener = null;
let newLogo = null; // the logo picked in the form: null = unchanged, '' = removed

// Only an image this app made itself may go on the page
function safeLogo(logo) {
  return /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(logo || '') ? logo : '';
}

function listenForShopDetails(tenantId) {
  if (stopShopDetailsListener) stopShopDetailsListener();
  shopDetails = {};
  stopShopDetailsListener = db.collection('settings').doc('shopDetails_' + tenantId).onSnapshot(doc => {
    shopDetails = doc.exists ? doc.data() : {};
  }, error => console.error("Could not load the shop details:", error));
}

const SHOP_DETAIL_FIELDS = { address: 'shopAddress', phone: 'shopPhone', email: 'shopEmail', tin: 'shopTin', vat: 'shopVat', payment: 'shopPayment' };

function fillShopDetailsForm() {
  Object.entries(SHOP_DETAIL_FIELDS).forEach(([key, id]) => { document.getElementById(id).value = shopDetails[key] || ''; });
  newLogo = null;
  document.getElementById('shopLogoFile').value = '';
  showLogoPreview(shopDetails.logo);
}

function showLogoPreview(logo) {
  const src = safeLogo(logo);
  const img = document.getElementById('shopLogoPreview');
  img.style.display = src ? 'block' : 'none';
  if (src) img.src = src; else img.removeAttribute('src');
  document.getElementById('removeLogoBtn').style.display = src ? '' : 'none';
}

// Shrinks the picture, because it is stored with the settings and loaded by every till
async function pickShopLogo(event) {
  const file = event.target.files[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, 480 / img.naturalWidth, 240 / img.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    let logo = canvas.toDataURL('image/png');
    if (logo.length > 150000) { // a photo: much smaller as JPEG, which has no see-through parts
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      logo = canvas.toDataURL('image/jpeg', 0.85);
    }
    newLogo = logo;
    showLogoPreview(logo);
  } catch (error) {
    alert("That picture could not be opened. Use a PNG or JPG file.");
    event.target.value = '';
  } finally {
    URL.revokeObjectURL(url);
  }
}

function removeShopLogo() {
  newLogo = '';
  document.getElementById('shopLogoFile').value = '';
  showLogoPreview('');
}

async function saveShopDetails() {
  if (currentUserRole !== "Admin") return alert("Only an Admin can change the invoice details.");
  if (!navigator.onLine) return alert("Saving the invoice details needs an internet connection.");
  const details = { tenantId: currentTenantId(), logo: newLogo === null ? (shopDetails.logo || '') : newLogo };
  Object.entries(SHOP_DETAIL_FIELDS).forEach(([key, id]) => { details[key] = document.getElementById(id).value.trim(); });
  const btn = document.getElementById('saveShopDetailsBtn');
  btn.disabled = true;
  try {
    await db.collection('settings').doc('shopDetails_' + currentTenantId()).set(details);
    shopDetails = details;
    fillShopDetailsForm();
    alert("Saved. These details now print on quotations and invoices.");
  } catch (error) {
    alert("Could not save the invoice details: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

// ==========================================
// REPORTS: sales, stock, profit & loss, balance sheet, credit, laybys, arrears and branches.
// For managers and admins. Each report reads the same records as the screens it summarises.
// ==========================================
const REPORTS = {
  sales:    { title: 'Sales report',            dated: true,  needs: null },
  stock:    { title: 'Stock report',            dated: false, needs: null },
  pnl:      { title: 'Profit & loss',           dated: true,  needs: 'finance' },
  balance:  { title: 'Balance sheet',           dated: false, needs: 'finance' },
  credits:  { title: 'Credit sales owed',       dated: false, needs: 'credit' },
  laybys:   { title: 'Laybys',                  dated: false, needs: 'credit' },
  arrears:  { title: 'Accounts in arrears',     dated: false, needs: 'credit' },
  branches: { title: 'Branch comparison',       dated: true,  needs: 'branches' }
};
let currentReport = 'sales';
let reportLoadId = 0;
let reportTables = []; // what the CSV download saves: [{ title, head: [...], rows: [[...]] }]

function reportAllowed(key) {
  const needs = REPORTS[key].needs;
  if (needs === 'finance') return planAllowsView('finance');
  if (needs === 'credit' || needs === 'branches') return planAllows(needs);
  return true;
}

function openReports() {
  document.querySelectorAll('#reportPicker button').forEach(b => {
    b.classList.toggle('locked', !reportAllowed(b.dataset.report));
  });
  if (!document.getElementById('repStartDate').value) setDateRange('rep', 29, 0);
  pickReport(reportAllowed(currentReport) ? currentReport : 'sales');
}

function pickReport(key) {
  if (!reportAllowed(key)) {
    const needs = REPORTS[key].needs;
    // Shops from before the plans changed get the branch comparison with Business
    offerUpgrade(needs === 'credit' ? 'debtors' : needs === 'branches' && !keepsOldPlan(currentTenant) ? 'branches' : 'finance');
    return;
  }
  currentReport = key;
  document.querySelectorAll('#reportPicker button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.report === key)));
  document.getElementById('repDates').style.display = REPORTS[key].dated ? '' : 'none';
  document.getElementById('repAsAt').style.display = REPORTS[key].dated ? 'none' : '';
  loadReport();
}

function setReportRange(daysBackStart, daysBackEnd) {
  setDateRange('rep', daysBackStart, daysBackEnd);
  loadReport();
}

function setReportMonth() {
  const now = new Date();
  document.getElementById('repStartDate').value = toDateInput(new Date(now.getFullYear(), now.getMonth(), 1));
  document.getElementById('repEndDate').value = toDateInput(now);
  loadReport();
}

function reportDates() {
  const start = document.getElementById('repStartDate').value;
  const end = document.getElementById('repEndDate').value;
  const filters = [];
  if (start) filters.push(['>=', new Date(start + 'T00:00:00')]);
  if (end) filters.push(['<=', new Date(end + 'T23:59:59.999')]);
  return { start, end, filters };
}

async function loadReport() {
  if (!canManageStock()) return;
  const loadId = ++reportLoadId;
  const key = currentReport;
  const out = document.getElementById('reportOutput');
  showLoadError('reportError', null);
  out.innerHTML = '<p class="inv-empty">Working out the report...</p>';
  reportTables = [];
  try {
    markDateRange('rep', 'repRanges');
    const monthBtn = document.getElementById('repMonthBtn');
    if (monthBtn) {
      const now = new Date();
      monthBtn.setAttribute('aria-pressed', String(document.getElementById('repStartDate').value === toDateInput(new Date(now.getFullYear(), now.getMonth(), 1))
        && document.getElementById('repEndDate').value === toDateInput(now)));
    }
    const branch = document.getElementById('activeBranch').value;
    const html = await REPORT_BUILDERS[key](key === 'branches' ? 'HQ' : branch, reportDates());
    if (loadId !== reportLoadId) return;
    out.innerHTML = html;
    const d = reportDates();
    document.getElementById('report-print-meta').textContent = [
      (currentTenant && currentTenant.businessName) || '',
      REPORTS[key].title,
      key === 'branches' ? 'All branches' : (branch === 'HQ' ? 'All branches' : 'Branch: ' + branch),
      REPORTS[key].dated ? `${d.start || 'the beginning'} to ${d.end || 'now'}` : 'As at ' + new Date().toLocaleString(),
      `Printed ${new Date().toLocaleString()} by ${loggedInUser}`
    ].filter(Boolean).join(' · ');
  } catch (error) {
    if (loadId !== reportLoadId) return;
    out.innerHTML = '';
    showLoadError('reportError', error);
  }
}

function printReport() {
  document.body.classList.add('printing-audit');
  window.print();
  document.body.classList.remove('printing-audit');
}

// Every table in the report, one after another, for Excel or an accountant
function downloadReportCSV() {
  if (!reportTables.length) return alert("Open a report first.");
  const cell = v => {
    const s = String(v === null || v === undefined ? '' : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [];
  reportTables.forEach(t => {
    lines.push(cell(t.title));
    lines.push(t.head.map(cell).join(','));
    t.rows.forEach(r => lines.push(r.map(cell).join(',')));
    lines.push('');
  });
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${currentReport}-report-${toDateInput(new Date())}.csv`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------- Building blocks ----------
const rMoney = n => moneyText(roundMoney(Number(n) || 0));
const rNum = n => roundMoney(Number(n) || 0).toFixed(2);

function rCards(cards) {
  return `<div class="inv-totals report-cards">${cards.map(([label, value, cls]) =>
    `<div><span>${escapeHtml(label)}</span><strong class="${cls || ''}">${escapeHtml(value)}</strong></div>`).join('')}</div>`;
}

// columns: [{ head, num }]; rows: [{ cells: [html...], csv: [plain...], cls }]
function rTable(title, columns, rows, opts = {}) {
  reportTables.push({ title, head: columns.map(c => c.head), rows: rows.map(r => r.csv) });
  const head = `<tr>${columns.map(c => `<th class="${c.num ? 'inv-num' : ''}">${escapeHtml(c.head)}</th>`).join('')}</tr>`;
  const body = rows.map(r => `<tr class="${r.cls || ''}">${r.cells.map((cell, n) =>
    `<td class="${columns[n].num ? 'inv-num' : ''}" data-label="${escapeHtml(columns[n].head)}">${cell}</td>`).join('')}</tr>`).join('')
    || `<tr><td class="inv-empty" colspan="${columns.length}">${escapeHtml(opts.empty || 'Nothing to show.')}</td></tr>`;
  return `<h3 class="report-heading">${escapeHtml(title)}</h3>
    <div class="table-scroll-container report-table-wrap"><table class="audit-table inv-table report-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}

// A two-column statement (profit & loss, balance sheet): [label, amount, { cls, indent, csvLabel }]
function rStatement(title, lines) {
  reportTables.push({ title, head: ['Line', 'Amount'], rows: lines.filter(l => l[1] !== null).map(l => [l[0], rNum(l[1])]) });
  return `<h3 class="report-heading">${escapeHtml(title)}</h3><table class="audit-table report-statement"><tbody>${lines.map(([label, amount, o = {}]) =>
    amount === null
      ? `<tr class="stmt-section"><td colspan="2">${escapeHtml(label)}</td></tr>`
      : `<tr class="${o.cls || ''}"><td style="padding-left: ${o.indent ? 32 : 12}px">${escapeHtml(label)}</td><td class="inv-num">${rMoney(amount)}</td></tr>`
  ).join('')}</tbody></table>`;
}

function rNote(text) {
  return `<p class="report-note">${escapeHtml(text)}</p>`;
}

// ---------- Loading the records ----------
async function reportSales(branch, filters) {
  let q = db.collection('history').where('tenantId', '==', currentTenantId()).orderBy('date', 'desc');
  filters.forEach(([comparison, date]) => { q = q.where('date', comparison, date); });
  const sales = [];
  (await q.get()).forEach(doc => {
    const s = doc.data({ serverTimestamps: 'estimate' });
    if (s.voided || (branch !== 'HQ' && s.branch !== branch)) return;
    sales.push(s);
  });
  return sales;
}

function saleCost(s) {
  return (s.cart || []).reduce((sum, i) => sum + (Number(i.cost) || 0) * (Number(i.quantity) || 0), 0);
}

async function reportProducts(branch) {
  let q = db.collection('products').where('tenantId', '==', currentTenantId());
  if (branch !== 'HQ') q = q.where('branch', '==', branch);
  return (await q.get()).docs.map(doc => Object.assign({ sku: doc.id }, doc.data()));
}

async function reportAccounts(branch) {
  const snap = await db.collection('debtors').where('tenantId', '==', currentTenantId()).where('status', 'in', ACCOUNT_OPEN).get();
  return snap.docs.map(doc => Object.assign({ id: doc.id }, doc.data({ serverTimestamps: 'estimate' })))
    .filter(d => branch === 'HQ' || d.branch === branch);
}

async function reportBills(branch) {
  const snap = await db.collection('creditors').where('tenantId', '==', currentTenantId()).where('status', '==', 'Active').get();
  return snap.docs.map(doc => doc.data()).filter(b => branch === 'HQ' || b.branch === branch);
}

// Expenses count against profit; stock purchases don't (their cost is counted when sold)
const isExpense = e => e.type === 'Expense' && !e.voided && !isBranchTransfer(e);
// Money in typed by hand (not from a sale or an account payment)
const isOtherIncome = e => e.type === 'Income' && e.manual === true && !e.voided;

function daysLate(d) {
  const due = accountDate(d.dueDate);
  return due ? Math.floor((Date.now() - due.getTime()) / 86400000) : 0;
}

// ---------- The reports ----------
const REPORT_BUILDERS = {
  async sales(branch, { filters }) {
    const sales = await reportSales(branch, filters);
    const total = sales.reduce((s, x) => s + (Number(x.totalAmount) || 0), 0);
    const cost = sales.reduce((s, x) => s + saleCost(x), 0);
    const group = (keyOf) => {
      const m = {};
      sales.forEach(s => { const k = keyOf(s) || 'Unknown'; m[k] = m[k] || { n: 0, total: 0 }; m[k].n++; m[k].total += Number(s.totalAmount) || 0; });
      return Object.entries(m).sort((a, b) => b[1].total - a[1].total);
    };
    const groupRows = list => list.map(([k, v]) => ({ cells: [escapeHtml(k), String(v.n), rMoney(v.total)], csv: [k, v.n, rNum(v.total)] }));
    const cols3 = first => [{ head: first }, { head: 'Receipts', num: true }, { head: 'Total', num: true }];

    const byDay = {};
    sales.forEach(s => {
      const d = s.date && s.date.toDate ? toDateInput(s.date.toDate()) : 'Unknown';
      byDay[d] = byDay[d] || { n: 0, total: 0 }; byDay[d].n++; byDay[d].total += Number(s.totalAmount) || 0;
    });
    const products = {};
    sales.forEach(s => (s.cart || []).forEach(i => {
      const p = products[i.name] = products[i.name] || { qty: 0, unit: i.unit, revenue: 0, profit: 0 };
      p.qty += Number(i.quantity) || 0;
      p.revenue += lineTotal(i);
      p.profit += lineTotal(i) - (Number(i.cost) || 0) * (Number(i.quantity) || 0);
    }));
    const top = Object.entries(products).sort((a, b) => b[1].revenue - a[1].revenue);

    return rCards([
      ['Total sales', rMoney(total)],
      ['Receipts', String(sales.length)],
      ['Average sale', rMoney(sales.length ? total / sales.length : 0)],
      ['Gross profit', rMoney(total - cost), total - cost < 0 ? 'money-out' : '']
    ]) +
      rTable('By payment type', cols3('Payment type'), groupRows(group(s => s.paymentType || s.tender))) +
      rTable('By cashier', cols3('Sold by'), groupRows(group(s => s.processedBy))) +
      rTable('By day', cols3('Day'), Object.entries(byDay).sort().reverse().map(([k, v]) => ({ cells: [escapeHtml(k), String(v.n), rMoney(v.total)], csv: [k, v.n, rNum(v.total)] }))) +
      rTable('Products sold (best first)', [{ head: 'Item' }, { head: 'Quantity', num: true }, { head: 'Sales', num: true }, { head: 'Profit', num: true }],
        top.map(([name, p]) => ({
          cells: [escapeHtml(name), escapeHtml(qtyText(cleanQty(p.qty), p.unit)), rMoney(p.revenue), `<span class="${p.profit < 0 ? 'money-out' : ''}">${rMoney(p.profit)}</span>`],
          csv: [name, cleanQty(p.qty), rNum(p.revenue), rNum(p.profit)]
        })), { empty: 'No sales for these dates.' });
  },

  async stock(branch) {
    const items = (await reportProducts(branch)).map(p => ({
      name: p.name || 'Unknown item', category: p.category || 'General', branch: p.branch || '', unit: p.unit || 'Pcs',
      stock: cleanQty(p.stock), cost: Number(p.costPrice) || 0, price: Number(p.price) || 0
    })).sort((a, b) => a.name.localeCompare(b.name));
    const atCost = items.reduce((s, i) => s + i.cost * i.stock, 0);
    const atPrice = items.reduce((s, i) => s + i.price * i.stock, 0);
    const low = items.filter(i => i.stock > 0 && i.stock <= LOW_STOCK_LEVEL).length;
    const out = items.filter(i => i.stock <= 0).length;
    const cols = [{ head: 'Item' }, { head: 'Category' }];
    if (branch === 'HQ') cols.push({ head: 'Branch' });
    cols.push({ head: 'In stock', num: true }, { head: 'Cost', num: true }, { head: 'Price', num: true }, { head: 'Value at cost', num: true }, { head: 'Value at price', num: true });
    return rCards([
      ['Products', String(items.length)],
      ['Stock value at cost', rMoney(atCost)],
      ['Stock value at selling price', rMoney(atPrice)],
      ['Low stock / out of stock', `${low} / ${out}`, low + out ? 'money-out' : '']
    ]) + rTable('Stock on hand', cols, items.map(i => {
      const flag = i.stock <= 0 ? ' money-out' : i.stock <= LOW_STOCK_LEVEL ? ' low' : '';
      const cells = [escapeHtml(i.name), escapeHtml(i.category)];
      const csv = [i.name, i.category];
      if (branch === 'HQ') { cells.push(escapeHtml(branchLabel(i.branch))); csv.push(branchLabel(i.branch)); }
      cells.push(`<span class="stock-badge${flag}">${escapeHtml(qtyText(i.stock, i.unit))}</span>`, rMoney(i.cost), rMoney(i.price), rMoney(i.cost * i.stock), rMoney(i.price * i.stock));
      csv.push(i.stock, rNum(i.cost), rNum(i.price), rNum(i.cost * i.stock), rNum(i.price * i.stock));
      return { cells, csv };
    }), { empty: 'No products yet.' }) + rNote(`Low stock means ${LOW_STOCK_LEVEL} or fewer left.`);
  },

  async pnl(branch, { filters }) {
    const [sales, entries] = await Promise.all([reportSales(branch, filters), fetchFinance(branch, filters)]);
    const revenue = sales.reduce((s, x) => s + (Number(x.totalAmount) || 0), 0);
    const cogs = sales.reduce((s, x) => s + saleCost(x), 0);
    const other = entries.filter(isOtherIncome).reduce((s, e) => s + Number(e.amount), 0);
    const expenses = entries.filter(isExpense);
    const expenseTotal = expenses.reduce((s, e) => s + Number(e.amount), 0);
    const withdrawals = entries.filter(e => e.type === 'Owner Withdrawal' && !e.voided).reduce((s, e) => s + Number(e.amount), 0);
    const byWhat = {};
    expenses.forEach(e => { const k = (e.category || e.description || 'Other').trim(); byWhat[k] = (byWhat[k] || 0) + Number(e.amount); });
    const gross = revenue - cogs;
    const net = gross + other - expenseTotal;
    const lines = [
      ['Income', null],
      ['Sales', revenue, { indent: true }],
      ['Less: cost of the goods sold', -cogs, { indent: true }],
      ['Gross profit', gross, { cls: 'stmt-total' }],
      ['Other income (entered in Finance)', other, { indent: true }],
      ['Expenses', null]
    ];
    Object.entries(byWhat).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => lines.push([k, -v, { indent: true }]));
    lines.push(['Total expenses', -expenseTotal, { cls: 'stmt-sub' }]);
    lines.push([net >= 0 ? 'NET PROFIT' : 'NET LOSS', net, { cls: 'stmt-grand' + (net < 0 ? ' money-out' : '') }]);
    return rCards([
      ['Sales', rMoney(revenue)],
      ['Gross profit', rMoney(gross)],
      ['Expenses', rMoney(expenseTotal)],
      ['Net profit', rMoney(net), net < 0 ? 'money-out' : '']
    ]) + rStatement('Profit & loss statement', lines) +
      rNote(`Owner withdrawals in this period: ${rMoney(withdrawals)}. They are not an expense, so they are not taken off the profit. Stock bought is counted when it is sold, as "cost of the goods sold".`);
  },

  async balance(branch) {
    const [entries, products, accounts, bills] = await Promise.all([
      fetchFinance(branch, []), reportProducts(branch), reportAccounts(branch), reportBills(branch)
    ]);
    // Cash and bank: everything recorded in and out, by where the money is
    const TAKEN = 'Taken out of the till (bank / safe / owner)';
    const money = {};
    const add = (k, v) => { money[k] = (money[k] || 0) + v; };
    entries.forEach(e => {
      if (e.voided || isShiftRecord(e)) return;
      if (e.type === 'Cash Banked') { add(tenderLabel(entryTender(e)), -Number(e.amount)); add(TAKEN, Number(e.amount)); return; }
      add(tenderLabel(entryTender(e)), signedAmount(e));
    });
    const cashLines = Object.entries(money).filter(([, v]) => Math.abs(v) >= 0.005).sort((a, b) => b[1] - a[1]);
    const cashTotal = cashLines.reduce((s, [, v]) => s + v, 0);
    const stock = products.reduce((s, p) => s + (Number(p.costPrice) || 0) * cleanQty(p.stock), 0);
    const owing = kind => accounts.filter(d => accountKind(d) === kind && accountState(d) === 'Active').reduce((s, d) => s + (Number(d.balance) || 0), 0);
    const credit = owing('credit'), layby = owing('layby');
    const suppliers = bills.reduce((s, b) => s + (Number(b.balance) || 0), 0);
    const assets = cashTotal + stock + credit + layby;
    const worth = assets - suppliers;

    const lines = [['What the business has', null]];
    cashLines.forEach(([k, v]) => lines.push([k, v, { indent: true }]));
    lines.push(['Stock (at cost)', stock, { indent: true }]);
    lines.push(['Customers owe: credit sales', credit, { indent: true }]);
    lines.push(['Customers owe: laybys', layby, { indent: true }]);
    lines.push(['Total assets', assets, { cls: 'stmt-total' }]);
    lines.push(['What the business owes', null]);
    lines.push(['Suppliers (unpaid bills)', suppliers, { indent: true }]);
    lines.push(['Total liabilities', suppliers, { cls: 'stmt-sub' }]);
    lines.push(["OWNER'S EQUITY (what the business is worth)", worth, { cls: 'stmt-grand' + (worth < 0 ? ' money-out' : '') }]);
    return rCards([
      ['Total assets', rMoney(assets)],
      ['Total liabilities', rMoney(suppliers)],
      ["Owner's equity", rMoney(worth), worth < 0 ? 'money-out' : '']
    ]) + rStatement('Balance sheet', lines) +
      rNote("Worked out from what is recorded in Steady Core: cash and bank from every entry in Finance & Till, stock at cost price, and the balances still owed. Equipment, buildings, loans and anything not recorded here are not included.");
  },

  async credits(branch) {
    return accountReport(branch, 'credit');
  },

  async laybys(branch) {
    return accountReport(branch, 'layby');
  },

  async arrears(branch) {
    const late = (await reportAccounts(branch)).filter(isAccountOverdue).sort((a, b) => daysLate(b) - daysLate(a));
    const buckets = [['1–30 days', 1, 30], ['31–60 days', 31, 60], ['61–90 days', 61, 90], ['Over 90 days', 91, Infinity]];
    const sumOf = list => list.reduce((s, d) => s + (Number(d.balance) || 0), 0);
    const isHQ = branch === 'HQ';
    const cols = [{ head: 'Customer' }, { head: 'Phone' }, { head: 'Type' }];
    if (isHQ) cols.push({ head: 'Branch' });
    cols.push({ head: 'Balance', num: true }, { head: 'Was due' }, { head: 'Days late', num: true });
    return rCards([['Total in arrears', rMoney(sumOf(late)), late.length ? 'money-out' : ''], ['Accounts', String(late.length)]]
      .concat(buckets.map(([label, lo, hi]) => {
        const inBucket = late.filter(d => daysLate(d) >= lo && daysLate(d) <= hi);
        return [label, `${inBucket.length} · ${rMoney(sumOf(inBucket))}`];
      }))) +
      rTable('Overdue accounts (longest overdue first)', cols, late.map(d => {
        const type = accountKind(d) === 'layby' ? 'Layby' : 'Credit sale';
        const cells = [escapeHtml(d.name), escapeHtml(d.phone), type];
        const csv = [d.name, d.phone, type];
        if (isHQ) { cells.push(escapeHtml(branchLabel(d.branch))); csv.push(branchLabel(d.branch)); }
        cells.push(`<strong class="money-out">${rMoney(d.balance)}</strong>`, escapeHtml(shortDate(d.dueDate)), String(daysLate(d)));
        csv.push(rNum(d.balance), shortDate(d.dueDate), daysLate(d));
        return { cells, csv };
      }), { empty: 'No accounts are overdue. 👍' });
  },

  async branches(_branch, { filters }) {
    const [sales, entries, products, accounts] = await Promise.all([
      reportSales('HQ', filters), fetchFinance('HQ', filters), reportProducts('HQ'),
      planAllows('credit') ? reportAccounts('HQ') : Promise.resolve([])
    ]);
    const names = new Set(allBranches.filter(b => b !== 'HQ'));
    [sales, entries, products, accounts].forEach(list => list.forEach(x => { if (x.branch && x.branch !== 'HQ') names.add(x.branch); }));
    const rows = [...names].map(name => {
      const s = sales.filter(x => x.branch === name);
      const total = s.reduce((t, x) => t + (Number(x.totalAmount) || 0), 0);
      const gross = total - s.reduce((t, x) => t + saleCost(x), 0);
      const e = entries.filter(x => x.branch === name);
      const exp = e.filter(isExpense).reduce((t, x) => t + Number(x.amount), 0);
      const other = e.filter(isOtherIncome).reduce((t, x) => t + Number(x.amount), 0);
      const stock = products.filter(p => p.branch === name).reduce((t, p) => t + (Number(p.costPrice) || 0) * cleanQty(p.stock), 0);
      const owed = accounts.filter(d => d.branch === name && accountState(d) === 'Active').reduce((t, d) => t + (Number(d.balance) || 0), 0);
      return { name, receipts: s.length, total, avg: s.length ? total / s.length : 0, gross, exp, net: gross + other - exp, stock, owed };
    }).sort((a, b) => b.total - a.total);
    const sum = k => rows.reduce((t, r) => t + r[k], 0);
    const best = rows.length && rows[0].total > 0 ? rows[0].name : '';
    const totalsRow = { name: 'All branches', receipts: sum('receipts'), total: sum('total'), avg: sum('receipts') ? sum('total') / sum('receipts') : 0, gross: sum('gross'), exp: sum('exp'), net: sum('net'), stock: sum('stock'), owed: sum('owed') };
    const cols = [{ head: 'Branch' }, { head: 'Receipts', num: true }, { head: 'Sales', num: true }, { head: 'Average sale', num: true }, { head: 'Gross profit', num: true }, { head: 'Expenses', num: true }, { head: 'Net profit', num: true }, { head: 'Stock at cost', num: true }, { head: 'Customers owe', num: true }];
    const row = (r, cls) => ({
      cls,
      cells: [escapeHtml(r.name) + (r.name === best ? ' 🏆' : ''), String(r.receipts), rMoney(r.total), rMoney(r.avg), rMoney(r.gross), rMoney(r.exp),
        `<span class="${r.net < 0 ? 'money-out' : ''}">${rMoney(r.net)}</span>`, rMoney(r.stock), rMoney(r.owed)],
      csv: [r.name, r.receipts, rNum(r.total), rNum(r.avg), rNum(r.gross), rNum(r.exp), rNum(r.net), rNum(r.stock), rNum(r.owed)]
    });
    return rCards([
      ['Branches', String(rows.length)],
      ['Total sales', rMoney(totalsRow.total)],
      ['Best seller', best || '-'],
      ['Net profit, all branches', rMoney(totalsRow.net), totalsRow.net < 0 ? 'money-out' : '']
    ]) + rTable('Branches side by side', cols, rows.map(r => row(r)).concat(rows.length > 1 ? [row(totalsRow, 'report-total-row')] : []), { empty: 'No branches yet.' }) +
      rNote('Sales, profit and expenses are for the dates chosen. Stock and what customers owe are as they are now.');
  }
};

async function accountReport(branch, kind) {
  const all = (await reportAccounts(branch)).filter(d => accountKind(d) === kind);
  const open = all.filter(d => accountState(d) === 'Active').sort((a, b) => (isAccountOverdue(b) - isAccountOverdue(a)) || ((accountDate(a.dueDate) || 0) - (accountDate(b.dueDate) || 0)));
  const sumOf = (list, k) => list.reduce((s, d) => s + (Number(d[k]) || 0), 0);
  const late = open.filter(isAccountOverdue);
  const ready = all.filter(d => accountState(d) === 'Paid');
  const isHQ = branch === 'HQ';
  const cols = [{ head: 'Customer' }, { head: 'Phone' }];
  if (isHQ) cols.push({ head: 'Branch' });
  cols.push({ head: kind === 'layby' ? 'Items' : 'Bought' }, { head: 'Total', num: true }, { head: 'Paid', num: true }, { head: 'Balance', num: true }, { head: kind === 'layby' ? 'Pay by' : 'Due' }, { head: 'Status' });
  const cards = [
    [kind === 'layby' ? 'Still to pay on laybys' : 'Total owed on credit', rMoney(sumOf(open, 'balance'))],
    ['Open accounts', String(open.length)],
    ['Already paid in', rMoney(sumOf(open, 'paid'))],
    ['Overdue', `${late.length} · ${rMoney(sumOf(late, 'balance'))}`, late.length ? 'money-out' : '']
  ];
  if (kind === 'layby') cards.push(['Paid, waiting to collect', String(ready.length)]);
  return rCards(cards) + rTable(kind === 'layby' ? 'Laybys being paid' : 'Credit sales still owing', cols, open.map(d => {
    const lateNow = isAccountOverdue(d);
    const what = kind === 'layby' ? (d.items || '') : (d.assetDescription || d.items || '');
    const cells = [escapeHtml(d.name), escapeHtml(d.phone)];
    const csv = [d.name, d.phone];
    if (isHQ) { cells.push(escapeHtml(branchLabel(d.branch))); csv.push(branchLabel(d.branch)); }
    cells.push(escapeHtml(what), rMoney(d.total), rMoney(d.paid), `<strong class="money-out">${rMoney(d.balance)}</strong>`,
      `<span class="${lateNow ? 'money-out' : ''}">${escapeHtml(shortDate(d.dueDate))}</span>`, lateNow ? `<strong class="money-out">Overdue ${daysLate(d)} days</strong>` : 'On time');
    csv.push(what, rNum(d.total), rNum(d.paid), rNum(d.balance), shortDate(d.dueDate), lateNow ? `Overdue ${daysLate(d)} days` : 'On time');
    return { cells, csv };
  }), { empty: kind === 'layby' ? 'No laybys being paid.' : 'No credit sales owing.' });
}

// ==========================================
// HUMAN RESOURCES: employees, monthly payslips and payroll (Pro plan, Admins and Managers)
// ==========================================
// employees: one record per person. payslips: one per employee per month, id `${employeeId}_${YYYY-MM}`.
// A payslip is a Draft until it is paid; paying books the net pay in Finance as "Salaries & wages"
// and can add the PAYE, AIDS levy and NSSA owed to Creditors, so they are paid on time.
// Pay rates live in settings/payroll_<shop>. The defaults are a starting point only: the owner
// checks them against the current ZIMRA tables and NSSA rates (they change in the national budget).

const PAYROLL_CATEGORY = 'Salaries & wages';
const PAYROLL_DEFAULTS = {
  payeBands: [
    { upTo: 100, rate: 0 }, { upTo: 300, rate: 20 }, { upTo: 1000, rate: 25 },
    { upTo: 2000, rate: 30 }, { upTo: 3000, rate: 35 }, { upTo: null, rate: 40 }
  ],
  aidsLevy: 3,          // % of PAYE
  nssaRate: 4.5,        // employee's share, % of insurable earnings
  employerNssaRate: 4.5,
  nssaCeiling: 700,     // most earnings NSSA is worked out on, per month (0 = no limit)
  nssaBeforeTax: true,  // the employee's NSSA comes off before PAYE is worked out
  annualLeaveDays: 22,  // working days of annual leave a year, unless set on the employee
  workingDaysPerMonth: 26 // a day's pay for unpaid leave = basic salary / this
};

let payrollRates = null;      // as saved, or null if never saved (the defaults are used)
let hrEmployees = [];
let hrPayslips = [];          // the month showing on the Payroll tab
let hrTab = 'employees';
let hrLoadId = 0;
let editingPayslip = null;
let payingSlips = [];

function hrRates() {
  return Object.assign({}, PAYROLL_DEFAULTS, payrollRates || {});
}

// ---------- The sums (no screen code, so they can be checked on their own) ----------
function bandTax(amount, bands) {
  let tax = 0, from = 0;
  for (const b of bands) {
    const to = b.upTo === null || b.upTo === undefined || b.upTo === '' ? Infinity : Number(b.upTo);
    if (amount > from) tax += (Math.min(amount, to) - from) * (Number(b.rate) || 0) / 100;
    if (amount <= to) break;
    from = to;
  }
  return tax;
}

function calcPayslip(earnings, deductions, rates) {
  const r = Object.assign({}, PAYROLL_DEFAULTS, rates || {});
  const lines = (earnings || []).filter(e => Number(e.amount) > 0)
    .map(e => ({ name: String(e.name || 'Earnings'), amount: roundMoney(Number(e.amount)), taxable: e.taxable !== false }));
  const other = (deductions || []).filter(d => Number(d.amount) > 0)
    .map(d => ({ name: String(d.name || 'Deduction'), amount: roundMoney(Number(d.amount)) }));
  const gross = roundMoney(lines.reduce((s, e) => s + e.amount, 0));
  const taxableEarnings = lines.filter(e => e.taxable).reduce((s, e) => s + e.amount, 0);
  const ceiling = Number(r.nssaCeiling) || 0;
  const insurable = ceiling > 0 ? Math.min(gross, ceiling) : gross;
  const nssa = roundMoney(insurable * (Number(r.nssaRate) || 0) / 100);
  const employerNssa = roundMoney(insurable * (Number(r.employerNssaRate) || 0) / 100);
  const taxable = roundMoney(Math.max(0, taxableEarnings - (r.nssaBeforeTax ? nssa : 0)));
  const paye = roundMoney(bandTax(taxable, r.payeBands || []));
  const aidsLevy = roundMoney(paye * (Number(r.aidsLevy) || 0) / 100);
  const otherTotal = roundMoney(other.reduce((s, d) => s + d.amount, 0));
  const totalDeductions = roundMoney(paye + aidsLevy + nssa + otherTotal);
  return {
    earnings: lines, deductions: other, gross, taxable, paye, aidsLevy, nssa, employerNssa,
    otherDeductions: otherTotal, totalDeductions, net: roundMoney(gross - totalDeductions)
  };
}

function periodNow() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function periodLabel(period) {
  const [y, m] = String(period).split('-').map(Number);
  if (!y || !m) return String(period || '');
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

// Works for this month: started on or before its last day, and hadn't left before its first day
function worksInPeriod(emp, period) {
  const [y, m] = period.split('-').map(Number);
  const first = `${period}-01`;
  const last = `${period}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  if (emp.startDate && emp.startDate > last) return false;
  if (emp.status === 'Left' && emp.leftDate && emp.leftDate < first) return false;
  if (emp.status === 'Left' && !emp.leftDate) return false;
  return true;
}

function slipFromEmployee(emp, period, rates, unpaidDays) {
  const earnings = [{ name: 'Basic salary', amount: Number(emp.basicSalary) || 0, taxable: true }]
    .concat((emp.allowances || []).map(a => ({ name: a.name, amount: a.amount, taxable: a.taxable !== false })));
  const deductions = (emp.deductions || []).slice();
  if (unpaidDays > 0) deductions.push({ name: `Unpaid leave (${unpaidDays} day${unpaidDays === 1 ? '' : 's'})`, amount: unpaidLeaveDeduction(emp, unpaidDays, rates) });
  const sums = calcPayslip(earnings, deductions, rates);
  return Object.assign({
    employeeId: emp.id, employeeName: emp.name, empNo: emp.empNo || '', jobTitle: emp.jobTitle || '',
    branch: emp.branch || 'HQ', idNumber: emp.idNumber || '', nssaNumber: emp.nssaNumber || '',
    payTo: [emp.payMethod, emp.payAccount].filter(Boolean).join(': '),
    period: period, status: 'Draft', tenantId: currentTenantId()
  }, sums);
}

// ---------- Opening the screen ----------
async function openHR() {
  await loadPayrollRates();
  showHRTab(hrTab);
}

function loadHR() {
  if (hrTab === 'payroll') loadPayroll(); else if (hrTab === 'leave') loadLeave(); else if (hrTab === 'rates') showPayRates(); else loadEmployees();
}

function showHRTab(tab) {
  hrTab = tab;
  ['employees', 'payroll', 'leave', 'rates'].forEach(t => {
    document.getElementById('hr-' + t).style.display = t === tab ? 'block' : 'none';
    const btn = document.querySelector(`#hrTabs [data-tab="${t}"]`);
    if (btn) btn.setAttribute('aria-pressed', t === tab ? 'true' : 'false');
  });
  if (tab === 'payroll' && !document.getElementById('payrollMonth').value) document.getElementById('payrollMonth').value = periodNow();
  loadHR();
}

async function loadPayrollRates() {
  try {
    const snap = await db.collection('settings').doc('payroll_' + currentTenantId()).get();
    payrollRates = snap.exists ? snap.data() : null;
  } catch (e) {
    console.error("Could not load the pay rates:", e);
  }
}

// ---------- Employees ----------
async function loadEmployees() {
  const loadId = ++hrLoadId;
  showLoadError('hrError', null);
  const body = document.getElementById('employeesTableBody');
  body.innerHTML = '<tr><td class="inv-empty" colspan="7">Loading employees...</td></tr>';
  try {
    const snap = await db.collection('employees').where('tenantId', '==', currentTenantId()).get();
    if (loadId !== hrLoadId) return;
    hrEmployees = snap.docs.map(doc => Object.assign({ id: doc.id }, doc.data()))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    renderEmployees();
  } catch (error) {
    if (loadId !== hrLoadId) return;
    body.innerHTML = '<tr><td class="inv-empty" colspan="7">Nothing to show.</td></tr>';
    showLoadError('hrError', error);
  }
}

function branchEmployees() {
  const branch = document.getElementById('activeBranch').value;
  return hrEmployees.filter(e => branch === 'HQ' || e.branch === branch);
}

function renderEmployees() {
  const showLeft = document.getElementById('empShowLeft').checked;
  const term = document.getElementById('empSearch').value.trim().toLowerCase();
  const mine = branchEmployees();
  const active = mine.filter(e => e.status !== 'Left');
  document.getElementById('hr-emp-count').textContent = active.length;
  document.getElementById('hr-emp-basic').textContent = moneyText(active.reduce((s, e) => s + (Number(e.basicSalary) || 0), 0));
  const rows = mine.filter(e => (showLeft || e.status !== 'Left') &&
    (!term || [e.name, e.empNo, e.jobTitle, e.phone, e.idNumber].join(' ').toLowerCase().includes(term)));
  const body = document.getElementById('employeesTableBody');
  if (!rows.length) {
    body.innerHTML = `<tr><td class="inv-empty" colspan="7">${mine.length ? 'No employees match.' : 'No employees yet. Press "+ Add employee".'}</td></tr>`;
    return;
  }
  body.innerHTML = rows.map(e => `
    <tr${e.status === 'Left' ? ' class="hr-left"' : ''}>
      <td class="inv-item"><b>${escapeHtml(e.name)}</b>${e.empNo ? `<br><small>${escapeHtml(e.empNo)}</small>` : ''}</td>
      <td data-label="Job">${escapeHtml(e.jobTitle || '')}</td>
      <td data-label="Branch">${escapeHtml(e.branch || '')}</td>
      <td data-label="Phone">${escapeHtml(e.phone || '')}</td>
      <td class="inv-num" data-label="Basic salary">${moneyText(Number(e.basicSalary) || 0)}</td>
      <td data-label="Status">${e.status === 'Left' ? `<span class="q-badge q-cancelled">Left${e.leftDate ? ' ' + escapeHtml(e.leftDate) : ''}</span>` : '<span class="q-badge q-open">Active</span>'}</td>
      <td class="inv-actions no-print" data-label="Actions">
        <button type="button" onclick="openEmployeeModal('${e.id}')">Edit</button>
        <button type="button" onclick="openPayslipHistory('${e.id}')">Payslips</button>
        ${e.status === 'Left'
          ? `<button type="button" onclick="setEmployeeLeft('${e.id}', false)">Rehire</button>`
          : `<button type="button" class="inv-delete" onclick="setEmployeeLeft('${e.id}', true)">Left</button>`}
      </td>
    </tr>`).join('');
}

// Lines editor for allowances and deductions: rows of name, amount (and "taxed" for earnings)
function renderPayLines(containerId, lines, withTaxable) {
  const box = document.getElementById(containerId);
  box.innerHTML = (lines || []).map((l, i) => `
    <div class="pay-line" data-i="${i}">
      <input type="text" class="pl-name" maxlength="60" placeholder="${withTaxable ? 'e.g. Transport allowance' : 'e.g. Loan repayment'}" value="${escapeHtml(l.name || '')}">
      <input type="number" class="pl-amount" min="0" step="0.01" placeholder="Amount" value="${l.amount === undefined || l.amount === '' ? '' : Number(l.amount)}">
      ${withTaxable ? `<label class="pl-taxable"><input type="checkbox" class="pl-tax" ${l.taxable === false ? '' : 'checked'}> taxed</label>` : ''}
      <button type="button" class="pos-back-btn pl-remove" aria-label="Remove line" onclick="removePayLine('${containerId}', ${i}, ${withTaxable})">✕</button>
    </div>`).join('');
}

function readPayLines(containerId, withTaxable) {
  return Array.from(document.querySelectorAll(`#${containerId} .pay-line`)).map(row => {
    const line = { name: row.querySelector('.pl-name').value.trim(), amount: roundMoney(Number(row.querySelector('.pl-amount').value) || 0) };
    if (withTaxable) line.taxable = row.querySelector('.pl-tax').checked;
    return line;
  });
}

function addPayLine(containerId, withTaxable) {
  const lines = readPayLines(containerId, withTaxable);
  lines.push(withTaxable ? { name: '', amount: '', taxable: true } : { name: '', amount: '' });
  renderPayLines(containerId, lines, withTaxable);
  if (containerId.startsWith('slip')) updateSlipPreview();
}

function removePayLine(containerId, index, withTaxable) {
  const lines = readPayLines(containerId, withTaxable);
  lines.splice(index, 1);
  renderPayLines(containerId, lines, withTaxable);
  if (containerId.startsWith('slip')) updateSlipPreview();
}

function nextEmpNo() {
  const nums = hrEmployees.map(e => Number(String(e.empNo || '').replace(/\D/g, '')) || 0);
  return 'EMP-' + String((nums.length ? Math.max(...nums) : 0) + 1).padStart(3, '0');
}

function openEmployeeModal(id) {
  if (!canManageStock()) return;
  const emp = id ? hrEmployees.find(e => e.id === id) : null;
  const set = (field, value) => { document.getElementById(field).value = value === undefined || value === null ? '' : value; };
  document.getElementById('employeeTitle').textContent = emp ? 'Edit employee' : 'Add employee';
  set('empId', emp ? emp.id : '');
  set('empName', emp && emp.name);
  set('empNo', emp ? emp.empNo : nextEmpNo());
  set('empJob', emp && emp.jobTitle);
  set('empPhone', emp && emp.phone);
  set('empEmail', emp && emp.email);
  set('empIdNumber', emp && emp.idNumber);
  set('empAddress', emp && emp.address);
  set('empStart', emp ? emp.startDate : toDateInput(new Date()));
  set('empLeaveDays', emp ? emp.annualLeaveDays : '');
  set('empBasic', emp ? emp.basicSalary : '');
  set('empNssaNo', emp && emp.nssaNumber);
  set('empPayMethod', (emp && emp.payMethod) || 'Bank');
  set('empPayAccount', emp && emp.payAccount);
  set('empNextOfKin', emp && emp.nextOfKin);
  set('empNotes', emp && emp.notes);
  fillBranchSelect('empBranch', emp ? emp.branch : document.getElementById('activeBranch').value);
  renderPayLines('empAllowances', emp ? emp.allowances : [], true);
  renderPayLines('empDeductions', emp ? emp.deductions : [], false);
  document.getElementById('employeeModal').style.display = 'flex';
  document.getElementById('empName').focus();
}

function closeEmployeeModal() {
  document.getElementById('employeeModal').style.display = 'none';
}

async function saveEmployee() {
  if (!canManageStock()) return;
  const value = id => document.getElementById(id).value.trim();
  const id = value('empId');
  const name = value('empName');
  const basic = Number(value('empBasic'));
  if (!name) return alert("Enter the employee's name.");
  if (!(basic >= 0) || value('empBasic') === '') return alert("Enter the basic monthly salary (0 or more).");
  if (!value('empStart')) return alert("Enter the date they started.");
  if (value('empLeaveDays') !== '' && !(Number(value('empLeaveDays')) >= 0)) return alert("Enter the annual leave days as 0 or more, or leave it blank.");
  const allowances = readPayLines('empAllowances', true).filter(l => l.name || l.amount);
  const deductions = readPayLines('empDeductions', false).filter(l => l.name || l.amount);
  if ([...allowances, ...deductions].some(l => !l.name || !(l.amount > 0))) return alert("Each allowance and deduction needs a name and an amount above 0, or remove the empty line.");

  const record = {
    name: name, empNo: value('empNo'), jobTitle: value('empJob'), phone: value('empPhone'), email: value('empEmail'),
    idNumber: value('empIdNumber'), address: value('empAddress'), startDate: value('empStart'),
    annualLeaveDays: value('empLeaveDays') === '' ? null : Number(value('empLeaveDays')),
    basicSalary: roundMoney(basic), branch: value('empBranch'), nssaNumber: value('empNssaNo'),
    payMethod: value('empPayMethod'), payAccount: value('empPayAccount'), nextOfKin: value('empNextOfKin'),
    notes: value('empNotes'), allowances: allowances, deductions: deductions, tenantId: currentTenantId()
  };
  const btn = document.getElementById('saveEmployeeBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    if (id) batch.update(db.collection('employees').doc(id), Object.assign(record, { updatedBy: loggedInUser, updatedAt: timeNow() }));
    else batch.set(db.collection('employees').doc(), Object.assign(record, { status: 'Active', createdBy: loggedInUser, createdAt: timeNow() }));
    await commitOrQueue(batch, `Employee ${name}`);
    closeEmployeeModal();
    loadEmployees();
  } catch (error) {
    alert("The employee was not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

async function setEmployeeLeft(id, left) {
  const emp = hrEmployees.find(e => e.id === id);
  if (!emp || !canManageStock()) return;
  let update;
  if (left) {
    const date = prompt(`${emp.name} has left. On what date? (YYYY-MM-DD)\n\nThey stay on record, and get a payslip for that last month.`, toDateInput(new Date()));
    if (date === null) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date.trim())) return alert("Enter the date as YYYY-MM-DD, for example 2026-12-31.");
    update = { status: 'Left', leftDate: date.trim() };
  } else {
    if (!confirm(`Take ${emp.name} back on as an active employee?`)) return;
    update = { status: 'Active', leftDate: null };
  }
  try {
    const batch = db.batch();
    batch.update(db.collection('employees').doc(id), Object.assign(update, { updatedBy: loggedInUser, updatedAt: timeNow() }));
    await commitOrQueue(batch, `Employee ${emp.name}`);
    loadEmployees();
  } catch (error) {
    alert("Not saved: " + error.message);
  }
}

// ---------- Payroll for a month ----------
async function loadPayroll() {
  const loadId = ++hrLoadId;
  showLoadError('hrError', null);
  const period = document.getElementById('payrollMonth').value || periodNow();
  document.getElementById('payrollRatesWarning').style.display = payrollRates ? 'none' : '';
  const body = document.getElementById('payrollTableBody');
  body.innerHTML = '<tr><td class="inv-empty" colspan="9">Loading payslips...</td></tr>';
  try {
    const [slips, emps] = await Promise.all([
      db.collection('payslips').where('tenantId', '==', currentTenantId()).where('period', '==', period).get(),
      db.collection('employees').where('tenantId', '==', currentTenantId()).get()
    ]);
    if (loadId !== hrLoadId) return;
    hrEmployees = emps.docs.map(doc => Object.assign({ id: doc.id }, doc.data()));
    const branch = document.getElementById('activeBranch').value;
    hrPayslips = slips.docs.map(doc => Object.assign({ id: doc.id }, doc.data({ serverTimestamps: 'estimate' })))
      .filter(s => branch === 'HQ' || s.branch === branch)
      .sort((a, b) => String(a.employeeName).localeCompare(String(b.employeeName)));
    renderPayroll();
  } catch (error) {
    if (loadId !== hrLoadId) return;
    body.innerHTML = '<tr><td class="inv-empty" colspan="9">Nothing to show.</td></tr>';
    showLoadError('hrError', error);
  }
}

function payrollTotals(slips) {
  const sum = f => roundMoney(slips.reduce((s, x) => s + (Number(x[f]) || 0), 0));
  return { gross: sum('gross'), paye: sum('paye'), aidsLevy: sum('aidsLevy'), nssa: sum('nssa'),
    employerNssa: sum('employerNssa'), other: sum('otherDeductions'), net: sum('net') };
}

function renderPayroll() {
  const period = document.getElementById('payrollMonth').value || periodNow();
  const t = payrollTotals(hrPayslips);
  const unpaid = hrPayslips.filter(s => s.status !== 'Paid');
  const missing = branchEmployees().filter(e => worksInPeriod(e, period) && !hrPayslips.some(s => s.employeeId === e.id));
  document.getElementById('hr-pay-gross').textContent = moneyText(t.gross);
  document.getElementById('hr-pay-tax').textContent = moneyText(t.paye + t.aidsLevy);
  document.getElementById('hr-pay-nssa').textContent = moneyText(t.nssa + t.employerNssa);
  document.getElementById('hr-pay-net').textContent = moneyText(t.net);
  document.getElementById('hr-pay-status').textContent = `${hrPayslips.length - unpaid.length} paid · ${unpaid.length} not yet`;
  document.getElementById('makePayslipsBtn').textContent = missing.length
    ? `Make payslips for ${missing.length} employee${missing.length === 1 ? '' : 's'}` : 'All payslips made';
  document.getElementById('makePayslipsBtn').disabled = !missing.length;
  document.getElementById('payAllBtn').disabled = !unpaid.length;
  document.getElementById('payAllBtn').textContent = unpaid.length ? `Pay ${unpaid.length} unpaid (${moneyText(payrollTotals(unpaid).net)})` : 'Nothing to pay';

  const body = document.getElementById('payrollTableBody');
  if (!hrPayslips.length) {
    body.innerHTML = `<tr><td class="inv-empty" colspan="9">No payslips for ${escapeHtml(periodLabel(period))} yet.${missing.length ? ' Press "Make payslips".' : ''}</td></tr>`;
    return;
  }
  body.innerHTML = hrPayslips.map(s => `
    <tr>
      <td class="inv-item"><b>${escapeHtml(s.employeeName)}</b><br><small>${escapeHtml([s.jobTitle, s.branch].filter(Boolean).join(' · '))}</small></td>
      <td class="inv-num" data-label="Gross">${moneyText(s.gross)}</td>
      <td class="inv-num" data-label="PAYE">${moneyText(s.paye)}</td>
      <td class="inv-num" data-label="AIDS levy">${moneyText(s.aidsLevy)}</td>
      <td class="inv-num" data-label="NSSA">${moneyText(s.nssa)}</td>
      <td class="inv-num" data-label="Other">${moneyText(s.otherDeductions)}</td>
      <td class="inv-num" data-label="Net pay"><b>${moneyText(s.net)}</b></td>
      <td data-label="Status">${s.status === 'Paid' ? `<span class="q-badge q-sold">Paid</span>` : '<span class="q-badge q-open">Not paid</span>'}</td>
      <td class="inv-actions no-print" data-label="Actions">
        <button type="button" onclick="printPayslips(['${s.id}'])">Print</button>
        ${s.status === 'Paid' ? '' : `
        <button type="button" onclick="openPayslipEdit('${s.id}')">Edit</button>
        <button type="button" onclick="openPayModal(['${s.id}'])">Pay</button>
        <button type="button" class="inv-delete" onclick="deletePayslip('${s.id}')">Delete</button>`}
      </td>
    </tr>`).join('');
}

async function makePayslips() {
  if (!canManageStock()) return;
  const period = document.getElementById('payrollMonth').value || periodNow();
  const missing = branchEmployees().filter(e => worksInPeriod(e, period) && !hrPayslips.some(s => s.employeeId === e.id));
  if (!missing.length) return;
  if (!payrollRates && !confirm("The pay rates (PAYE bands, AIDS levy, NSSA) haven't been checked yet, so the starting values will be used.\n\nMake the payslips anyway? You can still edit them before paying.")) return;
  const btn = document.getElementById('makePayslipsBtn');
  btn.disabled = true;
  try {
    const rates = hrRates();
    const year = Number(period.slice(0, 4));
    const leave = (await Promise.all([fetchLeave({ year }), fetchLeave({ year: year - 1 })])).flat(); // leave from December can run into January
    const batch = db.batch();
    missing.forEach(e => batch.set(db.collection('payslips').doc(`${e.id}_${period}`),
      Object.assign(slipFromEmployee(e, period, rates, unpaidDaysIn(leave, e.id, period)), { createdBy: loggedInUser, date: timeNow() })));
    await commitOrQueue(batch, `Payslips for ${periodLabel(period)}`);
    loadPayroll();
  } catch (error) {
    alert("The payslips were not made: " + error.message);
    btn.disabled = false;
  }
}

async function deletePayslip(id) {
  const slip = hrPayslips.find(s => s.id === id);
  if (!slip || slip.status === 'Paid') return;
  if (!confirm(`Delete ${slip.employeeName}'s payslip for ${periodLabel(slip.period)}? You can make it again afterwards.`)) return;
  try {
    const batch = db.batch();
    batch.delete(db.collection('payslips').doc(id));
    await commitOrQueue(batch, `Delete payslip for ${slip.employeeName}`);
    loadPayroll();
  } catch (error) {
    alert("Not deleted: " + error.message);
  }
}

// ---------- Editing one payslip (overtime, bonus, advances...) ----------
function openPayslipEdit(id) {
  const slip = hrPayslips.find(s => s.id === id);
  if (!slip || slip.status === 'Paid') return;
  editingPayslip = slip;
  document.getElementById('slipEditTitle').textContent = `${editingPayslip.employeeName} · ${periodLabel(editingPayslip.period)}`;
  renderPayLines('slipEarnings', editingPayslip.earnings, true);
  renderPayLines('slipDeductions', editingPayslip.deductions, false);
  document.getElementById('slipEditModal').style.display = 'flex';
  updateSlipPreview();
}

function closePayslipEdit() {
  document.getElementById('slipEditModal').style.display = 'none';
  editingPayslip = null;
}

function updateSlipPreview() {
  const s = calcPayslip(readPayLines('slipEarnings', true), readPayLines('slipDeductions', false), hrRates());
  document.getElementById('slipPreview').innerHTML =
    `Gross ${moneyText(s.gross)} − PAYE ${moneyText(s.paye)} − AIDS levy ${moneyText(s.aidsLevy)} − NSSA ${moneyText(s.nssa)}` +
    (s.otherDeductions ? ` − other ${moneyText(s.otherDeductions)}` : '') +
    ` = <b>Net pay ${moneyText(s.net)}</b>` + (s.net < 0 ? ' <span class="money-out">(less than nothing: check the deductions)</span>' : '');
}

async function savePayslipEdit() {
  if (!editingPayslip) return;
  const earnings = readPayLines('slipEarnings', true).filter(l => l.name || l.amount);
  const deductions = readPayLines('slipDeductions', false).filter(l => l.name || l.amount);
  if ([...earnings, ...deductions].some(l => !l.name || !(l.amount > 0))) return alert("Each line needs a name and an amount above 0, or remove the empty line.");
  const sums = calcPayslip(earnings, deductions, hrRates());
  if (sums.net < 0) return alert("The deductions are more than the pay. Check the amounts.");
  const btn = document.getElementById('saveSlipBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    batch.update(db.collection('payslips').doc(editingPayslip.id), Object.assign(sums, { updatedBy: loggedInUser, updatedAt: timeNow() }));
    await commitOrQueue(batch, `Payslip for ${editingPayslip.employeeName}`);
    closePayslipEdit();
    loadPayroll();
  } catch (error) {
    alert("The payslip was not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Paying: net pay into Finance, tax and NSSA owed into Creditors ----------
function openPayModal(ids) {
  if (!canManageStock()) return;
  payingSlips = (ids || hrPayslips.filter(s => s.status !== 'Paid').map(s => s.id))
    .map(id => hrPayslips.find(s => s.id === id)).filter(s => s && s.status !== 'Paid');
  if (!payingSlips.length) return;
  const t = payrollTotals(payingSlips);
  document.getElementById('paySlipsSummary').innerHTML =
    `${payingSlips.length === 1 ? escapeHtml(payingSlips[0].employeeName) : payingSlips.length + ' employees'} · ${escapeHtml(periodLabel(payingSlips[0].period))}<br>` +
    `Net pay to hand over: <b>${moneyText(t.net)}</b><br>` +
    `Still owed afterwards: ZIMRA ${moneyText(t.paye + t.aidsLevy)} (PAYE + AIDS levy), NSSA ${moneyText(t.nssa + t.employerNssa)} (employee + employer).`;
  const branchSel = document.getElementById('paySlipsBranch');
  branchSel.innerHTML = `<option value="">Each employee's own branch</option>` +
    allBranches.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n === 'HQ' ? 'Main (head office)' : n)}</option>`).join('');
  document.getElementById('paySlipsTender').value = 'Bank / Other';
  document.getElementById('paySlipsBills').checked = true;
  document.getElementById('paySlipsModal').style.display = 'flex';
}

function closePayModal() {
  document.getElementById('paySlipsModal').style.display = 'none';
  payingSlips = [];
}

// The 10th of the month after the pay month: when ZIMRA and NSSA expect the money
function remitDueDate(period) {
  const [y, m] = period.split('-').map(Number);
  return new Date(y, m, 10, 23, 59, 59);
}

async function confirmPaySlips() {
  if (!payingSlips.length) return;
  const tender = document.getElementById('paySlipsTender').value;
  const chosenBranch = document.getElementById('paySlipsBranch').value;
  const addBills = document.getElementById('paySlipsBills').checked;
  const branchOf = s => chosenBranch || s.branch || 'HQ';
  const cash = tender === CASH_USD || tender === CASH_ZIG;
  if (cash && payingSlips.some(s => branchOf(s) === 'HQ')) return alert("Cash comes out of a branch's till: choose that branch, or pay from the bank or EcoCash.");

  const btn = document.getElementById('paySlipsBtn');
  btn.disabled = true;
  try {
    const period = payingSlips[0].period;
    const batch = db.batch();
    const now = timeNow();
    payingSlips.forEach(s => {
      const entryRef = db.collection('finance').doc();
      const entry = {
        date: now, type: 'Expense', category: PAYROLL_CATEGORY, amount: roundMoney(s.net),
        description: `Salary: ${s.employeeName} (${periodLabel(s.period)})`,
        branch: branchOf(s), tenantId: currentTenantId(), user: loggedInUser, tender: tender, payslipId: s.id
      };
      if (tender === CASH_ZIG || tender === 'EcoCash') entry.rate = tenderRate(tender);
      batch.set(entryRef, entry);
      batch.update(db.collection('payslips').doc(s.id), {
        status: 'Paid', paidAt: now, paidBy: loggedInUser, paidFrom: tender, financeId: entryRef.id, remitBilled: addBills
      });
    });
    if (addBills) {
      const t = payrollTotals(payingSlips);
      const due = firebase.firestore.Timestamp.fromDate(remitDueDate(period));
      const billDate = firebase.firestore.Timestamp.fromDate(new Date());
      const who = payingSlips.length === 1 ? payingSlips[0].employeeName : `${payingSlips.length} employees`;
      const bill = (supplier, total, description) => batch.set(db.collection('creditors').doc(), {
        supplier, phone: '', reference: `Payroll ${period}`, category: 'Expense', description,
        total: roundMoney(total), balance: roundMoney(total), paid: 0, branch: 'HQ',
        billDate, dueDate: due, status: 'Active', tenantId: currentTenantId(), createdBy: loggedInUser, createdAt: now
      });
      if (t.paye + t.aidsLevy > 0.005) bill('ZIMRA', t.paye + t.aidsLevy, `PAYE ${moneyText(t.paye)} + AIDS levy ${moneyText(t.aidsLevy)}, ${periodLabel(period)} (${who})`);
      if (t.nssa + t.employerNssa > 0.005) bill('NSSA', t.nssa + t.employerNssa, `Employee ${moneyText(t.nssa)} + employer ${moneyText(t.employerNssa)}, ${periodLabel(period)} (${who})`);
    }
    const confirmed = await commitOrQueue(batch, `Salaries for ${periodLabel(period)}`);
    const count = payingSlips.length;
    closePayModal();
    alert(`${count} payslip${count === 1 ? '' : 's'} marked paid and recorded in Finance as ${PAYROLL_CATEGORY}.` +
      (addBills ? "\nWhat's owed to ZIMRA and NSSA is now in Creditors, due on the 10th of next month." : '') +
      (confirmed ? '' : "\n\nNo internet right now: it will upload by itself when the connection is back."));
    loadPayroll();
  } catch (error) {
    alert("The payment was not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

// ---------- One employee's payslips over time ----------
async function openPayslipHistory(empId) {
  const emp = hrEmployees.find(e => e.id === empId);
  if (!emp) return;
  document.getElementById('slipHistoryTitle').textContent = `Payslips: ${emp.name}`;
  const body = document.getElementById('slipHistoryBody');
  body.innerHTML = '<tr><td class="inv-empty" colspan="4">Loading...</td></tr>';
  document.getElementById('slipHistoryModal').style.display = 'flex';
  try {
    const snap = await db.collection('payslips').where('tenantId', '==', currentTenantId()).where('employeeId', '==', empId).get();
    const slips = snap.docs.map(doc => Object.assign({ id: doc.id }, doc.data())).sort((a, b) => String(b.period).localeCompare(String(a.period)));
    slips.forEach(s => { if (!hrPayslips.some(x => x.id === s.id)) hrPayslips.push(s); });
    body.innerHTML = slips.length ? slips.map(s => `
      <tr><td>${escapeHtml(periodLabel(s.period))}</td><td class="inv-num" data-label="Gross">${moneyText(s.gross)}</td><td class="inv-num" data-label="Net pay"><b>${moneyText(s.net)}</b></td>
      <td data-label="Status">${s.status === 'Paid' ? 'Paid' : 'Not paid'} <button type="button" onclick="printPayslips(['${s.id}'])">Print</button></td></tr>`).join('')
      : '<tr><td class="inv-empty" colspan="4">No payslips yet.</td></tr>';
  } catch (error) {
    body.innerHTML = `<tr><td class="inv-empty" colspan="4">Could not load: ${escapeHtml(error.message)}</td></tr>`;
  }
}

// ---------- Printing ----------
function payslipHtml(s) {
  const shop = (currentTenant && currentTenant.businessName) || 'Steady Core POS';
  const row = (name, amount) => `<tr><td>${escapeHtml(name)}</td><td class="num">${moneyText(amount)}</td></tr>`;
  const earnings = (s.earnings || []).map(e => row(e.name + (e.taxable === false ? ' (not taxed)' : ''), e.amount)).join('');
  const deductions = [['PAYE', s.paye], ['AIDS levy', s.aidsLevy], ['NSSA', s.nssa]].filter(d => d[1] > 0).map(d => row(d[0], d[1])).join('') +
    (s.deductions || []).map(d => row(d.name, d.amount)).join('');
  const paid = s.status === 'Paid' && s.paidAt && s.paidAt.toDate ? `Paid ${s.paidAt.toDate().toLocaleDateString()}` : (s.status === 'Paid' ? 'Paid' : 'Not yet paid');
  return `
    <div class="payslip">
      <div class="quote-head">
        <div><h1>${escapeHtml(shop)}</h1><p>${escapeHtml(s.branch || '')}</p></div>
        <div class="quote-title"><h2>PAYSLIP</h2><p>${escapeHtml(periodLabel(s.period))}</p></div>
      </div>
      <table class="quote-meta">
        <tr><td>Employee</td><td>${escapeHtml(s.employeeName)}${s.empNo ? ' (' + escapeHtml(s.empNo) + ')' : ''}</td></tr>
        ${s.jobTitle ? `<tr><td>Job</td><td>${escapeHtml(s.jobTitle)}</td></tr>` : ''}
        ${s.idNumber ? `<tr><td>ID number</td><td>${escapeHtml(s.idNumber)}</td></tr>` : ''}
        ${s.nssaNumber ? `<tr><td>NSSA number</td><td>${escapeHtml(s.nssaNumber)}</td></tr>` : ''}
        ${s.payTo ? `<tr><td>Paid to</td><td>${escapeHtml(s.payTo)}</td></tr>` : ''}
      </table>
      <div class="payslip-cols">
        <table class="quote-items"><thead><tr><th>Earnings</th><th class="num">Amount</th></tr></thead><tbody>${earnings}</tbody>
          <tfoot><tr><td>Gross pay</td><td class="num">${moneyText(s.gross)}</td></tr></tfoot></table>
        <table class="quote-items"><thead><tr><th>Deductions</th><th class="num">Amount</th></tr></thead><tbody>${deductions || '<tr><td>None</td><td></td></tr>'}</tbody>
          <tfoot><tr><td>Total deductions</td><td class="num">${moneyText(s.totalDeductions)}</td></tr></tfoot></table>
      </div>
      <p class="payslip-net">NET PAY: ${moneyText(s.net)}</p>
      <p>Taxable income ${moneyText(s.taxable)} · Employer's NSSA ${moneyText(s.employerNssa)} (paid by the employer, not taken from pay) · ${escapeHtml(paid)}</p>
      <p class="quote-foot">Received by: ______________________ &nbsp; Date: __________<br>Powered by Steady Core POS</p>
    </div>`;
}

function printPayslips(ids) {
  const slips = (ids || hrPayslips.map(s => s.id)).map(id => hrPayslips.find(s => s.id === id)).filter(Boolean);
  if (!slips.length) return alert("There are no payslips to print.");
  document.getElementById('print-payslip').innerHTML = slips.map(payslipHtml).join('');
  document.body.classList.add('printing-payslip');
  window.print();
  document.body.classList.remove('printing-payslip');
}

function payrollTableRows() {
  return hrPayslips.map(s => [s.employeeName, s.empNo || '', s.branch || '', s.gross, s.paye, s.aidsLevy, s.nssa, s.employerNssa, s.otherDeductions, s.net, s.status === 'Paid' ? 'Paid' : 'Not paid']
    .map(v => typeof v === 'number' ? roundMoney(v).toFixed(2) : v));
}

function printPayrollSummary() {
  if (!hrPayslips.length) return alert("There are no payslips for this month yet.");
  const period = document.getElementById('payrollMonth').value || periodNow();
  document.getElementById('payroll-print-meta').textContent =
    `${(currentTenant && currentTenant.businessName) || ''} · Payroll ${periodLabel(period)} · Branch: ${branchLabel(document.getElementById('activeBranch').value)} · Printed ${new Date().toLocaleString()} by ${loggedInUser}`;
  document.body.classList.add('printing-audit');
  window.print();
  document.body.classList.remove('printing-audit');
}

function downloadPayrollCSV() {
  if (!hrPayslips.length) return alert("There are no payslips for this month yet.");
  const period = document.getElementById('payrollMonth').value || periodNow();
  const cell = v => { const s = String(v === null || v === undefined ? '' : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const t = payrollTotals(hrPayslips);
  const lines = [cell(`Payroll ${periodLabel(period)}`),
    ['Employee', 'No.', 'Branch', 'Gross', 'PAYE', 'AIDS levy', 'NSSA (employee)', 'NSSA (employer)', 'Other deductions', 'Net pay', 'Status'].map(cell).join(',')]
    .concat(payrollTableRows().map(r => r.map(cell).join(',')))
    .concat([['TOTAL', '', '', t.gross, t.paye, t.aidsLevy, t.nssa, t.employerNssa, t.other, t.net, ''].map(v => typeof v === 'number' ? v.toFixed(2) : v).map(cell).join(',')]);
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `payroll-${period}.csv`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------- Pay rates (Admins change them; Managers can look) ----------
function showPayRates() {
  const r = hrRates();
  const admin = currentUserRole === 'Admin';
  document.getElementById('ratesStatus').textContent = payrollRates && payrollRates.checkedBy
    ? `Last checked and saved by ${payrollRates.checkedBy}${payrollRates.checkedAt && payrollRates.checkedAt.toDate ? ' on ' + payrollRates.checkedAt.toDate().toLocaleDateString() : ''}.`
    : 'Not checked yet: these are starting values.';
  renderPayeBands(r.payeBands);
  document.getElementById('rateAids').value = r.aidsLevy;
  document.getElementById('rateNssa').value = r.nssaRate;
  document.getElementById('rateNssaEmployer').value = r.employerNssaRate;
  document.getElementById('rateNssaCeiling').value = r.nssaCeiling;
  document.getElementById('rateLeaveDays').value = r.annualLeaveDays;
  document.getElementById('rateWorkDays').value = r.workingDaysPerMonth;
  document.getElementById('rateNssaBeforeTax').checked = !!r.nssaBeforeTax;
  document.querySelectorAll('#hr-rates input, #hr-rates button.rates-edit').forEach(el => { el.disabled = !admin; });
  document.getElementById('ratesAdminOnly').style.display = admin ? 'none' : '';
}

function renderPayeBands(bands) {
  let from = 0;
  document.getElementById('payeBands').innerHTML = (bands || []).map((b, i) => {
    const last = i === bands.length - 1;
    const html = `<tr data-i="${i}">
      <td>${moneyText(from)}</td>
      <td>${last ? '<span>and above</span><input type="hidden" class="band-to" value="">'
        : `<input type="number" class="band-to" min="0" step="0.01" value="${b.upTo === null ? '' : Number(b.upTo)}">`}</td>
      <td><input type="number" class="band-rate" min="0" max="100" step="0.01" value="${Number(b.rate) || 0}"> %</td>
      <td>${bands.length > 1 ? `<button type="button" class="pos-back-btn rates-edit" aria-label="Remove band" onclick="removePayeBand(${i})">✕</button>` : ''}</td>
    </tr>`;
    from = Number(b.upTo) || from;
    return html;
  }).join('');
}

function readPayeBands() {
  const rows = Array.from(document.querySelectorAll('#payeBands tr'));
  return rows.map((row, i) => ({
    upTo: i === rows.length - 1 ? null : roundMoney(Number(row.querySelector('.band-to').value)),
    rate: Number(row.querySelector('.band-rate').value) || 0
  }));
}

function addPayeBand() {
  const bands = readPayeBands();
  const lastTo = bands.length > 1 ? bands[bands.length - 2].upTo : 0;
  bands.splice(bands.length - 1, 0, { upTo: roundMoney((Number(lastTo) || 0) + 1000), rate: bands[bands.length - 1].rate });
  renderPayeBands(bands);
}

function removePayeBand(index) {
  const bands = readPayeBands();
  bands.splice(index, 1);
  if (bands.length) bands[bands.length - 1].upTo = null;
  renderPayeBands(bands);
}

function resetPayRates() {
  if (!confirm("Put back the starting values? Nothing is saved until you press Save.")) return;
  const keep = payrollRates;
  payrollRates = null;
  showPayRates();
  payrollRates = keep;
}

async function savePayRates() {
  if (currentUserRole !== 'Admin') return alert("Only an Admin can change the pay rates.");
  const bands = readPayeBands();
  for (let i = 0; i < bands.length - 1; i++) {
    const prev = i ? bands[i - 1].upTo : 0;
    if (!(bands[i].upTo > prev)) return alert("Each tax band must end above where it starts. Check the 'Up to' amounts.");
  }
  if (bands.some(b => b.rate < 0 || b.rate > 100)) return alert("Tax rates must be between 0 and 100%.");
  const num = id => Number(document.getElementById(id).value);
  const rates = {
    payeBands: bands, aidsLevy: num('rateAids'), nssaRate: num('rateNssa'), employerNssaRate: num('rateNssaEmployer'),
    nssaCeiling: roundMoney(num('rateNssaCeiling')), nssaBeforeTax: document.getElementById('rateNssaBeforeTax').checked
  };
  if ([rates.aidsLevy, rates.nssaRate, rates.employerNssaRate].some(v => !(v >= 0 && v <= 100))) return alert("Percentages must be between 0 and 100.");
  if (!(rates.nssaCeiling >= 0)) return alert("Enter the NSSA ceiling as 0 or more (0 = no limit).");
  rates.annualLeaveDays = num('rateLeaveDays');
  rates.workingDaysPerMonth = num('rateWorkDays');
  if (!(rates.annualLeaveDays >= 0 && rates.annualLeaveDays <= 365)) return alert("Enter the annual leave days as 0 or more.");
  if (!(rates.workingDaysPerMonth >= 1 && rates.workingDaysPerMonth <= 31)) return alert("Enter the working days in a month, between 1 and 31.");
  try {
    await db.collection('settings').doc('payroll_' + currentTenantId())
      .set(Object.assign(rates, { tenantId: currentTenantId(), checkedBy: loggedInUser, checkedAt: timeNow() }));
    await loadPayrollRates();
    showPayRates();
    alert("Pay rates saved. New payslips use them. Payslips already made keep their amounts until you edit them.");
  } catch (error) {
    alert("The pay rates were not saved: " + error.message);
  }
}

// ---------- Leave: annual (vacation), sick, maternity, compassionate and unpaid ----------
// leave: one record per stretch of leave. Only annual leave uses up the yearly entitlement;
// unpaid leave is taken off that month's pay when the payslips are made.
const LEAVE_TYPES = {
  annual: 'Annual leave', sick: 'Sick leave', maternity: 'Maternity leave',
  compassionate: 'Compassionate leave', unpaid: 'Unpaid leave', other: 'Other leave'
};
let hrLeave = [];   // this year's leave records (not cancelled ones)

function dateOnly(text) {
  const [y, m, d] = String(text).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

// Working days from one date to another, both included. Shops open on Saturdays, so only Sundays are left out.
function workingDaysBetween(from, to) {
  if (!from || !to || to < from) return 0;
  let n = 0;
  for (let d = dateOnly(from); d <= dateOnly(to); d.setDate(d.getDate() + 1)) if (d.getDay() !== 0) n++;
  return n;
}

// The year's annual leave for one employee: the full amount, or a share of it in the year they started
function leaveEntitlement(emp, year, rates) {
  const r = Object.assign({}, PAYROLL_DEFAULTS, rates || {});
  const full = emp.annualLeaveDays === null || emp.annualLeaveDays === undefined || emp.annualLeaveDays === ''
    ? Number(r.annualLeaveDays) || 0 : Number(emp.annualLeaveDays) || 0;
  const start = emp.startDate ? dateOnly(emp.startDate) : null;
  if (!start || start.getFullYear() < year) return full;
  if (start.getFullYear() > year) return 0;
  const monthsWorked = 12 - start.getMonth() - (start.getDate() > 15 ? 1 : 0);
  return Math.round(full * monthsWorked / 12 * 2) / 2; // to the nearest half day
}

function leaveTaken(records, empId, type, year) {
  return records.filter(l => l.employeeId === empId && l.status !== 'Cancelled' && l.type === type && String(l.startDate).startsWith(String(year)))
    .reduce((s, l) => s + (Number(l.days) || 0), 0);
}

function onLeaveOn(records, empId, day) {
  return records.find(l => l.employeeId === empId && l.status !== 'Cancelled' && l.startDate <= day && l.endDate >= day) || null;
}

// Unpaid leave days that fall in a pay month. A stretch that runs into the next month is split by working days.
function unpaidDaysIn(records, empId, period) {
  const [y, m] = period.split('-').map(Number);
  const first = `${period}-01`;
  const last = `${period}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  return records.filter(l => l.employeeId === empId && l.status !== 'Cancelled' && l.type === 'unpaid' && l.startDate <= last && l.endDate >= first)
    .reduce((s, l) => {
      if (l.startDate >= first && l.endDate <= last) return s + (Number(l.days) || 0);
      const all = workingDaysBetween(l.startDate, l.endDate) || 1;
      const inMonth = workingDaysBetween(l.startDate > first ? l.startDate : first, l.endDate < last ? l.endDate : last);
      return s + Math.round((Number(l.days) || 0) * inMonth / all * 2) / 2;
    }, 0);
}

function unpaidLeaveDeduction(emp, days, rates) {
  const r = Object.assign({}, PAYROLL_DEFAULTS, rates || {});
  const perDay = (Number(emp.basicSalary) || 0) / (Number(r.workingDaysPerMonth) || 26);
  return roundMoney(Math.min(Number(emp.basicSalary) || 0, perDay * days));
}

async function fetchLeave(filter) {
  let q = db.collection('leave').where('tenantId', '==', currentTenantId());
  if (filter && filter.year) q = q.where('year', '==', filter.year);
  const snap = await q.get();
  return snap.docs.map(doc => Object.assign({ id: doc.id }, doc.data())).filter(l => l.status !== 'Cancelled');
}

async function loadLeave() {
  const loadId = ++hrLoadId;
  showLoadError('hrError', null);
  const yearBox = document.getElementById('leaveYear');
  if (!yearBox.value) yearBox.value = String(new Date().getFullYear());
  const year = Number(yearBox.value) || new Date().getFullYear();
  document.getElementById('leaveBalanceBody').innerHTML = '<tr><td class="inv-empty" colspan="8">Loading leave...</td></tr>';
  try {
    const [emps, leave] = await Promise.all([
      db.collection('employees').where('tenantId', '==', currentTenantId()).get(),
      fetchLeave({ year })
    ]);
    if (loadId !== hrLoadId) return;
    hrEmployees = emps.docs.map(doc => Object.assign({ id: doc.id }, doc.data())).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    hrLeave = leave;
    renderLeave();
  } catch (error) {
    if (loadId !== hrLoadId) return;
    document.getElementById('leaveBalanceBody').innerHTML = '<tr><td class="inv-empty" colspan="8">Nothing to show.</td></tr>';
    showLoadError('hrError', error);
  }
}

function renderLeave() {
  const year = Number(document.getElementById('leaveYear').value) || new Date().getFullYear();
  const today = toDateInput(new Date());
  const rates = hrRates();
  const staff = branchEmployees().filter(e => e.status !== 'Left' || String(e.leftDate || '') >= `${year}-01-01`);
  const ids = new Set(staff.map(e => e.id));
  const awayNow = staff.filter(e => onLeaveOn(hrLeave, e.id, today));
  document.getElementById('leave-away-now').textContent = awayNow.length ? awayNow.map(e => e.name).join(', ') : 'Nobody';
  document.getElementById('leaveBalanceBody').innerHTML = staff.length ? staff.map(e => {
    const entitled = leaveEntitlement(e, year, rates);
    const annual = leaveTaken(hrLeave, e.id, 'annual', year);
    const left = entitled - annual;
    const now = onLeaveOn(hrLeave, e.id, today);
    return `<tr>
      <td class="inv-item"><b>${escapeHtml(e.name)}</b>${now ? `<br><span class="q-badge q-expired">On ${escapeHtml(LEAVE_TYPES[now.type] || 'leave').toLowerCase()} until ${escapeHtml(now.endDate)}</span>` : ''}</td>
      <td class="inv-num" data-label="Annual leave">${entitled}</td>
      <td class="inv-num" data-label="Annual taken">${annual}</td>
      <td class="inv-num" data-label="Days left"><b class="${left < 0 ? 'money-out' : ''}">${left}</b></td>
      <td class="inv-num" data-label="Sick">${leaveTaken(hrLeave, e.id, 'sick', year)}</td>
      <td class="inv-num" data-label="Unpaid">${leaveTaken(hrLeave, e.id, 'unpaid', year)}</td>
      <td class="inv-num" data-label="Other">${['maternity', 'compassionate', 'other'].reduce((s, t) => s + leaveTaken(hrLeave, e.id, t, year), 0)}</td>
      <td class="inv-actions no-print" data-label="Actions"><button type="button" onclick="openLeaveModal('${e.id}')">+ Leave</button></td>
    </tr>`;
  }).join('') : '<tr><td class="inv-empty" colspan="8">No employees yet. Add them on the Employees tab.</td></tr>';

  const records = hrLeave.filter(l => ids.has(l.employeeId)).sort((a, b) => String(b.startDate).localeCompare(String(a.startDate)));
  document.getElementById('leaveRecordsBody').innerHTML = records.length ? records.map(l => `
    <tr>
      <td class="inv-item"><b>${escapeHtml(l.employeeName)}</b></td>
      <td data-label="Type">${escapeHtml(LEAVE_TYPES[l.type] || l.type)}</td>
      <td data-label="Dates">${escapeHtml(l.startDate)}${l.endDate !== l.startDate ? ' to ' + escapeHtml(l.endDate) : ''}</td>
      <td class="inv-num" data-label="Days">${Number(l.days) || 0}</td>
      <td data-label="Note">${escapeHtml(l.note || '')}<small>${escapeHtml(l.recordedBy || '')}</small></td>
      <td class="inv-actions no-print" data-label="Actions"><button type="button" class="inv-delete" onclick="cancelLeave('${l.id}')">Cancel</button></td>
    </tr>`).join('') : `<tr><td class="inv-empty" colspan="6">No leave recorded in ${year}.</td></tr>`;
}

function openLeaveModal(empId) {
  if (!canManageStock()) return;
  const staff = branchEmployees().filter(e => e.status !== 'Left');
  if (!staff.length) return alert("Add the employee on the Employees tab first.");
  const select = document.getElementById('leaveEmployee');
  select.innerHTML = staff.map(e => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)}</option>`).join('');
  select.value = empId && staff.some(e => e.id === empId) ? empId : staff[0].id;
  const today = toDateInput(new Date());
  document.getElementById('leaveType').value = 'annual';
  document.getElementById('leaveStart').value = today;
  document.getElementById('leaveEnd').value = today;
  document.getElementById('leaveNote').value = '';
  leaveDatesChanged();
  document.getElementById('leaveModal').style.display = 'flex';
}

function closeLeaveModal() {
  document.getElementById('leaveModal').style.display = 'none';
}

function leaveDatesChanged() {
  const from = document.getElementById('leaveStart').value;
  const to = document.getElementById('leaveEnd').value;
  document.getElementById('leaveDays').value = workingDaysBetween(from, to);
  leaveTypeChanged();
}

function leaveTypeChanged() {
  const emp = hrEmployees.find(e => e.id === document.getElementById('leaveEmployee').value);
  const type = document.getElementById('leaveType').value;
  const days = Number(document.getElementById('leaveDays').value) || 0;
  const start = document.getElementById('leaveStart').value;
  const year = Number(String(start).slice(0, 4)) || new Date().getFullYear();
  let note = '';
  if (emp && type === 'annual') {
    const left = leaveEntitlement(emp, year, hrRates()) - leaveTaken(hrLeave, emp.id, 'annual', year);
    note = `${emp.name} has ${left} day${left === 1 ? '' : 's'} of annual leave left in ${year}` + (days > left ? '. This is more than that.' : '.');
  } else if (emp && type === 'unpaid') {
    note = `About ${moneyText(unpaidLeaveDeduction(emp, days, hrRates()))} will come off the basic salary on that month's payslip, if the payslip hasn't been made yet.`;
  }
  document.getElementById('leaveHint').textContent = note;
}

async function saveLeave() {
  if (!canManageStock()) return;
  const emp = hrEmployees.find(e => e.id === document.getElementById('leaveEmployee').value);
  const type = document.getElementById('leaveType').value;
  const from = document.getElementById('leaveStart').value;
  const to = document.getElementById('leaveEnd').value;
  const days = Math.round((Number(document.getElementById('leaveDays').value) || 0) * 2) / 2;
  if (!emp) return alert("Choose the employee.");
  if (!from || !to) return alert("Enter the first and last day of the leave.");
  if (to < from) return alert("The last day can't be before the first day.");
  if (!(days > 0)) return alert("Enter how many working days the leave takes (half days are fine, e.g. 0.5).");
  if (days > workingDaysBetween(from, to) + 0.001 && !confirm(`${days} days is more than the ${workingDaysBetween(from, to)} working days (Monday to Saturday) between those dates. Save anyway?`)) return;
  const year = Number(from.slice(0, 4));
  const list = year === Number(document.getElementById('leaveYear').value) ? hrLeave : await fetchLeave({ year });
  const clash = list.find(l => l.employeeId === emp.id && l.startDate <= to && l.endDate >= from);
  if (clash && !confirm(`${emp.name} already has ${LEAVE_TYPES[clash.type] || 'leave'} from ${clash.startDate} to ${clash.endDate}, which overlaps. Save this as well?`)) return;
  if (type === 'annual') {
    const left = leaveEntitlement(emp, year, hrRates()) - leaveTaken(list, emp.id, 'annual', year);
    if (days > left && !confirm(`${emp.name} only has ${left} day${left === 1 ? '' : 's'} of annual leave left in ${year}. Save ${days} days anyway?`)) return;
  }
  const btn = document.getElementById('saveLeaveBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    batch.set(db.collection('leave').doc(), {
      employeeId: emp.id, employeeName: emp.name, branch: emp.branch || 'HQ', type, startDate: from, endDate: to, days,
      year, note: document.getElementById('leaveNote').value.trim(), status: 'Approved',
      recordedBy: loggedInUser, recordedAt: timeNow(), tenantId: currentTenantId()
    });
    await commitOrQueue(batch, `${LEAVE_TYPES[type]} for ${emp.name}`);
    closeLeaveModal();
    if (type === 'unpaid') {
      const months = [from.slice(0, 7), to.slice(0, 7)];
      const made = await db.collection('payslips').where('tenantId', '==', currentTenantId()).where('employeeId', '==', emp.id).get();
      const already = made.docs.map(d => d.data()).filter(s => months.includes(s.period));
      if (already.length) alert(`${emp.name}'s payslip for ${already.map(s => periodLabel(s.period)).join(' and ')} was already made, so the unpaid days were not taken off it.\n\nOpen Payroll & payslips and edit it${already.some(s => s.status === 'Paid') ? ' (a paid payslip can no longer be changed)' : ''}.`);
    }
    loadLeave();
  } catch (error) {
    alert("The leave was not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

async function cancelLeave(id) {
  const rec = hrLeave.find(l => l.id === id);
  if (!rec || !canManageStock()) return;
  if (!confirm(`Cancel ${rec.employeeName}'s ${(LEAVE_TYPES[rec.type] || 'leave').toLowerCase()} from ${rec.startDate}? The days go back to their balance.`)) return;
  try {
    const batch = db.batch();
    batch.update(db.collection('leave').doc(id), { status: 'Cancelled', cancelledBy: loggedInUser, cancelledAt: timeNow() });
    await commitOrQueue(batch, `Cancel leave for ${rec.employeeName}`);
    loadLeave();
  } catch (error) {
    alert("Not cancelled: " + error.message);
  }
}

function printLeave() {
  const year = document.getElementById('leaveYear').value;
  document.getElementById('leave-print-meta').textContent =
    `${(currentTenant && currentTenant.businessName) || ''} · Leave ${year} · Branch: ${branchLabel(document.getElementById('activeBranch').value)} · Printed ${new Date().toLocaleString()} by ${loggedInUser}`;
  document.body.classList.add('printing-audit');
  window.print();
  document.body.classList.remove('printing-audit');
}

// ==========================================
// SUPER ADMIN → PAYMENTS RECEIVED: every plan payment, who paid, how much and the period it covers
// ==========================================
// Paynow payments (payments, status 'paid'), EcoCash payments confirmed here and payments recorded
// by hand (paymentClaims, status 'confirmed'). A payment covers its shop from the day it was paid
// (paidFrom; older records use the day it was paid or confirmed) until the paidUntil it set.
let saPaid = [];          // Paynow, paid
let saConfirmed = [];     // EcoCash and by hand, confirmed
let saStopPaid = null;
let saStopConfirmed = null;
let saPayRange = 'month';
let saRecordingId = null;

const SA_METHODS = { paynow: 'Paynow', ecocash: 'EcoCash', cash: 'Cash', bank: 'Bank transfer', other: 'Other' };

function saWatchPayments() {
  if (!saStopPaid) {
    saStopPaid = db.collection('payments').where('status', '==', 'paid').onSnapshot(snap => {
      saPaid = snap.docs.map(d => Object.assign({ id: d.id }, d.data({ serverTimestamps: 'estimate' })));
      saRenderPayments();
    }, err => { saStopPaid = null; saPaymentsError(err); });
  }
  if (!saStopConfirmed) {
    saStopConfirmed = db.collection('paymentClaims').where('status', '==', 'confirmed').onSnapshot(snap => {
      saConfirmed = snap.docs.map(d => Object.assign({ id: d.id }, d.data({ serverTimestamps: 'estimate' })));
      saRenderPayments();
    }, err => { saStopConfirmed = null; saPaymentsError(err); });
  }
}

function saStopPayments() {
  if (saStopPaid) { saStopPaid(); saStopPaid = null; }
  if (saStopConfirmed) { saStopConfirmed(); saStopConfirmed = null; }
}

function saPaymentsError(err) {
  document.getElementById('saPayRows').innerHTML = `<tr><td colspan="7" class="sa-empty">Could not load the payments: ${escapeHtml(err.message)}</td></tr>`;
}

// One list, whatever the payment came through
function saAllPayments() {
  const paynow = saPaid.map(p => ({
    id: 'paynow:' + p.id, tenantId: p.tenantId, businessName: p.businessName, plan: p.plan, branches: p.branches,
    amount: Number(p.amount) || 0, method: 'paynow', reference: p.paynowReference || p.reference || '',
    paidOn: saDate(p.paidAt) || saDate(p.createdAt), from: saDate(p.paidFrom) || saDate(p.paidAt) || saDate(p.createdAt),
    until: saDate(p.paidUntil), by: 'Paynow (automatic)'
  }));
  const claims = saConfirmed.map(c => ({
    id: 'claim:' + c.id, tenantId: c.tenantId, businessName: c.businessName || c.email, plan: c.plan, branches: c.branches,
    amount: Number(c.amount) || 0, method: c.method || 'ecocash', reference: c.ecocashReference || c.reference || '',
    paidOn: saDate(c.paidOn) || saDate(c.confirmedAt) || saDate(c.createdAt),
    from: saDate(c.paidFrom) || saDate(c.confirmedAt) || saDate(c.createdAt),
    until: saDate(c.paidUntil), by: c.confirmedBy || '', note: c.note || ''
  }));
  return paynow.concat(claims).sort((a, b) => (b.paidOn || 0) - (a.paidOn || 0));
}

function saPayRangeStart() {
  const now = new Date();
  if (saPayRange === 'month') return new Date(now.getFullYear(), now.getMonth(), 1);
  if (saPayRange === 'lastmonth') return new Date(now.getFullYear(), now.getMonth() - 1, 1);
  if (saPayRange === '30') return new Date(now.getTime() - 30 * DAY_MS);
  if (saPayRange === 'year') return new Date(now.getFullYear(), 0, 1);
  return null;
}

function saPayRangeEnd() {
  const now = new Date();
  return saPayRange === 'lastmonth' ? new Date(now.getFullYear(), now.getMonth(), 1) : null;
}

function saSetPayRange(range) {
  saPayRange = range;
  document.querySelectorAll('#saPayChips .sa-chip').forEach(c => c.setAttribute('aria-pressed', String(c.dataset.range === range)));
  saRenderPayments();
}

function saShownPayments() {
  const start = saPayRangeStart();
  const end = saPayRangeEnd();
  const search = document.getElementById('saPaySearch').value.trim().toLowerCase();
  return saAllPayments().filter(p => (!start || (p.paidOn && p.paidOn >= start)) && (!end || (p.paidOn && p.paidOn < end))
    && (!search || [p.businessName, p.reference, SA_METHODS[p.method], p.by, p.tenantId].some(v => String(v || '').toLowerCase().includes(search))));
}

function saLastPayment(tenantId) {
  return saAllPayments().find(p => p.tenantId === tenantId) || null;
}

function saRenderPayments() {
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const stat = document.getElementById('saStatReceived');
  if (stat) stat.textContent = money(saAllPayments().filter(p => p.paidOn && p.paidOn >= monthStart).reduce((s, p) => s + p.amount, 0));
  const rows = saShownPayments();
  const total = rows.reduce((s, p) => s + p.amount, 0);
  document.getElementById('saPayCount').textContent = rows.length;
  document.getElementById('saPayTotal').textContent = money(total);
  document.getElementById('saPayRows').innerHTML = rows.length ? rows.map(p => {
    const plan = STEADY_PLANS[p.plan];
    return `<tr>
      <td data-label="Paid on">${p.paidOn ? saFmtDate(p.paidOn) : '—'}</td>
      <td><div class="sa-name">${escapeHtml(p.businessName || p.tenantId)}</div></td>
      <td data-label="Plan">${escapeHtml(plan ? plan.name : p.plan || '')} × ${Number(p.branches) || 1}</td>
      <td data-label="Amount"><b>${money(p.amount)}</b></td>
      <td data-label="How">${escapeHtml(SA_METHODS[p.method] || p.method)}${p.reference ? `<div class="sa-meta">${escapeHtml(p.reference)}</div>` : ''}</td>
      <td data-label="Period paid for"><b>${p.from ? saFmtDate(p.from) : '—'}</b> to <b>${p.until ? saFmtDate(p.until) : '—'}</b></td>
      <td data-label="Confirmed by"><div class="sa-meta">${escapeHtml(p.by)}</div>${p.note ? `<div class="sa-meta">📝 ${escapeHtml(p.note)}</div>` : ''}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="7" class="sa-empty">No payments in this period.</td></tr>';
  if (document.getElementById('saRows') && saTenants.length) saRenderLastPaid();
}

// The shop list shows each shop's latest payment under "Paid until"
function saRenderLastPaid() {
  document.querySelectorAll('#saRows [data-last-paid]').forEach(el => {
    const p = saLastPayment(el.getAttribute('data-last-paid'));
    el.textContent = p ? `Last paid ${money(p.amount)} on ${saFmtDate(p.paidOn)}` : '';
  });
}

function saShowTab(tab) {
  document.getElementById('saClientsTab').style.display = tab === 'clients' ? '' : 'none';
  document.getElementById('saPaymentsWrap').style.display = tab === 'payments' ? '' : 'none';
  document.querySelectorAll('#view-superadmin .sa-tab').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tab === tab)));
}

function saShowShopPayments(id) {
  const t = saTenants.find(x => x.id === id);
  if (!t) return;
  saShowTab('payments');
  document.getElementById('saPaySearch').value = t.businessName || t.email || id;
  saSetPayRange('all');
  document.getElementById('saPaymentsWrap').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function saDownloadPayments() {
  const rows = saShownPayments();
  if (!rows.length) return alert("No payments to download in this period.");
  const cell = v => { const s = String(v === null || v === undefined ? '' : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const day = d => (d ? saDateInput(d) : '');
  const lines = [['Paid on', 'Shop', 'Plan', 'Branches', 'Amount (USD)', 'Method', 'Reference', 'Covers from', 'Covers until', 'Confirmed by', 'Note'].join(',')]
    .concat(rows.map(p => [day(p.paidOn), p.businessName, (STEADY_PLANS[p.plan] || {}).name || p.plan, p.branches, p.amount.toFixed(2),
      SA_METHODS[p.method] || p.method, p.reference, day(p.from), day(p.until), p.by, p.note || ''].map(cell).join(',')));
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `steady-core-payments-${saDateInput(new Date())}.csv`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------- Recording a payment received outside the app (cash, bank, EcoCash seen directly) ----------
function saOpenRecord(id) {
  const t = saTenants.find(x => x.id === id);
  if (!t) return;
  saRecordingId = id;
  document.getElementById('saRecTitle').textContent = `Record a payment: ${t.businessName || t.email}`;
  document.getElementById('saRecSub').textContent = `Now: ${planLabel(t)}, paid until ${saFmtDate(t.paidUntil)}. The shop is switched onto the plan as soon as you save.`;
  document.getElementById('saRecPlan').value = STEADY_PLANS[t.plan] ? t.plan : 'business';
  document.getElementById('saRecBranches').value = Math.max(1, Number(t.branchesPaid) || 1);
  document.getElementById('saRecMethod').value = 'cash';
  document.getElementById('saRecReference').value = '';
  document.getElementById('saRecNote').value = '';
  document.getElementById('saRecPaidOn').value = saDateInput(new Date());
  document.getElementById('saRecMsg').textContent = '';
  saRecordPlanChanged();
  document.getElementById('saRecordDialog').showModal();
}

// Price and paid-until follow the plan and branches, the same way the app's own payments work them out
function saRecordPlanChanged() {
  const t = saTenants.find(x => x.id === saRecordingId);
  const plan = document.getElementById('saRecPlan').value;
  const branches = Math.min(50, Math.max(1, Math.round(Number(document.getElementById('saRecBranches').value) || 1)));
  if (!STEADY_PLANS[plan]) return;
  document.getElementById('saRecAmount').value = (STEADY_PLANS[plan].price * branches).toFixed(2);
  document.getElementById('saRecUntil').value = saDateInput(previewPaidUntil(t, plan, branches));
}

async function saSaveRecord(event) {
  event.preventDefault();
  const t = saTenants.find(x => x.id === saRecordingId);
  const msg = document.getElementById('saRecMsg');
  if (!t) return;
  const plan = document.getElementById('saRecPlan').value;
  const branches = Math.round(Number(document.getElementById('saRecBranches').value));
  const amount = Math.round(Number(document.getElementById('saRecAmount').value) * 100) / 100;
  const method = document.getElementById('saRecMethod').value;
  const paidOnText = document.getElementById('saRecPaidOn').value;
  const untilText = document.getElementById('saRecUntil').value;
  if (!STEADY_PLANS[plan]) { msg.textContent = 'Choose the plan.'; return; }
  if (!(branches >= 1 && branches <= 50)) { msg.textContent = 'Branches must be between 1 and 50.'; return; }
  if (!(amount > 0)) { msg.textContent = 'Enter the amount received.'; return; }
  if (!paidOnText || !untilText) { msg.textContent = 'Enter the day it was paid and the day the plan runs until.'; return; }
  if (untilText <= paidOnText) { msg.textContent = 'The plan must run until a day after it was paid.'; return; }
  const [y, m, d] = paidOnText.split('-').map(Number);
  const paidOn = firebase.firestore.Timestamp.fromDate(new Date(y, m - 1, d, 12, 0, 0));
  const paidUntil = saTimestamp(untilText);
  const btn = document.getElementById('saRecSave');
  btn.disabled = true;
  try {
    const ref = db.collection('paymentClaims').doc();
    const batch = db.batch();
    batch.set(ref, {
      tenantId: t.id, businessName: t.businessName || '', email: t.email || '', plan, branches, amount, method,
      reference: document.getElementById('saRecReference').value.trim().slice(0, 60),
      note: document.getElementById('saRecNote').value.trim().slice(0, 200),
      status: 'confirmed', manual: true, paidOn, paidFrom: paidOn, paidUntil,
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      confirmedAt: firebase.firestore.FieldValue.serverTimestamp(), confirmedBy: saMe()
    });
    const update = Object.assign({ plan, branchesPaid: branches, paidUntil, lastPaymentAt: firebase.firestore.FieldValue.serverTimestamp(), lastPaymentId: 'manual:' + ref.id }, saStamp());
    if (t.status === 'pending') update.status = 'active';
    batch.update(db.collection('tenants').doc(t.id), update);
    await batch.commit();
    document.getElementById('saRecordDialog').close();
  } catch (e) {
    msg.textContent = 'Could not save: ' + e.message;
  } finally {
    btn.disabled = false;
  }
}

// ==========================================
// PRODUCTION (manufacturing, e.g. detergents): raw materials, recipes and production batches
// ==========================================
// Switched on per shop by Steady Core in Super Admin (tenants.production = 'manufacturing').
// Admins and Managers only. Everything belongs to a branch: the place where it is made.
//   materials       raw materials and packaging, with stock and average cost per unit
//   materialLog     every change to a material's stock (received, used, corrected)
//   recipes         what one batch uses and how many finished items it makes
//   productionRuns  each batch made: materials out, finished products into stock at their real cost
// Finished products are ordinary products, sold at the till as usual.

const MATERIAL_UNITS = ['kg', 'g', 'L', 'ml', 'Pcs'];
let prodTab = 'runs';
let prodMaterials = [];
let prodRecipes = [];
let prodRuns = [];
let prodProducts = [];   // the branch's products (finished goods come out as these)
let prodLoadId = 0;
let editingMaterial = null;
let receivingMaterial = null;
let editingRecipe = null;
let viewingRun = null;

function productionMode() {
  return (currentTenant && currentTenant.production) || '';
}

function canOpenProduction() {
  return ['manufacturing', 'poultry'].includes(productionMode()) && planAllows('production') && canManageStock();
}

function prodBranch() {
  return document.getElementById('activeBranch').value;
}

const prodQty = n => cleanQty(n).toLocaleString(undefined, { maximumFractionDigits: 3 });

// ---------- The sums (no screen code, so they can be checked on their own) ----------
// What a recipe needs for a number of batches, what that costs, and what each finished item costs
function recipeNeeds(recipe, batches, materials) {
  return (recipe.ingredients || []).map(ing => {
    const m = materials.find(x => x.id === ing.materialId);
    const qty = cleanQty((Number(ing.qty) || 0) * batches);
    const unitCost = m ? Number(m.cost) || 0 : 0;
    return { materialId: ing.materialId, name: m ? m.name : (ing.name || 'Missing material'), unit: m ? m.unit : (ing.unit || ''),
      qty, unitCost, cost: roundMoney(qty * unitCost), inStock: m ? cleanQty(m.stock) : 0, missing: !m };
  });
}

function batchCost(lines) {
  return roundMoney(lines.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.unitCost) || 0), 0));
}

// New average cost when stock arrives at a different price
function averageCost(oldStock, oldCost, addQty, addUnitCost) {
  const have = Math.max(0, Number(oldStock) || 0);
  const total = have + addQty;
  if (total <= 0) return roundTo4(addUnitCost);
  return roundTo4((have * (Number(oldCost) || 0) + addQty * addUnitCost) / total);
}

function roundTo4(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

function prodDate(v) {
  return v && v.toDate ? v.toDate() : (v ? new Date(v) : null);
}

// ---------- Opening the screen ----------
// Which tabs each kind of production has
const PROD_TABS = { manufacturing: ['runs', 'recipes', 'materials'], poultry: ['flocks', 'materials'] };

function openProduction() {
  if (!document.getElementById('prodStartDate').value) setDateRange('prod', 29, 0);
  const poultry = isPoultry();
  document.getElementById('prodTitle').textContent = poultry ? '🐔 Poultry farm' : '🏭 Production';
  document.getElementById('prodMatTabBtn').textContent = poultry ? 'Feed & medicine' : 'Raw materials';
  const tabs = PROD_TABS[productionMode()] || PROD_TABS.manufacturing;
  showProdTab(tabs.includes(prodTab) ? prodTab : tabs[0]);
}

function showProdTab(tab) {
  prodTab = tab;
  const tabs = PROD_TABS[productionMode()] || PROD_TABS.manufacturing;
  ['runs', 'recipes', 'flocks', 'materials'].forEach(t => {
    document.getElementById('prod-' + t).style.display = t === tab ? 'block' : 'none';
    const b = document.querySelector(`#prodTabs [data-tab="${t}"]`);
    if (b) { b.setAttribute('aria-pressed', String(t === tab)); b.style.display = tabs.includes(t) ? '' : 'none'; }
  });
  loadProduction();
}

async function loadProduction() {
  const loadId = ++prodLoadId;
  showLoadError('prodError', null);
  const branch = prodBranch();
  document.getElementById('prodHQNote').style.display = branch === 'HQ' ? '' : 'none';
  try {
    const tid = currentTenantId();
    const mine = d => branch === 'HQ' || d.branch === branch;
    const start = document.getElementById('prodStartDate').value;
    const end = document.getElementById('prodEndDate').value;
    let runsQ = db.collection('productionRuns').where('tenantId', '==', tid);
    const poultry = isPoultry();
    const none = Promise.resolve({ docs: [] });
    const [mats, recs, runs, prods, flocks] = await Promise.all([
      db.collection('materials').where('tenantId', '==', tid).get(),
      poultry ? none : db.collection('recipes').where('tenantId', '==', tid).get(),
      poultry ? none : runsQ.get(),
      branch === 'HQ' ? Promise.resolve({ docs: [] }) : db.collection('products').where('tenantId', '==', tid).where('branch', '==', branch).get(),
      poultry ? db.collection('flocks').where('tenantId', '==', tid).get() : none
    ]);
    if (loadId !== prodLoadId) return;
    const list = snap => snap.docs.map(d => Object.assign({ id: d.id }, d.data({ serverTimestamps: 'estimate' })));
    prodMaterials = list(mats).filter(mine).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    prodRecipes = list(recs).filter(r => mine(r) && !r.archived).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const from = start ? new Date(start + 'T00:00:00') : null;
    const to = end ? new Date(end + 'T23:59:59.999') : null;
    prodRuns = list(runs).filter(r => mine(r) && (!from || prodDate(r.date) >= from) && (!to || prodDate(r.date) <= to))
      .sort((a, b) => (prodDate(b.date) || 0) - (prodDate(a.date) || 0));
    prodProducts = prods.docs.map(d => Object.assign({ sku: d.id }, d.data())).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    prodFlocks = list(flocks).filter(mine).sort((a, b) => String(b.placedDate).localeCompare(String(a.placedDate)));
    markDateRange('prod', 'prodRanges');
    renderMaterials();
    renderRecipes();
    renderRuns();
    renderFlocks();
  } catch (error) {
    if (loadId !== prodLoadId) return;
    showLoadError('prodError', error);
  }
}

function needBranch(what) {
  if (prodBranch() !== 'HQ') return false;
  alert(`Choose the branch where the ${what} happens first (top of the menu). Main only shows everything together.`);
  return true;
}

// ---------- Raw materials ----------
function renderMaterials() {
  const term = document.getElementById('matSearch').value.trim().toLowerCase();
  const rows = prodMaterials.filter(m => !term || String(m.name).toLowerCase().includes(term));
  const value = prodMaterials.reduce((s, m) => s + Math.max(0, Number(m.stock) || 0) * (Number(m.cost) || 0), 0);
  const low = prodMaterials.filter(m => Number(m.stock) <= (Number(m.lowLevel) || 0));
  document.getElementById('mat-count').textContent = prodMaterials.length;
  document.getElementById('mat-value').textContent = moneyText(value);
  document.getElementById('mat-low').textContent = low.length;
  const isHQ = prodBranch() === 'HQ';
  document.getElementById('materialsBody').innerHTML = rows.length ? rows.map(m => {
    const lowNow = Number(m.stock) <= (Number(m.lowLevel) || 0);
    return `<tr>
      <td class="inv-item" data-label="Material"><strong>${escapeHtml(m.name)}</strong>${isPoultry() || isHQ ? `<small>${[isPoultry() ? MATERIAL_KINDS[m.kind] || 'Other' : '', isHQ ? m.branch : ''].filter(Boolean).map(escapeHtml).join(' · ')}</small>` : ''}</td>
      <td class="inv-num" data-label="In stock"><span class="${Number(m.stock) < 0 ? 'money-out' : ''}">${prodQty(m.stock)} ${escapeHtml(m.unit)}</span>${lowNow ? ' <span class="q-badge q-expired">Low</span>' : ''}</td>
      <td class="inv-num" data-label="Cost per unit">${moneyText(Number(m.cost) || 0)} / ${escapeHtml(m.unit)}</td>
      <td class="inv-num" data-label="Value">${moneyText(Math.max(0, Number(m.stock) || 0) * (Number(m.cost) || 0))}</td>
      <td class="inv-actions no-print" data-label="Actions">
        <button type="button" class="inv-restock" onclick="openReceiveMaterial('${escapeHtml(m.id)}')">+ Received</button>
        <button type="button" onclick="correctMaterial('${escapeHtml(m.id)}')">Count</button>
        <button type="button" onclick="openMaterialModal('${escapeHtml(m.id)}')">Edit</button>
        <button type="button" onclick="openMaterialHistory('${escapeHtml(m.id)}')">History</button>
      </td>
    </tr>`;
  }).join('') : `<tr><td class="inv-empty" colspan="5">${prodMaterials.length ? 'No materials match.' : 'No raw materials yet. Press "+ Add material" (e.g. sulphonic acid, caustic soda, SLES, perfume, 750 ml bottles, labels).'}</td></tr>`;
}

function openMaterialModal(id) {
  if (!id && needBranch('material is kept')) return;
  editingMaterial = id ? prodMaterials.find(m => m.id === id) : null;
  const m = editingMaterial;
  document.getElementById('materialTitle').textContent = m ? `Edit: ${m.name}` : `Add raw material (${prodBranch()})`;
  document.getElementById('matName').value = m ? m.name : '';
  document.getElementById('matUnit').innerHTML = MATERIAL_UNITS.map(u => `<option value="${u}">${u}</option>`).join('');
  document.getElementById('matUnit').value = m ? m.unit : 'kg';
  document.getElementById('matUnit').disabled = !!m && Number(m.stock) !== 0; // changing the unit of stock already counted would make it wrong
  document.getElementById('matLow').value = m ? (Number(m.lowLevel) || 0) : '';
  document.getElementById('matOpeningRow').style.display = m ? 'none' : '';
  document.getElementById('matKindRow').style.display = isPoultry() ? '' : 'none';
  document.getElementById('matKind').value = m ? (m.kind || 'other') : 'feed';
  document.getElementById('matOpening').value = '';
  document.getElementById('matOpeningCost').value = '';
  document.getElementById('materialModal').style.display = 'flex';
  document.getElementById('matName').focus();
}

function closeMaterialModal() {
  document.getElementById('materialModal').style.display = 'none';
}

async function saveMaterial() {
  const name = document.getElementById('matName').value.trim();
  const unit = document.getElementById('matUnit').value;
  const low = Number(document.getElementById('matLow').value) || 0;
  const kind = isPoultry() ? document.getElementById('matKind').value : (editingMaterial && editingMaterial.kind) || '';
  if (!name) return alert("Enter the material's name.");
  if (!MATERIAL_UNITS.includes(unit)) return alert("Choose the unit.");
  if (low < 0) return alert("The low-stock level can't be below 0.");
  const branch = editingMaterial ? editingMaterial.branch : prodBranch();
  if (prodMaterials.some(m => m.id !== (editingMaterial && editingMaterial.id) && m.branch === branch && m.name.toLowerCase() === name.toLowerCase())) {
    return alert(`There is already a material called "${name}" here.`);
  }
  const btn = document.getElementById('saveMaterialBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    if (editingMaterial) {
      batch.update(db.collection('materials').doc(editingMaterial.id), { name, unit, kind, lowLevel: low, updatedBy: loggedInUser, updatedAt: timeNow() });
    } else {
      const opening = cleanQty(Number(document.getElementById('matOpening').value) || 0);
      const openingCost = Number(document.getElementById('matOpeningCost').value) || 0;
      if (opening < 0 || openingCost < 0) { btn.disabled = false; return alert("Opening stock and cost can't be below 0."); }
      if (opening > 0 && !(openingCost > 0) && !confirm("No cost per unit was entered, so this stock will count as free in the batch costs. Save anyway?")) { btn.disabled = false; return; }
      const ref = db.collection('materials').doc();
      batch.set(ref, { name, unit, kind, lowLevel: low, stock: opening, cost: roundTo4(openingCost), branch, tenantId: currentTenantId(), createdBy: loggedInUser, createdAt: timeNow() });
      if (opening > 0) logMaterial(batch, { id: ref.id, name, unit, branch }, 'Opening stock', opening, openingCost, '');
    }
    await commitOrQueue(batch, `Material "${name}"`);
    closeMaterialModal();
    loadProduction();
  } catch (error) {
    alert("The material was not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

function logMaterial(batch, m, type, change, unitCost, ref) {
  batch.set(db.collection('materialLog').doc(), {
    materialId: m.id, name: m.name, unit: m.unit, branch: m.branch, type, change: cleanQty(change),
    unitCost: roundTo4(unitCost), ref: ref || '', date: firebase.firestore.Timestamp.now(),
    user: loggedInUser || 'Admin', tenantId: currentTenantId()
  });
}

function openReceiveMaterial(id) {
  receivingMaterial = prodMaterials.find(m => m.id === id);
  if (!receivingMaterial) return;
  const m = receivingMaterial;
  document.getElementById('recvTitle').textContent = `Received: ${m.name}`;
  document.getElementById('recvNow').textContent = `In stock now: ${prodQty(m.stock)} ${m.unit}, average cost ${moneyText(Number(m.cost) || 0)} per ${m.unit}.`;
  document.getElementById('recvUnit').textContent = m.unit;
  document.getElementById('recvQty').value = '';
  document.getElementById('recvTotal').value = '';
  document.getElementById('recvSupplier').value = '';
  document.getElementById('recvPaidFrom').value = 'Bank';
  receivePreview();
  document.getElementById('receiveMaterialModal').style.display = 'flex';
  document.getElementById('recvQty').focus();
}

function receivePreview() {
  const m = receivingMaterial;
  const qty = Number(document.getElementById('recvQty').value) || 0;
  const total = Number(document.getElementById('recvTotal').value) || 0;
  document.getElementById('recvSupplierRow').style.display = document.getElementById('recvPaidFrom').value === 'Creditors' ? '' : 'none';
  document.getElementById('recvPreview').textContent = qty > 0 && total > 0
    ? `${moneyText(total / qty)} per ${m.unit}. New average cost: ${moneyText(averageCost(m.stock, m.cost, qty, total / qty))} per ${m.unit}.` : '';
}

async function saveReceiveMaterial() {
  const m = receivingMaterial;
  const qty = cleanQty(Number(document.getElementById('recvQty').value) || 0);
  const total = roundMoney(Number(document.getElementById('recvTotal').value) || 0);
  const paidFrom = document.getElementById('recvPaidFrom').value;
  const supplier = document.getElementById('recvSupplier').value.trim();
  if (!(qty > 0)) return alert(`Enter how many ${m.unit} arrived.`);
  if (total < 0) return alert("The total cost can't be below 0.");
  if (paidFrom === 'Creditors' && !supplier) return alert("Enter the supplier's name, so the bill goes to Creditors.");
  if (paidFrom === 'Till' && m.branch === 'HQ') return alert("Cash comes out of a branch's till.");
  const unitCost = qty > 0 ? total / qty : 0;
  const btn = document.getElementById('saveReceiveBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    batch.update(db.collection('materials').doc(m.id), {
      stock: firebase.firestore.FieldValue.increment(qty),
      cost: averageCost(m.stock, m.cost, qty, unitCost),
      lastReceivedAt: timeNow()
    });
    logMaterial(batch, m, 'Received', qty, unitCost, supplier);
    const description = `Raw material: ${prodQty(qty)} ${m.unit} ${m.name}${supplier ? ' from ' + supplier : ''}`;
    recordInputPayment(batch, total, paidFrom, supplier, description, m.branch);
    await commitOrQueue(batch, `${m.name} received`);
    document.getElementById('receiveMaterialModal').style.display = 'none';
    loadProduction();
  } catch (error) {
    alert("Not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

async function correctMaterial(id) {
  const m = prodMaterials.find(x => x.id === id);
  if (!m) return;
  const text = prompt(`Count ${m.name} and enter how many ${m.unit} there really are.\n\nThe app thinks there are ${prodQty(m.stock)} ${m.unit}.`, '');
  if (text === null || text.trim() === '') return;
  const count = cleanQty(Number(text));
  if (!(count >= 0)) return alert("Enter 0 or more.");
  const change = cleanQty(count - (Number(m.stock) || 0));
  if (!change) return alert("That's what the app already has. Nothing changed.");
  try {
    const batch = db.batch();
    batch.update(db.collection('materials').doc(m.id), { stock: firebase.firestore.FieldValue.increment(change) });
    logMaterial(batch, m, 'Count correction', change, Number(m.cost) || 0, '');
    await commitOrQueue(batch, `${m.name} count`);
    loadProduction();
  } catch (error) {
    alert("Not saved: " + error.message);
  }
}

async function openMaterialHistory(id) {
  const m = prodMaterials.find(x => x.id === id);
  if (!m) return;
  document.getElementById('matHistoryTitle').textContent = `${m.name}: stock history`;
  const body = document.getElementById('matHistoryBody');
  body.innerHTML = '<tr><td class="inv-empty" colspan="4">Loading...</td></tr>';
  document.getElementById('matHistoryModal').style.display = 'flex';
  try {
    const snap = await db.collection('materialLog').where('tenantId', '==', currentTenantId()).where('materialId', '==', id).get();
    const rows = snap.docs.map(d => d.data()).sort((a, b) => (prodDate(b.date) || 0) - (prodDate(a.date) || 0)).slice(0, 50);
    body.innerHTML = rows.length ? rows.map(r => `<tr>
      <td>${prodDate(r.date) ? escapeHtml(prodDate(r.date).toLocaleString()) : ''}</td>
      <td>${escapeHtml(r.type)}${r.ref ? `<small>${escapeHtml(r.ref)}</small>` : ''}</td>
      <td class="inv-num"><b class="${r.change < 0 ? 'money-out' : ''}">${r.change > 0 ? '+' : ''}${prodQty(r.change)} ${escapeHtml(r.unit || m.unit)}</b></td>
      <td>${escapeHtml(r.user || '')}</td></tr>`).join('') : '<tr><td class="inv-empty" colspan="4">Nothing yet.</td></tr>';
  } catch (error) {
    body.innerHTML = `<tr><td class="inv-empty" colspan="4">Could not load: ${escapeHtml(error.message)}</td></tr>`;
  }
}

// ---------- Recipes ----------
function renderRecipes() {
  const isHQ = prodBranch() === 'HQ';
  document.getElementById('recipesBody').innerHTML = prodRecipes.length ? prodRecipes.map(r => {
    const mats = prodMaterials.filter(m => m.branch === r.branch);
    const lines = recipeNeeds(r, 1, mats);
    const cost = batchCost(lines);
    const perUnit = Number(r.outputQty) > 0 ? cost / Number(r.outputQty) : 0;
    const product = r.productName || '';
    return `<tr>
      <td class="inv-item" data-label="Recipe"><strong>${escapeHtml(r.name)}</strong>${isHQ ? `<small>${escapeHtml(branchLabel(r.branch))}</small>` : ''}</td>
      <td data-label="Makes">${prodQty(r.outputQty)} × ${escapeHtml(product)}</td>
      <td class="hist-items" data-label="Uses">${escapeHtml(lines.map(l => `${prodQty(l.qty)} ${l.unit} ${l.name}`).join(', '))}${lines.some(l => l.missing) ? ' <span class="money-out">(a material was deleted)</span>' : ''}</td>
      <td class="inv-num" data-label="Cost a batch">${moneyText(cost)}<small>${moneyText(perUnit)} each</small></td>
      <td class="inv-actions no-print" data-label="Actions">
        <button type="button" class="inv-restock" onclick="openRunModal('${escapeHtml(r.id)}')">Make batch</button>
        <button type="button" onclick="openRecipeModal('${escapeHtml(r.id)}')">Edit</button>
        <button type="button" class="inv-delete" onclick="archiveRecipe('${escapeHtml(r.id)}')">Remove</button>
      </td>
    </tr>`;
  }).join('') : '<tr><td class="inv-empty" colspan="5">No recipes yet. Add your raw materials first, then press "+ Add recipe".</td></tr>';
}

function openRecipeModal(id) {
  if (!id && needBranch('production')) return;
  editingRecipe = id ? prodRecipes.find(r => r.id === id) : null;
  const r = editingRecipe;
  const branch = r ? r.branch : prodBranch();
  if (branch !== prodBranch()) return alert(`This recipe belongs to ${branch}. Choose that branch to edit it.`);
  const mats = prodMaterials.filter(m => m.branch === branch);
  if (!mats.length) return alert("Add the raw materials first (Raw materials tab), then the recipe.");
  document.getElementById('recipeTitle').textContent = r ? `Edit recipe: ${r.name}` : 'Add recipe';
  document.getElementById('recName').value = r ? r.name : '';
  document.getElementById('recOutputQty').value = r ? r.outputQty : '';
  document.getElementById('recNotes').value = r ? r.notes || '' : '';
  document.getElementById('recProduct').innerHTML = '<option value="">Choose the product it makes...</option>' +
    prodProducts.map(p => `<option value="${escapeHtml(p.sku)}">${escapeHtml(p.name)} (${escapeHtml(p.unit || 'Pcs')})</option>`).join('') +
    '<option value="__new">+ A new product...</option>';
  document.getElementById('recProduct').value = r && prodProducts.some(p => p.sku === r.productSku) ? r.productSku : '';
  renderRecipeLines(r ? r.ingredients : [{ materialId: '', qty: '' }]);
  document.getElementById('recipeModal').style.display = 'flex';
  document.getElementById('recName').focus();
}

function closeRecipeModal() {
  document.getElementById('recipeModal').style.display = 'none';
}

function renderRecipeLines(lines) {
  const mats = prodMaterials.filter(m => m.branch === prodBranch());
  document.getElementById('recLines').innerHTML = lines.map((l, i) => `
    <div class="pay-line" data-i="${i}">
      <select class="rl-mat" onchange="recipePreview()">${'<option value="">Material...</option>' + mats.map(m => `<option value="${escapeHtml(m.id)}"${m.id === l.materialId ? ' selected' : ''}>${escapeHtml(m.name)} (${escapeHtml(m.unit)})</option>`).join('')}</select>
      <input type="number" class="rl-qty pl-amount" min="0" step="any" placeholder="How much" value="${l.qty === '' || l.qty === undefined ? '' : Number(l.qty)}" oninput="recipePreview()">
      <button type="button" class="pos-back-btn pl-remove" aria-label="Remove" onclick="removeRecipeLine(${i})">✕</button>
    </div>`).join('');
  recipePreview();
}

function readRecipeLines() {
  return Array.from(document.querySelectorAll('#recLines .pay-line')).map(row => ({
    materialId: row.querySelector('.rl-mat').value, qty: cleanQty(Number(row.querySelector('.rl-qty').value) || 0)
  }));
}

function addRecipeLine() {
  renderRecipeLines(readRecipeLines().concat([{ materialId: '', qty: '' }]));
}

function removeRecipeLine(i) {
  const lines = readRecipeLines();
  lines.splice(i, 1);
  renderRecipeLines(lines.length ? lines : [{ materialId: '', qty: '' }]);
}

function recipePreview() {
  const lines = readRecipeLines().filter(l => l.materialId && l.qty > 0);
  const cost = batchCost(recipeNeeds({ ingredients: lines }, 1, prodMaterials));
  const out = Number(document.getElementById('recOutputQty').value) || 0;
  document.getElementById('recPreview').textContent = lines.length
    ? `Materials for one batch cost ${moneyText(cost)}${out > 0 ? `, so each item costs about ${moneyText(cost / out)}` : ''} (at today's average costs).` : '';
}

async function recipeProductChosen() {
  const sel = document.getElementById('recProduct');
  if (sel.value !== '__new') return;
  sel.value = '';
  const name = prompt("Name of the finished product, as it should appear at the till (e.g. Dishwashing liquid 750 ml):", document.getElementById('recName').value.trim());
  if (!name || !name.trim()) return;
  const priceText = prompt(`Selling price of one "${name.trim()}" at the till:`, '');
  if (priceText === null) return;
  const price = Number(priceText);
  if (!(price >= 0)) return alert("Enter the selling price as a number.");
  try {
    await createProduct({ name: name.trim(), price: roundMoney(price), costPrice: 0, unit: 'Pcs', category: 'Production', barcode: '' }, 0, prodBranch(), 'Bank');
    await loadProduction();
    document.getElementById('recProduct').innerHTML = '<option value="">Choose the product it makes...</option>' +
      prodProducts.map(p => `<option value="${escapeHtml(p.sku)}">${escapeHtml(p.name)} (${escapeHtml(p.unit || 'Pcs')})</option>`).join('') + '<option value="__new">+ A new product...</option>';
    const made = prodProducts.find(p => p.name === name.trim());
    if (made) document.getElementById('recProduct').value = made.sku;
  } catch (error) {
    alert("The product was not created: " + error.message);
  }
}

async function saveRecipe() {
  const name = document.getElementById('recName').value.trim();
  const sku = document.getElementById('recProduct').value;
  const outputQty = cleanQty(Number(document.getElementById('recOutputQty').value) || 0);
  const ingredients = readRecipeLines().filter(l => l.materialId || l.qty);
  const product = prodProducts.find(p => p.sku === sku);
  if (!name) return alert("Enter the recipe's name (e.g. Dishwashing liquid, 100 L batch).");
  if (!product) return alert("Choose the finished product this recipe makes.");
  if (!(outputQty > 0)) return alert("Enter how many finished items one batch makes.");
  if (!isMeasured(product.unit) && !Number.isInteger(outputQty)) return alert(`"${product.name}" is counted in whole items, so one batch must make a whole number.`);
  if (!ingredients.length) return alert("Add at least one material.");
  if (ingredients.some(l => !l.materialId || !(l.qty > 0))) return alert("Each line needs a material and an amount above 0, or remove the empty line.");
  if (new Set(ingredients.map(l => l.materialId)).size !== ingredients.length) return alert("A material is listed twice. Put it on one line.");
  const record = {
    name, productSku: product.sku, productName: product.name, outputQty, notes: document.getElementById('recNotes').value.trim(),
    ingredients: ingredients.map(l => { const m = prodMaterials.find(x => x.id === l.materialId); return { materialId: l.materialId, name: m.name, unit: m.unit, qty: l.qty }; }),
    branch: editingRecipe ? editingRecipe.branch : prodBranch(), tenantId: currentTenantId()
  };
  const btn = document.getElementById('saveRecipeBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    if (editingRecipe) batch.update(db.collection('recipes').doc(editingRecipe.id), Object.assign(record, { updatedBy: loggedInUser, updatedAt: timeNow() }));
    else batch.set(db.collection('recipes').doc(), Object.assign(record, { createdBy: loggedInUser, createdAt: timeNow() }));
    await commitOrQueue(batch, `Recipe "${name}"`);
    closeRecipeModal();
    loadProduction();
  } catch (error) {
    alert("The recipe was not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

async function archiveRecipe(id) {
  const r = prodRecipes.find(x => x.id === id);
  if (!r || !confirm(`Remove the recipe "${r.name}"? Batches already made keep their records.`)) return;
  try {
    const batch = db.batch();
    batch.update(db.collection('recipes').doc(id), { archived: true, updatedBy: loggedInUser, updatedAt: timeNow() });
    await commitOrQueue(batch, `Remove recipe "${r.name}"`);
    loadProduction();
  } catch (error) {
    alert("Not removed: " + error.message);
  }
}

// ---------- Making a batch ----------
let runRecipe = null;

function openRunModal(recipeId) {
  if (needBranch('production')) return;
  const recipes = prodRecipes.filter(r => r.branch === prodBranch());
  if (!recipes.length) return alert("Add a recipe first (Recipes tab).");
  const sel = document.getElementById('runRecipe');
  sel.innerHTML = recipes.map(r => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)}</option>`).join('');
  sel.value = recipeId && recipes.some(r => r.id === recipeId) ? recipeId : recipes[0].id;
  document.getElementById('runBatches').value = '1';
  document.getElementById('runRejected').value = '0';
  document.getElementById('runNotes').value = '';
  runRecipeChosen();
  document.getElementById('runModal').style.display = 'flex';
}

function closeRunModal() {
  document.getElementById('runModal').style.display = 'none';
  runRecipe = null;
}

function runRecipeChosen() {
  runRecipe = prodRecipes.find(r => r.id === document.getElementById('runRecipe').value);
  runBatchesChanged();
}

// The materials and expected output follow the number of batches; both can then be changed to what really happened
function runBatchesChanged() {
  if (!runRecipe) return;
  const n = Number(document.getElementById('runBatches').value) || 0;
  const lines = recipeNeeds(runRecipe, n, prodMaterials);
  document.getElementById('runLines').innerHTML = lines.map((l, i) => `
    <div class="pay-line run-line" data-id="${escapeHtml(l.materialId)}">
      <span class="run-mat">${escapeHtml(l.name)}<small>in stock ${prodQty(l.inStock)} ${escapeHtml(l.unit)}</small></span>
      <input type="number" class="run-qty pl-amount" min="0" step="any" value="${l.qty}" oninput="runPreview()" aria-label="${escapeHtml(l.name)} used">
      <span class="run-unit">${escapeHtml(l.unit)}</span>
    </div>`).join('');
  const expected = cleanQty((Number(runRecipe.outputQty) || 0) * n);
  document.getElementById('runExpected').textContent = `${prodQty(expected)} × ${runRecipe.productName}`;
  document.getElementById('runGood').value = expected;
  runPreview();
}

function readRunLines() {
  return Array.from(document.querySelectorAll('#runLines .run-line')).map(row => ({
    materialId: row.getAttribute('data-id'), qty: cleanQty(Number(row.querySelector('.run-qty').value) || 0)
  }));
}

function runLinesWithCost(lines) {
  return lines.map(l => {
    const m = prodMaterials.find(x => x.id === l.materialId);
    return { materialId: l.materialId, name: m ? m.name : 'Missing material', unit: m ? m.unit : '', qty: l.qty,
      unitCost: m ? Number(m.cost) || 0 : 0, inStock: m ? cleanQty(m.stock) : 0, missing: !m };
  });
}

function runPreview() {
  if (!runRecipe) return;
  const lines = runLinesWithCost(readRunLines());
  const cost = batchCost(lines);
  const good = Number(document.getElementById('runGood').value) || 0;
  const short = lines.filter(l => l.qty > l.inStock + 0.0005);
  document.getElementById('runPreview').innerHTML =
    `Materials used cost <b>${moneyText(cost)}</b>` + (good > 0 ? `, so each good item costs <b>${moneyText(cost / good)}</b>.` : '.') +
    (short.length ? `<br><span class="money-out">Not enough in stock: ${escapeHtml(short.map(l => `${l.name} (need ${prodQty(l.qty)}, have ${prodQty(l.inStock)} ${l.unit})`).join(', '))}.</span>` : '');
}

async function saveRun() {
  const r = runRecipe;
  if (!r) return;
  const product = prodProducts.find(p => p.sku === r.productSku);
  if (!product) return alert(`The product "${r.productName}" is no longer in this branch's stock. Edit the recipe and choose the product again.`);
  const batches = Number(document.getElementById('runBatches').value) || 0;
  const good = cleanQty(Number(document.getElementById('runGood').value) || 0);
  const rejected = cleanQty(Number(document.getElementById('runRejected').value) || 0);
  const lines = runLinesWithCost(readRunLines()).filter(l => l.qty > 0);
  if (!(batches > 0)) return alert("Enter how many batches were made (e.g. 1, 2 or 0.5).");
  if (good < 0 || rejected < 0) return alert("The numbers can't be below 0.");
  if (!isMeasured(product.unit) && (!Number.isInteger(good) || !Number.isInteger(rejected))) return alert(`"${product.name}" is counted in whole items: enter whole numbers.`);
  if (!(good > 0) && !confirm("No good items were made. Record the batch as a total loss? The materials still come out of stock.")) return;
  if (lines.some(l => l.missing)) return alert("A material in this recipe has been deleted. Edit the recipe first.");
  const short = lines.filter(l => l.qty > l.inStock + 0.0005);
  if (short.length && !confirm(`The app shows too little of: ${short.map(l => `${l.name} (need ${prodQty(l.qty)}, have ${prodQty(l.inStock)} ${l.unit})`).join(', ')}.\n\nIf you really had it, the stock count is wrong: the stock will go below 0 until you correct it. Save anyway?`)) return;

  const cost = batchCost(lines);
  const unitCost = good > 0 ? roundTo4(cost / good) : 0;
  const batchNo = 'BATCH-' + toDateInput(new Date()).replace(/-/g, '') + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
  const btn = document.getElementById('saveRunBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    lines.forEach(l => {
      batch.update(db.collection('materials').doc(l.materialId), { stock: firebase.firestore.FieldValue.increment(-l.qty) });
      logMaterial(batch, { id: l.materialId, name: l.name, unit: l.unit, branch: r.branch }, 'Used in production', -l.qty, l.unitCost, batchNo);
    });
    if (good > 0) {
      const newCost = roundMoney(averageCost(product.stock, product.costPrice, good, unitCost));
      batch.update(db.collection('products').doc(product.sku), { stock: firebase.firestore.FieldValue.increment(good), costPrice: newCost });
      logStockChange(batch, 'Production ' + batchNo, product.sku, product.name, r.branch, good);
    }
    batch.set(db.collection('productionRuns').doc(), {
      batchNo, recipeId: r.id, recipeName: r.name, productSku: product.sku, productName: product.name, unit: product.unit || 'Pcs',
      batches, expectedQty: cleanQty((Number(r.outputQty) || 0) * batches), goodQty: good, rejectedQty: rejected,
      materials: lines.map(l => ({ materialId: l.materialId, name: l.name, unit: l.unit, qty: l.qty, unitCost: roundTo4(l.unitCost), cost: roundMoney(l.qty * l.unitCost) })),
      totalCost: cost, unitCost, notes: document.getElementById('runNotes').value.trim(), status: 'Done',
      branch: r.branch, date: timeNow(), madeBy: loggedInUser, tenantId: currentTenantId()
    });
    const confirmed = await commitOrQueue(batch, `Production ${batchNo}`);
    closeRunModal();
    alert(`${batchNo} saved: ${prodQty(good)} × ${product.name} added to stock at ${moneyText(unitCost)} each.` +
      (confirmed ? '' : "\n\nNo internet right now: it will upload by itself when the connection is back."));
    if (prodTab !== 'runs') showProdTab('runs'); else loadProduction();
  } catch (error) {
    alert("The batch was not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Batches made ----------
function setProdRange(a, b) {
  setDateRange('prod', a, b);
  loadProduction();
}

function renderRuns() {
  const done = prodRuns.filter(r => r.status !== 'Voided');
  const sum = f => done.reduce((s, r) => s + (Number(r[f]) || 0), 0);
  const good = sum('goodQty'), rejected = sum('rejectedQty'), cost = sum('totalCost');
  document.getElementById('run-count').textContent = done.length;
  document.getElementById('run-good').textContent = prodQty(good);
  document.getElementById('run-rejected').textContent = good + rejected > 0 ? `${prodQty(rejected)} (${(rejected / (good + rejected) * 100).toFixed(1)}%)` : '0';
  document.getElementById('run-cost').textContent = moneyText(cost);
  const isHQ = prodBranch() === 'HQ';
  document.getElementById('runsBody').innerHTML = prodRuns.length ? prodRuns.map(r => `
    <tr${r.status === 'Voided' ? ' class="hr-left"' : ''}>
      <td class="inv-item" data-label="Batch"><strong>${escapeHtml(r.batchNo)}</strong><small>${prodDate(r.date) ? escapeHtml(prodDate(r.date).toLocaleString()) : ''} · ${escapeHtml(r.madeBy || '')}${isHQ ? ' · ' + escapeHtml(branchLabel(r.branch)) : ''}</small></td>
      <td data-label="Made">${escapeHtml(r.productName)}<small>${escapeHtml(r.recipeName)} × ${prodQty(r.batches)}</small></td>
      <td class="inv-num" data-label="Good"><b>${prodQty(r.goodQty)}</b>${Math.abs(r.goodQty + r.rejectedQty - r.expectedQty) > 0.0005 ? `<small>expected ${prodQty(r.expectedQty)}</small>` : ''}</td>
      <td class="inv-num" data-label="Rejected">${prodQty(r.rejectedQty)}</td>
      <td class="inv-num" data-label="Cost">${moneyText(r.totalCost)}<small>${moneyText(r.unitCost)} each</small></td>
      <td data-label="Status">${r.status === 'Voided' ? `<span class="q-badge q-cancelled">Voided</span><small>${escapeHtml(r.voidReason || '')}</small>` : '<span class="q-badge q-sold">Done</span>'}</td>
      <td class="inv-actions no-print" data-label="Actions">
        <button type="button" onclick="openRunDetails('${escapeHtml(r.id)}')">Details</button>
        ${r.status === 'Voided' ? '' : `<button type="button" class="inv-delete" onclick="voidRun('${escapeHtml(r.id)}')">Void</button>`}
      </td>
    </tr>`).join('') : '<tr><td class="inv-empty" colspan="7">No batches in these dates. Press "+ Make a batch".</td></tr>';
}

function openRunDetails(id) {
  viewingRun = prodRuns.find(r => r.id === id);
  const r = viewingRun;
  if (!r) return;
  document.getElementById('runDetailTitle').textContent = `${r.batchNo}: ${r.productName}`;
  document.getElementById('runDetailBody').innerHTML = `
    <p>${prodDate(r.date) ? escapeHtml(prodDate(r.date).toLocaleString()) : ''} · ${escapeHtml(branchLabel(r.branch))} · made by ${escapeHtml(r.madeBy || '')}</p>
    <p>Recipe <b>${escapeHtml(r.recipeName)}</b> × ${prodQty(r.batches)} batch(es). Expected ${prodQty(r.expectedQty)}, good <b>${prodQty(r.goodQty)}</b>, rejected ${prodQty(r.rejectedQty)}.</p>
    <table class="audit-table"><thead><tr><th>Material</th><th class="inv-num">Used</th><th class="inv-num">Cost</th></tr></thead><tbody>
      ${(r.materials || []).map(m => `<tr><td>${escapeHtml(m.name)}</td><td class="inv-num">${prodQty(m.qty)} ${escapeHtml(m.unit)}</td><td class="inv-num">${moneyText(m.cost)}</td></tr>`).join('')}
      <tr><td><b>Total</b></td><td></td><td class="inv-num"><b>${moneyText(r.totalCost)}</b></td></tr></tbody></table>
    <p>Cost of each good item: <b>${moneyText(r.unitCost)}</b></p>
    ${r.notes ? `<p>Notes: ${escapeHtml(r.notes)}</p>` : ''}
    ${r.status === 'Voided' ? `<p class="money-out">Voided by ${escapeHtml(r.voidedBy || '')}: ${escapeHtml(r.voidReason || '')}</p>` : ''}`;
  document.getElementById('runDetailModal').style.display = 'flex';
}

// A batch entered by mistake: the materials go back and the finished items come out of stock again
async function voidRun(id) {
  const r = prodRuns.find(x => x.id === id);
  if (!r || r.status === 'Voided') return;
  if (!navigator.onLine) return alert("Voiding a batch needs an internet connection, so it can't be voided twice.");
  const reason = prompt(`Void ${r.batchNo} (${prodQty(r.goodQty)} × ${r.productName})?\n\nThe materials go back into stock and the ${prodQty(r.goodQty)} items come out of stock again.\n\nReason:`, 'Entered by mistake');
  if (reason === null) return;
  try {
    const runRef = db.collection('productionRuns').doc(id);
    await db.runTransaction(async tx => {
      const fresh = await tx.get(runRef);
      if (!fresh.exists || fresh.data().status === 'Voided') throw new Error('This batch has already been voided.');
      tx.update(runRef, { status: 'Voided', voidReason: reason.trim(), voidedBy: loggedInUser, voidedAt: firebase.firestore.FieldValue.serverTimestamp() });
      (r.materials || []).forEach(m => {
        tx.update(db.collection('materials').doc(m.materialId), { stock: firebase.firestore.FieldValue.increment(m.qty) });
        tx.set(db.collection('materialLog').doc(), {
          materialId: m.materialId, name: m.name, unit: m.unit, branch: r.branch, type: 'Batch voided', change: cleanQty(m.qty),
          unitCost: m.unitCost || 0, ref: r.batchNo, date: firebase.firestore.Timestamp.now(), user: loggedInUser || 'Admin', tenantId: currentTenantId()
        });
      });
      if (r.goodQty > 0) {
        tx.update(db.collection('products').doc(r.productSku), { stock: firebase.firestore.FieldValue.increment(-r.goodQty) });
        tx.set(db.collection('stockLog').doc(), {
          date: firebase.firestore.Timestamp.now(), type: 'Production voided ' + r.batchNo, sku: r.productSku, itemName: r.productName,
          change: -r.goodQty, branch: r.branch, tenantId: currentTenantId(), user: loggedInUser || 'Admin'
        });
      }
    });
    loadProduction();
  } catch (error) {
    alert("Not voided: " + error.message);
  }
}

function printProduction() {
  document.getElementById('prod-print-meta').textContent =
    `${(currentTenant && currentTenant.businessName) || ''} · Production ${document.getElementById('prodStartDate').value} to ${document.getElementById('prodEndDate').value} · Branch: ${prodBranch()} · Printed ${new Date().toLocaleString()} by ${loggedInUser}`;
  document.body.classList.add('printing-audit');
  window.print();
  document.body.classList.remove('printing-audit');
}

function downloadProductionCSV() {
  if (!prodRuns.length) return alert("No batches in these dates.");
  const cell = v => { const s = String(v === null || v === undefined ? '' : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const lines = [['Batch', 'Date', 'Branch', 'Product', 'Recipe', 'Batches', 'Expected', 'Good', 'Rejected', 'Total cost', 'Cost each', 'Status', 'Made by', 'Materials used'].join(',')]
    .concat(prodRuns.map(r => [r.batchNo, prodDate(r.date) ? toDateInput(prodDate(r.date)) : '', r.branch, r.productName, r.recipeName, r.batches,
      r.expectedQty, r.goodQty, r.rejectedQty, roundMoney(r.totalCost).toFixed(2), roundTo4(r.unitCost), r.status, r.madeBy || '',
      (r.materials || []).map(m => `${prodQty(m.qty)} ${m.unit} ${m.name}`).join('; ')].map(cell).join(',')));
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `production-${toDateInput(new Date())}.csv`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ==========================================
// PRODUCTION → POULTRY: flocks of broilers or layers
// ==========================================
// Switched on per shop in Super Admin (tenants.production = 'poultry'). Uses the same raw materials
// as manufacturing (feed, medicine and vaccines, marked by kind).
//   flocks     one group of birds placed in a house on a day, with running totals
//   flockLogs  daily records (deaths, feed and medicine used, eggs) and birds out (sold, slaughtered)
// Costs: the chicks, and all feed and medicine of broilers, build up on the flock ("cost not yet passed on").
// Birds that leave take their share of it (cost ÷ birds alive) into the product they become.
// Layers: feed and medicine given on a day eggs are collected become the cost of those eggs; before
// they lay, it builds up on the flock like broilers (rearing cost, passed on to hens sold at the end).

const FLOCK_TYPES = { broiler: 'Broilers (meat)', layer: 'Layers (eggs)' };
const MATERIAL_KINDS = { feed: 'Feed', medicine: 'Medicine / vaccine', other: 'Other' };
let prodFlocks = [];
let flockForm = null;     // flock the daily record / birds-out form is for
let viewingFlock = null;

// Paying for what came in (materials, chicks): from the bank, the till, or owed to the supplier
function recordInputPayment(batch, total, paidFrom, supplier, description, branch) {
  if (!(total > 0)) return;
  if (paidFrom === 'Bank' || paidFrom === 'Till') {
    batch.set(db.collection('finance').doc(), {
      date: timeNow(), type: 'Inventory Purchase', amount: total, paidFrom, description,
      branch, tenantId: currentTenantId(), user: loggedInUser || 'Admin'
    });
  } else if (paidFrom === 'Creditors') {
    const due = new Date(Date.now() + 30 * 86400000);
    batch.set(db.collection('creditors').doc(), {
      supplier, phone: '', reference: '', category: 'Stock', description, total, balance: total, paid: 0, branch,
      billDate: firebase.firestore.Timestamp.now(), dueDate: firebase.firestore.Timestamp.fromDate(due),
      status: 'Active', tenantId: currentTenantId(), createdBy: loggedInUser, createdAt: timeNow()
    });
  }
}

function isPoultry() {
  return productionMode() === 'poultry';
}

function flockAgeDays(f, on) {
  if (!f.placedDate) return 0;
  const start = new Date(f.placedDate + 'T00:00:00');
  const day = on ? new Date(on) : new Date();
  return Math.max(0, Math.floor((new Date(day.getFullYear(), day.getMonth(), day.getDate()) - start) / 86400000));
}

function flockCostPerBird(f) {
  return Number(f.alive) > 0 ? (Number(f.costOpen) || 0) / Number(f.alive) : 0;
}

function flockMortality(f) {
  return Number(f.birdsPlaced) > 0 ? (Number(f.deaths) || 0) / Number(f.birdsPlaced) * 100 : 0;
}

// Feed conversion: kg of feed for each kg of bird out (only when the weight out was recorded)
function flockFCR(f) {
  return Number(f.outKg) > 0 ? (Number(f.feedKg) || 0) / Number(f.outKg) : null;
}

// Feed in kg: materials counted in kg or g
function feedKgOf(lines, materials) {
  return lines.reduce((s, l) => {
    const m = materials.find(x => x.id === l.materialId);
    if (!m || m.kind !== 'feed') return s;
    if (m.unit === 'kg') return s + l.qty;
    if (m.unit === 'g') return s + l.qty / 1000;
    return s;
  }, 0);
}

function productOptions(selected, blankText) {
  return `<option value="">${escapeHtml(blankText)}</option>` +
    prodProducts.map(p => `<option value="${escapeHtml(p.sku)}"${p.sku === selected ? ' selected' : ''}>${escapeHtml(p.name)} (${escapeHtml(p.unit || 'Pcs')})</option>`).join('') +
    '<option value="__new">+ A new product...</option>';
}

// "+ A new product..." in any product list: makes it in this branch, then picks it
async function newProductInto(selectId, suggested, blankText) {
  const sel = document.getElementById(selectId);
  if (sel.value !== '__new') return;
  sel.value = '';
  const name = prompt("Name of the product, as it should appear at the till (e.g. Live broiler, Dressed chicken, Eggs tray of 30):", suggested || '');
  if (!name || !name.trim()) return;
  const byKg = confirm(`Is "${name.trim()}" sold by the kg?\n\nOK = by the kg. Cancel = by the piece (bird, tray...).`);
  const priceText = prompt(`Selling price of one ${byKg ? 'kg' : 'piece'} of "${name.trim()}" at the till:`, '');
  if (priceText === null) return;
  const price = Number(priceText);
  if (!(price >= 0)) return alert("Enter the selling price as a number.");
  try {
    await createProduct({ name: name.trim(), price: roundMoney(price), costPrice: 0, unit: byKg ? 'Kg' : 'Pcs', category: 'Production', barcode: '' }, 0, prodBranch(), 'Bank');
    await loadProduction();
    const made = prodProducts.find(p => p.name === name.trim());
    sel.innerHTML = productOptions(made ? made.sku : '', blankText);
    if (typeof sel.onchange === 'function') sel.onchange();
  } catch (error) {
    alert("The product was not created: " + error.message);
  }
}

// ---------- Flocks list ----------
function renderFlocks() {
  const showClosed = document.getElementById('flockShowClosed').checked;
  const isHQ = prodBranch() === 'HQ';
  const rows = prodFlocks.filter(f => showClosed || f.status !== 'Closed');
  const active = prodFlocks.filter(f => f.status !== 'Closed');
  document.getElementById('flock-count').textContent = active.length;
  document.getElementById('flock-alive').textContent = active.reduce((s, f) => s + (Number(f.alive) || 0), 0).toLocaleString();
  document.getElementById('flock-value').textContent = moneyText(active.reduce((s, f) => s + (Number(f.costOpen) || 0), 0));
  document.getElementById('flocksBody').innerHTML = rows.length ? rows.map(f => {
    const age = flockAgeDays(f);
    const fcr = flockFCR(f);
    const layer = f.type === 'layer';
    const closed = f.status === 'Closed';
    return `<tr${closed ? ' class="hr-left"' : ''}>
      <td class="inv-item" data-label="Flock"><strong>${escapeHtml(f.name)}</strong><small>${escapeHtml(FLOCK_TYPES[f.type] || f.type)}${isHQ ? ' · ' + escapeHtml(branchLabel(f.branch)) : ''} · placed ${escapeHtml(f.placedDate || '')}</small></td>
      <td class="inv-num" data-label="Age">${age} days<small>week ${Math.floor(age / 7) + 1}</small></td>
      <td class="inv-num" data-label="Birds"><b>${(Number(f.alive) || 0).toLocaleString()}</b><small>of ${(Number(f.birdsPlaced) || 0).toLocaleString()} placed${f.birdsOut ? `, ${Number(f.birdsOut).toLocaleString()} out` : ''}</small></td>
      <td class="inv-num" data-label="Deaths"><span class="${flockMortality(f) > 5 ? 'money-out' : ''}">${(Number(f.deaths) || 0).toLocaleString()}</span><small>${flockMortality(f).toFixed(1)}%</small></td>
      <td class="inv-num" data-label="Feed used">${prodQty(f.feedKg || 0)} kg${fcr !== null ? `<small>FCR ${fcr.toFixed(2)}</small>` : Number(f.alive) > 0 && f.feedKg ? `<small>${prodQty((f.feedKg || 0) / (Number(f.birdsPlaced) || 1))} kg a bird</small>` : ''}</td>
      <td class="inv-num" data-label="${layer ? 'Eggs' : 'Weight'}">${layer ? `${(Number(f.eggsGood) || 0).toLocaleString()}${f.lastLayingPct !== undefined && f.lastLayingPct !== null ? `<small>laying ${Number(f.lastLayingPct).toFixed(0)}%</small>` : ''}` : (f.lastWeightG ? `${Number(f.lastWeightG).toLocaleString()} g<small>average</small>` : '-')}</td>
      <td class="inv-num" data-label="Cost on flock">${moneyText(Number(f.costOpen) || 0)}${Number(f.alive) > 0 ? `<small>${moneyText(flockCostPerBird(f))} a bird</small>` : ''}</td>
      <td class="inv-actions no-print" data-label="Actions">
        ${closed ? '' : `<button type="button" class="inv-restock" onclick="openFlockDaily('${escapeHtml(f.id)}')">Daily record</button>
        <button type="button" onclick="openFlockOut('${escapeHtml(f.id)}')">Birds out</button>`}
        <button type="button" onclick="openFlockDetails('${escapeHtml(f.id)}')">Details</button>
        ${closed ? '' : `<button type="button" class="inv-delete" onclick="closeFlock('${escapeHtml(f.id)}')">Close</button>`}
      </td>
    </tr>`;
  }).join('') : `<tr><td class="inv-empty" colspan="8">${prodFlocks.length ? 'No active flocks. Tick "Show closed flocks" to see old ones.' : 'No flocks yet. Add your feed and medicines first (Feed & medicine tab), then press "+ New flock".'}</td></tr>`;
}

// ---------- A new flock ----------
function openFlockModal() {
  if (needBranch('farm is')) return;
  document.getElementById('flockName').value = '';
  document.getElementById('flockType').value = 'broiler';
  document.getElementById('flockPlaced').value = toDateInput(new Date());
  document.getElementById('flockBirds').value = '';
  document.getElementById('flockCost').value = '';
  document.getElementById('flockPaidFrom').value = 'Bank';
  document.getElementById('flockSupplier').value = '';
  document.getElementById('flockEggsPer').value = '30';
  document.getElementById('flockEggProduct').innerHTML = productOptions('', "Choose the egg product...");
  flockTypeChanged();
  document.getElementById('flockModal').style.display = 'flex';
  document.getElementById('flockName').focus();
}

function flockTypeChanged() {
  document.getElementById('flockEggRow').style.display = document.getElementById('flockType').value === 'layer' ? '' : 'none';
  document.getElementById('flockSupplierRow').style.display = document.getElementById('flockPaidFrom').value === 'Creditors' ? '' : 'none';
}

async function saveFlock() {
  const name = document.getElementById('flockName').value.trim();
  const type = document.getElementById('flockType').value;
  const placedDate = document.getElementById('flockPlaced').value;
  const birds = Number(document.getElementById('flockBirds').value) || 0;
  const cost = roundMoney(Number(document.getElementById('flockCost').value) || 0);
  const paidFrom = document.getElementById('flockPaidFrom').value;
  const supplier = document.getElementById('flockSupplier').value.trim();
  const eggSku = document.getElementById('flockEggProduct').value;
  const eggsPerUnit = Math.floor(Number(document.getElementById('flockEggsPer').value) || 0);
  const branch = prodBranch();
  if (!name) return alert("Give the flock a name (e.g. House 2, December).");
  if (!FLOCK_TYPES[type]) return alert("Choose broilers or layers.");
  if (!placedDate || placedDate > toDateInput(new Date())) return alert("Enter the day the birds were placed (not in the future).");
  if (!(birds > 0) || !Number.isInteger(birds)) return alert("Enter how many birds were placed (a whole number).");
  if (cost < 0) return alert("The cost can't be below 0.");
  if (paidFrom === 'Creditors' && cost > 0 && !supplier) return alert("Enter the supplier's name, so the bill goes to Creditors.");
  const eggProduct = prodProducts.find(p => p.sku === eggSku);
  if (type === 'layer') {
    if (!eggProduct) return alert("Choose the product the eggs go into at the till (or make a new one, e.g. Eggs tray of 30).");
    if (!(eggsPerUnit >= 1)) return alert("Enter how many eggs make one of that product (30 for a tray, 1 for single eggs).");
  }
  if (prodFlocks.some(f => f.branch === branch && f.status !== 'Closed' && f.name.toLowerCase() === name.toLowerCase())) return alert(`There is already an active flock called "${name}".`);
  if (cost === 0 && !confirm("No cost for the chicks was entered, so the birds will count as free. Save anyway?")) return;
  const btn = document.getElementById('saveFlockBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    batch.set(db.collection('flocks').doc(), {
      name, type, placedDate, birdsPlaced: birds, alive: birds, deaths: 0, birdsOut: 0,
      chickCost: cost, inputCost: 0, costOpen: cost, feedKg: 0, eggsGood: 0, eggsBroken: 0, outKg: 0,
      eggProductSku: type === 'layer' ? eggProduct.sku : '', eggProductName: type === 'layer' ? eggProduct.name : '',
      eggsPerUnit: type === 'layer' ? eggsPerUnit : 0, status: 'Active',
      branch, tenantId: currentTenantId(), createdBy: loggedInUser, createdAt: timeNow()
    });
    recordInputPayment(batch, cost, paidFrom, supplier, `${birds} ${type === 'layer' ? 'layer' : 'broiler'} chicks for flock ${name}${supplier ? ' from ' + supplier : ''}`, branch);
    await commitOrQueue(batch, `Flock "${name}"`);
    document.getElementById('flockModal').style.display = 'none';
    loadProduction();
  } catch (error) {
    alert("The flock was not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Daily record: deaths, feed and medicine, eggs, weight ----------
function openFlockDaily(id) {
  flockForm = prodFlocks.find(f => f.id === id);
  const f = flockForm;
  if (!f) return;
  if (f.branch !== prodBranch()) return alert(`This flock is at ${f.branch}. Choose that branch first.`);
  const layer = f.type === 'layer';
  document.getElementById('dailyTitle').textContent = `Daily record: ${f.name}`;
  document.getElementById('dailyNow').textContent = `${(Number(f.alive) || 0).toLocaleString()} birds alive, ${flockAgeDays(f)} days old.`;
  document.getElementById('dailyDate').value = toDateInput(new Date());
  document.getElementById('dailyDeaths').value = '0';
  document.getElementById('dailyCulls').value = '0';
  document.getElementById('dailyEggs').value = '';
  document.getElementById('dailyBroken').value = '';
  document.getElementById('dailyWeight').value = '';
  document.getElementById('dailyNotes').value = '';
  document.getElementById('dailyEggRow').style.display = layer ? '' : 'none';
  document.getElementById('dailyWeightRow').style.display = layer ? 'none' : '';
  const feeds = prodMaterials.filter(m => m.branch === f.branch && m.kind === 'feed');
  renderDailyLines(feeds.length ? [{ materialId: feeds[0].id, qty: '' }] : [{ materialId: '', qty: '' }]);
  document.getElementById('dailyModal').style.display = 'flex';
}

function renderDailyLines(lines) {
  const mats = prodMaterials.filter(m => m.branch === prodBranch());
  document.getElementById('dailyLines').innerHTML = lines.map((l, i) => `
    <div class="pay-line fl-line">
      <select class="fl-mat" onchange="dailyPreview()">${'<option value="">Feed / medicine...</option>' + mats.map(m => `<option value="${escapeHtml(m.id)}"${m.id === l.materialId ? ' selected' : ''}>${escapeHtml(m.name)} (${escapeHtml(m.unit)}, ${prodQty(m.stock)} left)</option>`).join('')}</select>
      <input type="number" class="fl-qty pl-amount" min="0" step="any" placeholder="How much" value="${l.qty === '' || l.qty === undefined ? '' : Number(l.qty)}" oninput="dailyPreview()">
      <button type="button" class="pos-back-btn pl-remove" aria-label="Remove" onclick="removeDailyLine(${i})">✕</button>
    </div>`).join('');
  dailyPreview();
}

function readDailyLines() {
  return Array.from(document.querySelectorAll('#dailyLines .fl-line')).map(row => ({
    materialId: row.querySelector('.fl-mat').value, qty: cleanQty(Number(row.querySelector('.fl-qty').value) || 0)
  }));
}

function addDailyLine() {
  renderDailyLines(readDailyLines().concat([{ materialId: '', qty: '' }]));
}

function removeDailyLine(i) {
  const lines = readDailyLines();
  lines.splice(i, 1);
  renderDailyLines(lines.length ? lines : [{ materialId: '', qty: '' }]);
}

function dailyPreview() {
  const f = flockForm;
  if (!f) return;
  const lines = runLinesWithCost(readDailyLines().filter(l => l.materialId && l.qty > 0));
  const cost = batchCost(lines);
  const lost = (Number(document.getElementById('dailyDeaths').value) || 0) + (Number(document.getElementById('dailyCulls').value) || 0);
  const alive = (Number(f.alive) || 0) - lost;
  const eggs = Number(document.getElementById('dailyEggs').value) || 0;
  const parts = [];
  if (cost > 0) parts.push(`Feed and medicine used cost ${moneyText(cost)}.`);
  if (f.type === 'layer' && eggs > 0 && alive > 0) parts.push(`Laying ${(eggs / alive * 100).toFixed(0)}% (${eggs.toLocaleString()} eggs from ${alive.toLocaleString()} hens).`);
  if (alive >= 0) parts.push(`${alive.toLocaleString()} birds left.`);
  const short = lines.filter(l => l.qty > l.inStock + 0.0005);
  document.getElementById('dailyPreview').innerHTML = escapeHtml(parts.join(' ')) +
    (short.length ? `<br><span class="money-out">Not enough in stock: ${escapeHtml(short.map(l => `${l.name} (have ${prodQty(l.inStock)} ${l.unit})`).join(', '))}.</span>` : '');
}

async function saveFlockDaily() {
  const f = flockForm;
  if (!f) return;
  const day = document.getElementById('dailyDate').value;
  const deaths = Number(document.getElementById('dailyDeaths').value) || 0;
  const culls = Number(document.getElementById('dailyCulls').value) || 0;
  const layer = f.type === 'layer';
  const eggs = layer ? Number(document.getElementById('dailyEggs').value) || 0 : 0;
  const broken = layer ? Number(document.getElementById('dailyBroken').value) || 0 : 0;
  const weightG = layer ? 0 : Number(document.getElementById('dailyWeight').value) || 0;
  const raw = readDailyLines().filter(l => l.materialId || l.qty);
  if (!day || day > toDateInput(new Date())) return alert("Choose the day of this record (not in the future).");
  if (day < f.placedDate) return alert("That day is before the flock was placed.");
  if ([deaths, culls, eggs, broken].some(n => n < 0 || !Number.isInteger(n))) return alert("Deaths, culls and eggs are whole numbers, 0 or more.");
  if (weightG < 0) return alert("The weight can't be below 0.");
  if (deaths + culls > (Number(f.alive) || 0)) return alert(`Only ${f.alive} birds are alive in this flock.`);
  if (raw.some(l => !l.materialId || !(l.qty > 0))) return alert("Each feed or medicine line needs a material and an amount above 0, or remove the empty line.");
  if (new Set(raw.map(l => l.materialId)).size !== raw.length) return alert("A material is listed twice. Put it on one line.");
  if (!raw.length && !deaths && !culls && !eggs && !broken && !weightG) return alert("Nothing to record: enter deaths, feed used, eggs or a weight.");
  const lines = runLinesWithCost(raw);
  const short = lines.filter(l => l.qty > l.inStock + 0.0005);
  if (short.length && !confirm(`The app shows too little of: ${short.map(l => `${l.name} (have ${prodQty(l.inStock)} ${l.unit})`).join(', ')}.\n\nIf you really had it, the stock count is wrong: the stock will go below 0 until you correct it. Save anyway?`)) return;
  const eggProduct = eggs > 0 ? prodProducts.find(p => p.sku === f.eggProductSku) : null;
  if (eggs > 0 && !eggProduct) return alert(`The egg product "${f.eggProductName}" is no longer in this branch's stock.`);

  const cost = batchCost(lines);
  const feedKg = cleanQty(feedKgOf(lines, prodMaterials));
  const aliveAfter = (Number(f.alive) || 0) - deaths - culls;
  const eggQty = eggs > 0 ? cleanQty(eggs / (Number(f.eggsPerUnit) || 1)) : 0;
  const eggCost = eggs > 0 ? cost : 0;              // layers: that day's feed is the cost of that day's eggs
  const toFlock = roundMoney(cost - eggCost);        // otherwise it builds up on the flock
  const layingPct = layer && eggs > 0 && aliveAfter > 0 ? Math.round(eggs / aliveAfter * 1000) / 10 : null;
  const inc = firebase.firestore.FieldValue.increment;
  const btn = document.getElementById('saveDailyBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    const logRef = db.collection('flockLogs').doc();
    lines.forEach(l => {
      batch.update(db.collection('materials').doc(l.materialId), { stock: inc(-l.qty) });
      logMaterial(batch, { id: l.materialId, name: l.name, unit: l.unit, branch: f.branch }, `Used: flock ${f.name}`, -l.qty, l.unitCost, day);
    });
    const flockUpdate = { alive: inc(-(deaths + culls)), deaths: inc(deaths + culls), inputCost: inc(cost), costOpen: inc(toFlock), feedKg: inc(feedKg), lastLogDate: day };
    if (layer) { flockUpdate.eggsGood = inc(eggs); flockUpdate.eggsBroken = inc(broken); }
    if (layingPct !== null) flockUpdate.lastLayingPct = layingPct;
    if (weightG > 0) flockUpdate.lastWeightG = weightG;
    batch.update(db.collection('flocks').doc(f.id), flockUpdate);
    if (eggQty > 0) {
      batch.update(db.collection('products').doc(eggProduct.sku), {
        stock: inc(eggQty), costPrice: roundMoney(averageCost(eggProduct.stock, eggProduct.costPrice, eggQty, eggCost / eggQty))
      });
      logStockChange(batch, `Eggs from flock ${f.name}`, eggProduct.sku, eggProduct.name, f.branch, eggQty);
    }
    batch.set(logRef, {
      type: 'daily', flockId: f.id, flockName: f.name, day, deaths, culls, eggsGood: eggs, eggsBroken: broken, layingPct,
      eggProductSku: eggQty > 0 ? eggProduct.sku : '', eggQty, eggCost, weightG, toFlock,
      materials: lines.map(l => ({ materialId: l.materialId, name: l.name, unit: l.unit, qty: l.qty, unitCost: roundTo4(l.unitCost), cost: roundMoney(l.qty * l.unitCost) })),
      inputCost: cost, feedKg, notes: document.getElementById('dailyNotes').value.trim(), status: 'Done',
      branch: f.branch, date: timeNow(), by: loggedInUser, tenantId: currentTenantId()
    });
    await commitOrQueue(batch, `Daily record ${f.name}`);
    document.getElementById('dailyModal').style.display = 'none';
    loadProduction();
  } catch (error) {
    alert("Not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Birds out: sold live, slaughtered, or culled at the end ----------
function openFlockOut(id) {
  flockForm = prodFlocks.find(f => f.id === id);
  const f = flockForm;
  if (!f) return;
  if (f.branch !== prodBranch()) return alert(`This flock is at ${f.branch}. Choose that branch first.`);
  document.getElementById('outTitle').textContent = `Birds out: ${f.name}`;
  document.getElementById('outNow').textContent = `${(Number(f.alive) || 0).toLocaleString()} birds alive. Cost on the flock: ${moneyText(Number(f.costOpen) || 0)} (${moneyText(flockCostPerBird(f))} a bird).`;
  document.getElementById('outBirds').value = '';
  document.getElementById('outKind').value = f.type === 'layer' ? 'sold' : 'slaughtered';
  document.getElementById('outKg').value = '';
  document.getElementById('outNotes').value = '';
  document.getElementById('outProduct').innerHTML = productOptions('', 'Choose the product the birds go into...');
  document.getElementById('outModal').style.display = 'flex';
  outPreview();
}

function outProductChosen() {
  newProductInto('outProduct', document.getElementById('outKind').value === 'slaughtered' ? 'Dressed chicken' : 'Live chicken', 'Choose the product the birds go into...');
  outPreview();
}

function outQuantity(product, birds, kg) {
  return product && isMeasured(product.unit) ? cleanQty(kg) : birds;
}

function outPreview() {
  const f = flockForm;
  if (!f) return;
  const birds = Number(document.getElementById('outBirds').value) || 0;
  const kg = Number(document.getElementById('outKg').value) || 0;
  const product = prodProducts.find(p => p.sku === document.getElementById('outProduct').value);
  const cost = roundMoney(flockCostPerBird(f) * birds);
  const qty = outQuantity(product, birds, kg);
  const parts = [];
  if (birds > 0) parts.push(`These birds take ${moneyText(cost)} of the flock's cost.`);
  if (product && qty > 0) parts.push(`${prodQty(qty)} ${product.unit || 'Pcs'} of ${product.name} go into stock at ${moneyText(cost / qty)} each.`);
  if (birds > 0 && kg > 0) parts.push(`Average ${(kg / birds).toFixed(2)} kg a bird.`);
  if (birds > 0 && birds === Number(f.alive)) parts.push('That is every bird: the flock will close.');
  document.getElementById('outPreview').textContent = parts.join(' ');
  document.getElementById('outKgLabel').textContent = product && isMeasured(product.unit) ? 'Total weight (kg), needed' : 'Total weight (kg), optional';
}

async function saveFlockOut() {
  const f = flockForm;
  if (!f) return;
  const birds = Number(document.getElementById('outBirds').value) || 0;
  const kind = document.getElementById('outKind').value;
  const kg = cleanQty(Number(document.getElementById('outKg').value) || 0);
  const product = prodProducts.find(p => p.sku === document.getElementById('outProduct').value);
  if (!(birds > 0) || !Number.isInteger(birds)) return alert("Enter how many birds left the flock (a whole number).");
  if (birds > (Number(f.alive) || 0)) return alert(`Only ${f.alive} birds are alive in this flock.`);
  if (kg < 0) return alert("The weight can't be below 0.");
  if (kind !== 'other' && !product) return alert("Choose the product these birds go into at the till (or make a new one).");
  if (product && isMeasured(product.unit) && !(kg > 0)) return alert(`"${product.name}" is sold by the ${product.unit}: enter the total weight.`);
  const closing = birds === Number(f.alive);
  if (closing && !confirm(`That is every bird in ${f.name}. Save and close the flock?`)) return;
  // the last birds take whatever cost is left, so nothing is lost to rounding
  const cost = closing ? roundMoney(Number(f.costOpen) || 0) : roundMoney(flockCostPerBird(f) * birds);
  const qty = product && kind !== 'other' ? outQuantity(product, birds, kg) : 0;
  const inc = firebase.firestore.FieldValue.increment;
  const btn = document.getElementById('saveOutBtn');
  btn.disabled = true;
  try {
    const batch = db.batch();
    const update = { alive: inc(-birds), birdsOut: inc(birds), costOpen: inc(-cost), outKg: inc(kg) };
    if (closing) Object.assign(update, { status: 'Closed', closedAt: timeNow(), closedBy: loggedInUser });
    batch.update(db.collection('flocks').doc(f.id), update);
    if (qty > 0) {
      batch.update(db.collection('products').doc(product.sku), {
        stock: inc(qty), costPrice: roundMoney(averageCost(product.stock, product.costPrice, qty, cost / qty))
      });
      logStockChange(batch, `From flock ${f.name}`, product.sku, product.name, f.branch, qty);
    }
    batch.set(db.collection('flockLogs').doc(), {
      type: 'out', flockId: f.id, flockName: f.name, day: toDateInput(new Date()), outKind: kind, birds, kg,
      productSku: qty > 0 ? product.sku : '', productName: qty > 0 ? product.name : '', productQty: qty, outCost: cost, closedFlock: closing,
      notes: document.getElementById('outNotes').value.trim(), status: 'Done',
      branch: f.branch, date: timeNow(), by: loggedInUser, tenantId: currentTenantId()
    });
    await commitOrQueue(batch, `Birds out ${f.name}`);
    document.getElementById('outModal').style.display = 'none';
    loadProduction();
  } catch (error) {
    alert("Not saved: " + error.message);
  } finally {
    btn.disabled = false;
  }
}

async function closeFlock(id) {
  const f = prodFlocks.find(x => x.id === id);
  if (!f) return;
  const left = Number(f.alive) || 0;
  if (!confirm(left > 0
    ? `${f.name} still has ${left} birds. Close it anyway? Record them as birds out or deaths first if they've gone. The ${moneyText(Number(f.costOpen) || 0)} still on the flock stays there.`
    : `Close ${f.name}? It will no longer show with the active flocks.`)) return;
  try {
    const batch = db.batch();
    batch.update(db.collection('flocks').doc(id), { status: 'Closed', closedAt: timeNow(), closedBy: loggedInUser });
    await commitOrQueue(batch, `Close ${f.name}`);
    loadProduction();
  } catch (error) {
    alert("Not closed: " + error.message);
  }
}

// ---------- One flock's records ----------
async function openFlockDetails(id) {
  viewingFlock = prodFlocks.find(f => f.id === id);
  const f = viewingFlock;
  if (!f) return;
  const fcr = flockFCR(f);
  document.getElementById('flockDetailTitle').textContent = `${f.name} · ${FLOCK_TYPES[f.type] || f.type}`;
  document.getElementById('flockDetailSummary').innerHTML = `
    <p>${escapeHtml(branchLabel(f.branch))} · placed ${escapeHtml(f.placedDate || '')} · ${flockAgeDays(f)} days · ${escapeHtml(f.status)}</p>
    <div class="inv-totals">
      <div><span>Placed</span><strong>${(Number(f.birdsPlaced) || 0).toLocaleString()}</strong></div>
      <div><span>Alive</span><strong>${(Number(f.alive) || 0).toLocaleString()}</strong></div>
      <div><span>Deaths & culls</span><strong>${(Number(f.deaths) || 0).toLocaleString()} (${flockMortality(f).toFixed(1)}%)</strong></div>
      <div><span>Out</span><strong>${(Number(f.birdsOut) || 0).toLocaleString()}${f.outKg ? ` · ${prodQty(f.outKg)} kg` : ''}</strong></div>
      <div><span>Feed</span><strong>${prodQty(f.feedKg || 0)} kg${fcr !== null ? ` · FCR ${fcr.toFixed(2)}` : ''}</strong></div>
      ${f.type === 'layer' ? `<div><span>Eggs</span><strong>${(Number(f.eggsGood) || 0).toLocaleString()} good · ${(Number(f.eggsBroken) || 0).toLocaleString()} broken</strong></div>` : ''}
      <div><span>Chicks cost</span><strong>${moneyText(Number(f.chickCost) || 0)}</strong></div>
      <div><span>Feed & medicine cost</span><strong>${moneyText(Number(f.inputCost) || 0)}</strong></div>
      <div><span>Still on the flock</span><strong>${moneyText(Number(f.costOpen) || 0)}</strong></div>
    </div>`;
  const body = document.getElementById('flockLogBody');
  body.innerHTML = '<tr><td class="inv-empty" colspan="5">Loading...</td></tr>';
  document.getElementById('flockDetailModal').style.display = 'flex';
  try {
    const snap = await db.collection('flockLogs').where('tenantId', '==', currentTenantId()).where('flockId', '==', id).get();
    const logs = snap.docs.map(d => Object.assign({ id: d.id }, d.data()))
      .sort((a, b) => String(b.day).localeCompare(String(a.day)) || (prodDate(b.date) || 0) - (prodDate(a.date) || 0));
    body.innerHTML = logs.length ? logs.map(l => {
      const what = l.type === 'out'
        ? `${l.birds} birds out (${escapeHtml({ sold: 'sold live', slaughtered: 'slaughtered', other: 'other' }[l.outKind] || l.outKind)})${l.kg ? `, ${prodQty(l.kg)} kg` : ''}${l.productQty ? ` → ${prodQty(l.productQty)} ${escapeHtml(l.productName)}` : ''}`
        : [l.deaths ? `${l.deaths} died` : '', l.culls ? `${l.culls} culled` : '',
           (l.materials || []).map(m => `${prodQty(m.qty)} ${m.unit} ${m.name}`).join(', '),
           l.eggsGood ? `${l.eggsGood} eggs${l.layingPct !== null && l.layingPct !== undefined ? ` (${l.layingPct}%)` : ''}` : '', l.eggsBroken ? `${l.eggsBroken} broken` : '',
           l.weightG ? `weight ${l.weightG} g` : ''].filter(Boolean).map(escapeHtml).join(' · ');
      const voided = l.status === 'Voided';
      return `<tr${voided ? ' class="hr-left"' : ''}>
        <td>${escapeHtml(l.day || '')}<small>${escapeHtml(l.by || '')}</small></td>
        <td>${what}${l.notes ? `<small>${escapeHtml(l.notes)}</small>` : ''}${voided ? `<small class="money-out">Voided: ${escapeHtml(l.voidReason || '')}</small>` : ''}</td>
        <td class="inv-num">${moneyText(l.type === 'out' ? l.outCost || 0 : l.inputCost || 0)}</td>
        <td class="no-print">${voided ? '' : `<button type="button" class="sa-btn" onclick="voidFlockLog('${escapeHtml(l.id)}')">Void</button>`}</td>
      </tr>`;
    }).join('') : '<tr><td class="inv-empty" colspan="4">No records yet.</td></tr>';
    viewingFlock.logs = logs;
  } catch (error) {
    body.innerHTML = `<tr><td class="inv-empty" colspan="4">Could not load: ${escapeHtml(error.message)}</td></tr>`;
  }
}

// A record entered by mistake: everything it changed goes back
async function voidFlockLog(logId) {
  const f = viewingFlock;
  const l = f && (f.logs || []).find(x => x.id === logId);
  if (!l || l.status === 'Voided') return;
  if (!navigator.onLine) return alert("Voiding a record needs an internet connection, so it can't be voided twice.");
  const reason = prompt(`Void this record from ${l.day}?\n\nThe birds, feed, medicine${l.type === 'out' || l.eggQty ? ' and the products it added to stock' : ''} go back to how they were.\n\nReason:`, 'Entered by mistake');
  if (reason === null) return;
  const inc = firebase.firestore.FieldValue.increment;
  const stamp = () => ({ date: firebase.firestore.Timestamp.now(), user: loggedInUser || 'Admin', tenantId: currentTenantId() });
  try {
    const logRef = db.collection('flockLogs').doc(logId);
    const flockRef = db.collection('flocks').doc(l.flockId);
    await db.runTransaction(async tx => {
      const fresh = await tx.get(logRef);
      if (!fresh.exists || fresh.data().status === 'Voided') throw new Error('This record has already been voided.');
      tx.update(logRef, { status: 'Voided', voidReason: reason.trim(), voidedBy: loggedInUser, voidedAt: firebase.firestore.FieldValue.serverTimestamp() });
      if (l.type === 'out') {
        const back = { alive: inc(l.birds), birdsOut: inc(-l.birds), costOpen: inc(l.outCost || 0), outKg: inc(-(l.kg || 0)) };
        if (l.closedFlock) back.status = 'Active';
        tx.update(flockRef, back);
        if (l.productQty > 0) {
          tx.update(db.collection('products').doc(l.productSku), { stock: inc(-l.productQty) });
          tx.set(db.collection('stockLog').doc(), Object.assign({ type: `Voided: from flock ${l.flockName}`, sku: l.productSku, itemName: l.productName, change: -l.productQty, branch: l.branch }, stamp()));
        }
      } else {
        const lost = (l.deaths || 0) + (l.culls || 0);
        const back = { alive: inc(lost), deaths: inc(-lost), inputCost: inc(-(l.inputCost || 0)), costOpen: inc(-(l.toFlock || 0)), feedKg: inc(-(l.feedKg || 0)) };
        if (l.eggsGood || l.eggsBroken) { back.eggsGood = inc(-(l.eggsGood || 0)); back.eggsBroken = inc(-(l.eggsBroken || 0)); }
        tx.update(flockRef, back);
        (l.materials || []).forEach(m => {
          tx.update(db.collection('materials').doc(m.materialId), { stock: inc(m.qty) });
          tx.set(db.collection('materialLog').doc(), Object.assign({ materialId: m.materialId, name: m.name, unit: m.unit, branch: l.branch, type: `Voided: flock ${l.flockName}`, change: cleanQty(m.qty), unitCost: m.unitCost || 0, ref: l.day }, stamp()));
        });
        if (l.eggQty > 0) {
          tx.update(db.collection('products').doc(l.eggProductSku), { stock: inc(-l.eggQty) });
          tx.set(db.collection('stockLog').doc(), Object.assign({ type: `Voided: eggs from flock ${l.flockName}`, sku: l.eggProductSku, itemName: f.eggProductName || '', change: -l.eggQty, branch: l.branch }, stamp()));
        }
      }
    });
    await loadProduction();
    const again = prodFlocks.find(x => x.id === l.flockId);
    if (again) openFlockDetails(again.id);
  } catch (error) {
    alert("Not voided: " + error.message);
  }
}
