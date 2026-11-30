// Firestore-backed sync for Restock.
// The config below is NOT secret for a web app; it only identifies the project.
// Access is controlled by Firestore security rules + the household code.
import { initializeApp } from "firebase/app";
import { getAuth, signInAnonymously } from "firebase/auth";
import { getFirestore } from "firebase/firestore";

// Baked-in project config (lowest priority; window/localStorage override it).
const DEFAULT_CONFIG = {
  apiKey: "AIzaSyCZr3jmPs_5qH6ijUdClhYpuG_HLObUNTs",
  authDomain: "restock-44049.firebaseapp.com",
  projectId: "restock-44049",
  storageBucket: "restock-44049.firebasestorage.app",
  messagingSenderId: "219007102255",
  appId: "1:219007102255:web:399c10ee8fed2c9632c5da",
};

const CFG_KEY = "restock:fb";

function readConfig() {
  if (typeof window !== "undefined") {
    if (window.RESTOCK_FB && window.RESTOCK_FB.apiKey) return window.RESTOCK_FB;
    try {
      const raw = localStorage.getItem(CFG_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
  }
  return DEFAULT_CONFIG;
}

const cfg = readConfig();
export const hasConfig = !!(cfg && cfg.apiKey && cfg.projectId);

let app = null, auth = null, db = null;
if (hasConfig) {
  try {
    app = initializeApp(cfg);
    auth = getAuth(app);
    db = getFirestore(app);
  } catch (e) {
    console.error("Firebase init failed", e);
  }
}
export { db, auth };

// Sign in anonymously so security rules can require an auth token.
// Hardened: if a cached anonymous account was cleaned up (Firebase deletes
// idle anonymous accounts after 30 days), force a token refresh once per
// session and fall back to a fresh sign-in instead of erroring out.
let validated = false;
export async function ensureAuth() {
  if (!auth) throw new Error("no auth");
  if (auth.currentUser) {
    if (validated) return auth.currentUser;
    try {
      await auth.currentUser.getIdToken(true); // throws if the account is gone
      validated = true;
      return auth.currentUser;
    } catch (e) {
      // stale/deleted cached account — fall through to a fresh sign-in
    }
  }
  const cred = await signInAnonymously(auth);
  validated = true;
  return cred.user;
}

// Pull config fields out of the snippet Firebase shows in the console
// (used only if someone overrides via the setup screen).
export function parseConfig(text) {
  const grab = (k) => {
    const m = text.match(new RegExp(k + '\\s*:\\s*["\'`]([^"\'`]+)["\'`]'));
    return m ? m[1] : "";
  };
  const out = {
    apiKey: grab("apiKey"),
    authDomain: grab("authDomain"),
    projectId: grab("projectId"),
    storageBucket: grab("storageBucket"),
    messagingSenderId: grab("messagingSenderId"),
    appId: grab("appId"),
  };
  Object.keys(out).forEach((k) => !out[k] && delete out[k]);
  return out;
}

export function saveConfig(obj) {
  try {
    localStorage.setItem(CFG_KEY, JSON.stringify(obj));
  } catch (e) {}
}
