// Firebase for the Netlify functions, from the service account in Netlify's environment variables:
//   FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY   (Firebase → Project settings → Service accounts)
//   FIREBASE_PROJECT_ID                              optional, default steadycore-pos

import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

export const FIREBASE_SETTINGS = ['FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY'];

// Settings pasted with the quotation marks from the key file still work
function unquote(value) {
  const v = String(value).trim();
  return /^".*"$/s.test(v) ? v.slice(1, -1) : v;
}

function app(env) {
  if (!getApps().length) {
    initializeApp({
      credential: cert({
        projectId: env.FIREBASE_PROJECT_ID || 'steadycore-pos',
        clientEmail: unquote(env.FIREBASE_CLIENT_EMAIL),
        privateKey: unquote(env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, '\n') // Netlify keeps the line breaks as \n
      })
    });
  }
  return getApps()[0];
}

export const firestore = env => getFirestore(app(env));
export const adminAuth = env => getAuth(app(env));
