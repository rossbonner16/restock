import React, { useState, useEffect, useMemo, useRef } from "react";
import { doc, getDoc, setDoc, onSnapshot } from "firebase/firestore";
import { db, hasConfig, ensureAuth, parseConfig, saveConfig } from "./firebaseClient";

// ----------------------------------------------------------------------------
// Restock — a household meal + grocery planner
// Plan meals, track which store each item comes from, get a ready-made list.
// Data lives in Firestore, keyed by a "household code" both phones share, so
// everyone in the household sees and edits one live-synced list. A copy is
// cached on the device so it opens instantly and survives a dropped signal.
// ----------------------------------------------------------------------------

const HH_KEY = "restock:household"; // this device's last household code
const cacheKey = (code) => "restock:cache:" + code;

const uid = () => Math.random().toString(36).slice(2, 9);

// Curated chip colors; each store gets a stable color from its name.
const STORE_COLORS = ["#2F5D3F", "#C97E1C", "#9C3B57", "#2E5E78", "#6A4C8C", "#B5532E"];
function storeColor(name) {
  if (!name || name === "Other") return "#8A9384";
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return STORE_COLORS[h % STORE_COLORS.length];
}

function makeSeed() {
  const m = (name, ings) => ({
    id: uid(),
    name,
    ingredients: ings.map(([n, q, s]) => ({ id: uid(), name: n, qty: q, store: s })),
  });
  const meal1 = m("Taco night", [
    ["Ground beef", "1 lb", "Market Basket"],
    ["Tortillas", "1 pack", "Market Basket"],
    ["Cheddar", "8 oz", "Market Basket"],
    ["Salsa", "1 jar", "Trader Joe's"],
  ]);
  const meal2 = m("Spaghetti", [
    ["Spaghetti", "1 box", "Market Basket"],
    ["Marinara", "1 jar", "Market Basket"],
    ["Parmesan", "4 oz", "Trader Joe's"],
  ]);
  const meal3 = m("Sheet-pan chicken & veg", [
    ["Chicken thighs", "2 lb", "Costco"],
    ["Broccoli", "2 heads", "Market Basket"],
    ["Potatoes", "2 lb", "Market Basket"],
  ]);
  return {
    meals: [meal1, meal2, meal3],
    staples: [
      { id: uid(), name: "Milk", qty: "1 gal", store: "Market Basket" },
      { id: uid(), name: "Eggs", qty: "1 dozen", store: "Market Basket" },
      { id: uid(), name: "Coffee", qty: "1 bag", store: "Trader Joe's" },
      { id: uid(), name: "Bananas", qty: "1 bunch", store: "Market Basket" },
    ],
    plan: { [meal1.id]: 1, [meal2.id]: 1 },
    checked: {},
    stores: ["Market Basket", "Trader Joe's", "Costco"],
    history: [
      {
        id: uid(),
        date: isoDaysAgo(6),
        store: "Costco",
        items: [
          { name: "Rotisserie chicken", qty: "1" },
          { name: "Bananas", qty: "1 bunch" },
          { name: "Olive oil", qty: "2 L" },
          { name: "Eggs", qty: "24" },
        ],
      },
      {
        id: uid(),
        date: isoDaysAgo(2),
        store: "Market Basket",
        items: [
          { name: "Milk", qty: "1 gal" },
          { name: "Bread", qty: "1" },
          { name: "Ground beef", qty: "1 lb" },
        ],
      },
    ],
  };
}

// local YYYY-MM-DD for today, or N days ago
function isoDaysAgo(n = 0) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

// "2026-11-23" -> "Nov 23" (or "Nov 23, 2025" if a prior year)
function fmtDay(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  const opts = { month: "short", day: "numeric" };
  if (y !== new Date().getFullYear()) opts.year = "numeric";
  return dt.toLocaleDateString(undefined, opts);
}

// Ensure older saved data has a stores list (derived from items if missing).
function migrate(data) {
  if (!Array.isArray(data.stores)) {
    const seen = [];
    const add = (s) => {
      const v = (s || "").trim();
      if (v && !seen.some((x) => x.toLowerCase() === v.toLowerCase())) seen.push(v);
    };
    data.staples.forEach((it) => add(it.store));
    data.meals.forEach((mealItem) => mealItem.ingredients.forEach((i) => add(i.store)));
    data.stores = seen;
  }
  if (!Array.isArray(data.history)) data.history = [];
  // Resolved product photos, keyed by item name (see resolveProductImage).
  // Older documents predate this, so give them an empty cache.
  if (!data.images || typeof data.images !== "object" || Array.isArray(data.images)) data.images = {};
  return data;
}

// ---- shopping list builder ------------------------------------------------
function buildList(data, storeOrder = []) {
  const lines = {};
  const add = (name, qty, store) => {
    const nm = (name || "").trim();
    if (!nm) return;
    const s = (store || "").trim() || "Other";
    const key = nm.toLowerCase() + "@@" + s.toLowerCase();
    if (!lines[key]) lines[key] = { key, name: nm, store: s, qtys: [], count: 0 };
    if (qty && qty.trim()) lines[key].qtys.push(qty.trim());
    lines[key].count++;
  };
  data.staples.forEach((it) => add(it.name, it.qty, it.store));
  data.meals.forEach((mealItem) => {
    const c = data.plan[mealItem.id] || 0;
    for (let i = 0; i < c; i++)
      mealItem.ingredients.forEach((ing) => add(ing.name, ing.qty, ing.store));
  });
  (data.extras || []).forEach((e) => add(e.name, e.qty, e.store));

  const byStore = {};
  Object.values(lines).forEach((l) => {
    (byStore[l.store] = byStore[l.store] || []).push(l);
  });
  // section order: follow the managed store order, then any extras, "Other" last
  const idx = (s) => {
    const i = storeOrder.findIndex((x) => x.toLowerCase() === s.toLowerCase());
    return i === -1 ? 9999 : i;
  };
  const order = Object.keys(byStore).sort((a, b) => {
    if (a === "Other") return 1;
    if (b === "Other") return -1;
    const d = idx(a) - idx(b);
    return d !== 0 ? d : a.localeCompare(b);
  });
  order.forEach((s) => byStore[s].sort((a, b) => a.name.localeCompare(b.name)));
  return { byStore, order, total: Object.keys(lines).length };
}

function qtyLabel(line) {
  if (line.qtys.length === 0) return line.count > 1 ? `\u00d7${line.count}` : "";
  const uniq = [...new Set(line.qtys)];
  if (uniq.length === 1) return line.count > 1 ? `${uniq[0]} \u00d7${line.count}` : uniq[0];
  return line.qtys.join(" + ");
}

// ---- swipe candidates ------------------------------------------------------
// Things the household has bought/cooked before that aren't already on the
// current list. Ranked by how often they've been bought (history), then recency.
function buildCandidates(data, listNames) {
  const tally = {}; // key -> { name, stores:{}, count, last }
  const bump = (name, store, date, weight) => {
    const nm = (name || "").trim();
    if (!nm) return;
    const k = nm.toLowerCase();
    if (!tally[k]) tally[k] = { name: nm, stores: {}, count: 0, last: "" };
    tally[k].count += weight;
    const s = (store || "").trim();
    if (s) tally[k].stores[s] = (tally[k].stores[s] || 0) + 1;
    if (date && date > tally[k].last) tally[k].last = date;
  };
  (data.history || []).forEach((h) =>
    (h.items || []).forEach((it) => bump(it.name, h.store, h.date, 1))
  );
  // meal ingredients are candidates too, but don't inflate the "bought N times" count
  (data.meals || []).forEach((m) =>
    m.ingredients.forEach((it) => bump(it.name, it.store, "", 0))
  );

  return Object.values(tally)
    .filter((c) => !listNames.has(c.name.toLowerCase()))
    .map((c) => {
      let store = "", n = -1;
      for (const s in c.stores) if (c.stores[s] > n) { n = c.stores[s]; store = s; }
      return { name: c.name, store, count: c.count, last: c.last };
    })
    .sort((a, b) => b.count - a.count || (a.last < b.last ? 1 : a.last > b.last ? -1 : a.name.localeCompare(b.name)));
}

// ---- product photos -------------------------------------------------------
// Swipe cards show a photo of the product. Lookups are slow, flaky and
// sometimes fruitless, so the whole thing is arranged around never making the
// deck wait: the card paints a designed tile straight away, a photo fades in
// later if one turns up, and the answer is remembered in the household document
// (data.images) so each item is only ever looked up once, on one device, for
// everybody.
const IMG_KEY = (name) => (name || "").trim().toLowerCase();
const IMG_TTL = 1000 * 60 * 60 * 24 * 30; // forget a "no photo" answer after a month
const IMG_TIMEOUT = 8000;                 // give up on a slow lookup
const IMG_CONCURRENCY = 2;                // be gentle with a free API
const IMG_GAP = 300;                      // ms between the start of two lookups

// A cached entry is {url: string|null, ts: number}; url null means "looked, found
// nothing". Anything older than IMG_TTL (and any entry from an older format) is
// worth asking about again.
function imageCacheHit(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.ts !== "number") return null;
  if (entry.url === null) return Date.now() - entry.ts < IMG_TTL ? entry : null;
  return typeof entry.url === "string" && entry.url ? entry : null;
}

// --- the provider ----------------------------------------------------------
// THE ONLY PLACE THAT KNOWS WHERE PHOTOS COME FROM. To move to another source
// (e.g. a grocer's own product pages) replace this one function: take a name,
// return a URL string, or null for "nothing matches". Throw to signal a
// network/service failure, which is not cached and is retried another time.
// Open Food Facts: free, no key, permissive CORS, good on packaged goods and
// thin on loose produce.
async function lookupOpenFoodFacts(name, signal) {
  const url =
    "https://world.openfoodfacts.org/cgi/search.pl?search_terms=" +
    encodeURIComponent(name) +
    "&json=1&page_size=1&fields=product_name,image_front_small_url,image_front_url";
  const res = await fetch(url, { signal, headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error("product search HTTP " + res.status);
  const body = await res.json();
  const hit = body && Array.isArray(body.products) ? body.products[0] : null;
  const img = hit && (hit.image_front_small_url || hit.image_front_url);
  return typeof img === "string" && /^https:\/\//.test(img) ? img : null;
}

const IMG_PROVIDER = lookupOpenFoodFacts;

// --- the app's entry point -------------------------------------------------
// Resolve one item name to a photo. Never throws, never hangs for long.
//   {url: "https://..."} a photo
//   {url: null}          asked, nothing to show (cache it, use the fallback)
//   null                 the lookup itself failed; ask again some other time
async function resolveProductImage(name) {
  const q = (name || "").trim();
  if (!q || typeof fetch !== "function") return null;
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = setTimeout(() => { try { ctl && ctl.abort(); } catch (e) {} }, IMG_TIMEOUT);
  try {
    const url = await IMG_PROVIDER(q, ctl ? ctl.signal : undefined);
    return { url: url || null };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Small queue so opening the deck trickles requests out instead of firing a
// dozen at once. Resolves with whatever resolveProductImage returns.
const imgQueue = { waiting: [], active: 0, last: 0 };
const imgFailed = {}; // name -> when the lookup last failed, this session only
const IMG_RETRY = 1000 * 60 * 5; // don't hammer a provider that is having a bad day
function queueProductImage(name) {
  const k = IMG_KEY(name);
  if (imgFailed[k] && Date.now() - imgFailed[k] < IMG_RETRY) return Promise.resolve(null);
  return new Promise((resolve) => {
    imgQueue.waiting.push({ name, resolve });
    pumpImageQueue();
  });
}
function pumpImageQueue() {
  if (imgQueue.active >= IMG_CONCURRENCY || imgQueue.waiting.length === 0) return;
  const wait = Math.max(0, imgQueue.last + IMG_GAP - Date.now());
  if (wait > 0) {
    if (!imgQueue.timer) {
      imgQueue.timer = setTimeout(() => { imgQueue.timer = null; pumpImageQueue(); }, wait);
    }
    return;
  }
  const job = imgQueue.waiting.shift();
  imgQueue.active++;
  imgQueue.last = Date.now();
  resolveProductImage(job.name).then(
    (r) => {
      imgQueue.active--;
      if (r) delete imgFailed[IMG_KEY(job.name)];
      else imgFailed[IMG_KEY(job.name)] = Date.now();
      job.resolve(r);
      pumpImageQueue();
    },
    () => {
      imgQueue.active--;
      imgFailed[IMG_KEY(job.name)] = Date.now();
      job.resolve(null);
      pumpImageQueue();
    }
  );
  pumpImageQueue();
}

// ---- import parser --------------------------------------------------------
// Turns pasted order history / receipt text into candidate {name, qty} items.
const titleCase = (s) =>
  s.toLowerCase().replace(/\b([a-z])/g, (m, c) => c.toUpperCase());

function parseOrders(raw) {
  const skip =
    /^(sub\s?total|subtotal|tax|total|order\b|date\b|qty\b|quantity|payment|member|membership|warehouse|thank you|balance|amount due|shipping|delivery|tracking|gross|net sales|change|cash|debit|credit|visa|mastercard|items sold|x{3,})/i;
  const out = [];
  for (let line of raw.split(/\r?\n/)) {
    let t = line.trim();
    if (!t || skip.test(t)) continue;

    // capture a quantity if the line states one
    let qty = "";
    const qm =
      t.match(/(?:qty[:\s]*|x\s*)(\d{1,3})\b/i) || t.match(/^(\d{1,3})\s*[x×]\s+/i);
    if (qm) qty = qm[1];

    // strip prices, qty markers, long SKUs, leading list numbers
    t = t
      .replace(/[-+]?\$\s?\d[\d,]*\.?\d{0,2}/g, " ")
      .replace(/qty[:\s]*\d{1,3}/gi, " ")
      .replace(/\b\d{1,3}\s*[x×]\b/gi, " ")
      .replace(/\b\d{5,}\b/g, " ")
      .replace(/^\s*\d{1,3}[.)]\s*/, "")
      .replace(/[|]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .replace(/[\s\-–—|]+$/g, "")
      .replace(/\s+[\d.]+$/g, "")
      .trim();

    if (t.length < 2 || !/[a-zA-Z]/.test(t)) continue;
    out.push({ name: t, qty });
  }
  // dedupe by lowercased name, keep first qty seen
  const seen = {};
  const deduped = [];
  for (const it of out) {
    const k = it.name.toLowerCase();
    if (seen[k]) {
      if (!seen[k].qty && it.qty) seen[k].qty = it.qty;
      continue;
    }
    seen[k] = it;
    deduped.push(it);
  }
  return deduped;
}

// ---- icons ----------------------------------------------------------------
const Icon = ({ name, size = 22 }) => {
  const p = { fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round" };
  const paths = {
    plan: <><rect x="3" y="4.5" width="18" height="16" rx="2.5" {...p} /><path d="M3 9h18M8 2.5v4M16 2.5v4M8 13h2M8 17h6" {...p} /></>,
    meals: <><path d="M5 3v18M5 12c2 0 3-1 3-4V3M19 3c-2 0-4 2-4 5s2 4 2 4v9" {...p} /></>,
    staples: <><path d="M4 8h16l-1.4 11a2 2 0 0 1-2 1.8H7.4a2 2 0 0 1-2-1.8L4 8Z" {...p} /><path d="M8.5 8 12 3l3.5 5M9.5 12v5M14.5 12v5" {...p} /></>,
    list: <><path d="M7 3h8l4 4v14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" {...p} /><path d="M14 3v4h4M9 12l1.5 1.5L13 11M9 17h6" {...p} /></>,
    history: <><path d="M3 12a9 9 0 1 0 3-6.7M3 4v3.5h3.5" {...p} /><path d="M12 7.5V12l3 2" {...p} /></>,
    swipe: <><rect x="5" y="4" width="14" height="16" rx="2.5" transform="rotate(-6 12 12)" {...p} /><path d="M9.5 12.5l1.8 1.8 3.2-3.6" {...p} /></>,
    stores: <><path d="M4 8h16l-1.4 11a2 2 0 0 1-2 1.8H7.4a2 2 0 0 1-2-1.8L4 8Z" {...p} /><path d="M8.4 8 12 3l3.6 5" {...p} /></>,
    menu: <><path d="M4 7h16M4 12h16M4 17h16" {...p} /></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24">{paths[name]}</svg>;
};

// Setup and management sections. These live in the header menu; the bottom nav
// is kept for the shopping flow itself (Swipe, List, History).
const MENU_TABS = [
  ["plan", "Plan", "Pick this week's meals"],
  ["meals", "Meals", "Your dishes and what's in them"],
  ["staples", "Staples", "Always on the list"],
];
const NAV_TABS = [["swipe", "Swipe"], ["list", "List"], ["history", "History"]];

// ===========================================================================
export default function Restock() {
  const [household, setHousehold] = useState(() => {
    try { return localStorage.getItem(HH_KEY) || null; } catch (e) { return null; }
  });
  const [data, setData] = useState(null);
  const [ready, setReady] = useState(false);
  const [offline, setOffline] = useState(false);
  const [tab, setTab] = useState("swipe"); // Swipe is the front door
  const [openMeal, setOpenMeal] = useState(null);
  const [toast, setToast] = useState("");
  const [importCfg, setImportCfg] = useState(null); // {dest:'staples'|'meal'} or null
  const [storesOpen, setStoresOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuBtn = useRef(null);
  const menuFirst = useRef(null);
  const saveTimer = useRef(null);
  const lastWritten = useRef(null); // JSON we last saved, to ignore our own echo

  const joinHousehold = (code) => {
    const c = (code || "").trim().toLowerCase();
    if (!c) return;
    try { localStorage.setItem(HH_KEY, c); } catch (e) {}
    setData(null);
    setReady(false);
    setHousehold(c);
  };
  const switchHousehold = () => {
    try { localStorage.removeItem(HH_KEY); } catch (e) {}
    setData(null);
    setReady(false);
    setHousehold(null);
    setStoresOpen(false);
    setMenuOpen(false);
  };

  // load font
  useEffect(() => {
    const l = document.createElement("link");
    l.rel = "stylesheet";
    l.href =
      "https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,700&family=Inter:wght@400;500;600&display=swap";
    document.head.appendChild(l);
  }, []);

  // Netlify injects a fixed "Powered by Netlify" badge (iframe#nl-badge-frame)
  // at a near-maximum z-index, which lands on top of the bottom nav and hides
  // the right-hand tabs. Measure it and lift the nav clear of it. If the badge
  // is ever switched off in Netlify's project settings the lift returns to
  // zero on its own, so this costs no screen space when there is no badge.
  useEffect(() => {
    const apply = () => {
      const b = document.getElementById("nl-badge-frame");
      const h = b ? Math.ceil(b.getBoundingClientRect().height) : 0;
      document.documentElement.style.setProperty("--badge-lift", h ? h + 4 + "px" : "0px");
    };
    apply();
    const iv = setInterval(apply, 500); // the badge iframe is injected after load
    const stop = setTimeout(() => clearInterval(iv), 6000);
    window.addEventListener("resize", apply);
    return () => {
      clearInterval(iv);
      clearTimeout(stop);
      window.removeEventListener("resize", apply);
    };
  }, []);

  // Header menu: Escape closes it and hands focus back to the button; opening
  // it moves focus to the first entry so it is keyboard- and screen-reader
  // navigable. Tapping outside is handled by the scrim under the panel.
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e) => {
      if (e.key === "Escape" || e.key === "Esc") {
        setMenuOpen(false);
        if (menuBtn.current) menuBtn.current.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    const t = setTimeout(() => { if (menuFirst.current) menuFirst.current.focus(); }, 0);
    return () => {
      window.removeEventListener("keydown", onKey);
      clearTimeout(t);
    };
  }, [menuOpen]);

  // load + live-sync this household from Firestore
  useEffect(() => {
    if (!household || !db) return;
    let unsub = null;
    let cancelled = false;

    // instant paint from the device cache while the network call runs
    try {
      const cached = localStorage.getItem(cacheKey(household));
      if (cached) {
        const d = migrate(JSON.parse(cached));
        lastWritten.current = JSON.stringify(d);
        setData(d);
        setReady(true);
      }
    } catch (e) {}

    (async () => {
      const ref = doc(db, "households", household);
      try {
        await ensureAuth();
        const snap = await getDoc(ref);
        if (cancelled) return;
        if (snap.exists() && snap.data().data) {
          const d = migrate(snap.data().data);
          lastWritten.current = JSON.stringify(d);
          setData(d);
        } else {
          const d = migrate(makeSeed());
          lastWritten.current = JSON.stringify(d);
          await setDoc(ref, { data: d, updated: Date.now() });
          setData(d);
        }
        setReady(true);
        setOffline(false);
        // live updates from other devices
        unsub = onSnapshot(
          ref,
          (s) => {
            const incoming = s.data() && s.data().data;
            if (!incoming) return;
            const str = JSON.stringify(incoming);
            if (str === lastWritten.current) return; // our own write echoing back
            lastWritten.current = str;
            setData(migrate(incoming));
          },
          () => setOffline(true)
        );
      } catch (e) {
        // offline or blocked: fall back to cache, keep app usable
        if (!cancelled) {
          setOffline(true);
          if (!ready) {
            setData((prev) => prev || migrate(makeSeed()));
            setReady(true);
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      if (unsub) unsub();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [household]);

  // save (debounced) to Firestore + device cache
  useEffect(() => {
    if (!ready || !data || !household) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      const payload = JSON.stringify(data);
      lastWritten.current = payload;
      try { localStorage.setItem(cacheKey(household), payload); } catch (e) {}
      if (!db) return;
      try {
        await ensureAuth();
        await setDoc(doc(db, "households", household), { data, updated: Date.now() });
        setOffline(false);
      } catch (e) {
        setOffline(true);
      }
    }, 500);
    return () => clearTimeout(saveTimer.current);
  }, [data, ready, household]);

  const update = (fn) =>
    setData((prev) => {
      const next = structuredClone(prev);
      fn(next);
      return next;
    });

  const flash = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(""), 1800);
  };

  // Canonical, ordered store list = managed list + any stray names still on items.
  const stores = useMemo(() => {
    if (!data) return [];
    const list = [...(data.stores || [])];
    const lower = new Set(list.map((s) => s.toLowerCase()));
    const addStray = (s) => {
      const v = (s || "").trim();
      if (v && !lower.has(v.toLowerCase())) {
        lower.add(v.toLowerCase());
        list.push(v);
      }
    };
    data.meals.forEach((m) => m.ingredients.forEach((i) => addStray(i.store)));
    data.staples.forEach((i) => addStray(i.store));
    return list;
  }, [data]);

  // Add a typed store to the managed list (called on blur of a store field).
  const formalizeStore = (name) => {
    const v = (name || "").trim();
    if (!v) return;
    update((d) => {
      if (!d.stores) d.stores = [];
      if (!d.stores.some((s) => s.toLowerCase() === v.toLowerCase())) d.stores.push(v);
    });
  };

  if (!hasConfig) return <SetupScreen />;
  if (!household) return <JoinScreen onJoin={joinHousehold} />;

  if (!data)
    return (
      <div className="larder">
        <style>{CSS}</style>
        <div className="loading">Setting the table…</div>
      </div>
    );

  const plannedCount = Object.values(data.plan).reduce((a, b) => a + (b || 0), 0);
  // The menu button names the section you are in, so you always know where you
  // landed once Plan/Meals/Staples left the bottom nav.
  const inMenu = MENU_TABS.filter((t) => t[0] === tab)[0];
  const menuLabel = inMenu ? inMenu[1] : "Menu";

  return (
    <div className="larder">
      <style>{CSS}</style>

      {offline && (
        <div className="banner">Offline. Changes are saved on this device and will sync when you reconnect.</div>
      )}

      <header className={"head" + (menuOpen ? " menu-open" : "")}>
        <div className="brand">
          <svg width="26" height="26" viewBox="0 0 24 24" aria-hidden>
            <path d="M4 8h16l-1.4 11a2 2 0 0 1-2 1.8H7.4a2 2 0 0 1-2-1.8L4 8Z" fill="#2F5D3F" />
            <path d="M8.4 8 12 3l3.6 5" fill="none" stroke="#C97E1C" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            <circle cx="9.5" cy="13" r="1.1" fill="#fff" />
            <circle cx="14.5" cy="13" r="1.1" fill="#fff" />
          </svg>
          <div>
            <div className="brand-name">Restock</div>
            <div className="brand-sub">Plan meals, fill the cart</div>
          </div>
        </div>
        <div className="menu-wrap">
          <button
            ref={menuBtn}
            className={"head-menu" + (menuOpen ? " open" : "")}
            onClick={() => setMenuOpen((v) => !v)}
            aria-haspopup="true"
            aria-expanded={menuOpen}
          >
            <Icon name="menu" size={15} />
            {menuLabel}
            <svg className={"caret" + (menuOpen ? " up" : "")} width="11" height="11" viewBox="0 0 24 24" aria-hidden>
              <path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>

          {menuOpen && (
            <>
              <div className="menu-scrim" onClick={() => setMenuOpen(false)} />
              <div className="menu-pop" role="menu" aria-label="Setup">
                {MENU_TABS.map(([id, label, hint], n) => (
                  <button
                    key={id}
                    role="menuitem"
                    ref={n === 0 ? menuFirst : null}
                    className={"menu-item" + (tab === id ? " on" : "")}
                    onClick={() => { setTab(id); setMenuOpen(false); }}
                  >
                    <Icon name={id} size={19} />
                    <span className="menu-text">{label}<em>{hint}</em></span>
                    {tab === id && <b className="menu-tick" aria-hidden>✓</b>}
                  </button>
                ))}
                <div className="menu-sep" role="separator" />
                <button
                  role="menuitem"
                  className="menu-item"
                  onClick={() => { setMenuOpen(false); setStoresOpen(true); }}
                >
                  <Icon name="stores" size={19} />
                  <span className="menu-text">Stores<em>Rename and reorder your shops</em></span>
                </button>
              </div>
            </>
          )}
        </div>
      </header>

      <main className="screen">
        {tab === "plan" && (
          <PlanView data={data} update={update} plannedCount={plannedCount} goList={() => setTab("list")} />
        )}
        {tab === "meals" && (
          <MealsView
            data={data}
            update={update}
            stores={stores}
            openMeal={openMeal}
            setOpenMeal={setOpenMeal}
            openImport={() => setImportCfg({ dest: "meal" })}
            formalizeStore={formalizeStore}
          />
        )}
        {tab === "staples" && (
          <StaplesView
            data={data}
            update={update}
            stores={stores}
            openImport={() => setImportCfg({ dest: "staples" })}
            formalizeStore={formalizeStore}
          />
        )}
        {tab === "list" && <ListView data={data} update={update} flash={flash} stores={stores} />}
        {tab === "history" && (
          <HistoryView
            data={data}
            update={update}
            flash={flash}
            openImport={() => setImportCfg({ dest: "history" })}
          />
        )}
        {tab === "swipe" && (
          <SwipeView data={data} update={update} flash={flash} stores={stores} goImport={() => { setImportCfg({ dest: "history" }); }} />
        )}
      </main>

      <nav className="nav">
        {NAV_TABS.map(([id, label]) => (
          <button
            key={id}
            className={"navbtn" + (tab === id ? " on" : "")}
            onClick={() => setTab(id)}
          >
            <Icon name={id} />
            <span>{label}</span>
            {id === "list" && plannedCount > 0 && <em className="dot" />}
          </button>
        ))}
      </nav>

      {toast && <div className="toast">{toast}</div>}

      {importCfg && (
        <ImportModal
          cfg={importCfg}
          stores={stores}
          onClose={() => setImportCfg(null)}
          onCommit={(items, dest, store, mealName, date) => {
            update((d) => {
              if (!d.stores) d.stores = [];
              if (store && store !== "Other" && !d.stores.some((s) => s.toLowerCase() === store.toLowerCase()))
                d.stores.push(store);
              if (dest === "meal") {
                d.meals.push({
                  id: uid(),
                  name: mealName || "Imported order",
                  ingredients: items.map((it) => ({ id: uid(), name: it.name, qty: it.qty, store })),
                });
              } else if (dest === "history") {
                if (!d.history) d.history = [];
                d.history.push({
                  id: uid(),
                  date: date || isoDaysAgo(0),
                  store,
                  items: items.map((it) => ({ name: it.name, qty: it.qty })),
                });
              } else {
                const exists = new Set(
                  d.staples.map((s) => (s.name.toLowerCase() + "@@" + (s.store || "").toLowerCase()))
                );
                items.forEach((it) => {
                  const k = it.name.toLowerCase() + "@@" + store.toLowerCase();
                  if (!exists.has(k)) {
                    d.staples.push({ id: uid(), name: it.name, qty: it.qty, store });
                    exists.add(k);
                  }
                });
              }
            });
            flash(dest === "meal" ? "Meal created" : dest === "history" ? "Logged to history" : "Added to staples");
            setImportCfg(null);
          }}
        />
      )}

      {storesOpen && (
        <StoresModal
          data={data}
          update={update}
          stores={stores}
          household={household}
          onSwitch={switchHousehold}
          onClose={() => setStoresOpen(false)}
        />
      )}

      <datalist id="storelist">
        {stores.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
    </div>
  );
}

// ---- Plan -----------------------------------------------------------------
function PlanView({ data, update, plannedCount, goList }) {
  const setCount = (id, c) =>
    update((d) => {
      if (c <= 0) delete d.plan[id];
      else d.plan[id] = c;
    });

  return (
    <>
      <div className="screen-head">
        <h1>This week</h1>
        <p>{plannedCount === 0 ? "Tap a meal to add it." : `${plannedCount} meal${plannedCount > 1 ? "s" : ""} planned`}</p>
      </div>

      {data.meals.length === 0 && (
        <div className="empty">No meals yet. Add some on the Meals tab, then plan them here.</div>
      )}

      <div className="stack">
        {data.meals.map((m) => {
          const c = data.plan[m.id] || 0;
          return (
            <div key={m.id} className={"plan-card" + (c > 0 ? " active" : "")}>
              <div className="plan-info" onClick={() => setCount(m.id, c > 0 ? 0 : 1)}>
                <div className="plan-name">{m.name}</div>
                <div className="plan-meta">{m.ingredients.length} items</div>
              </div>
              <div className="stepper">
                <button onClick={() => setCount(m.id, c - 1)} disabled={c === 0} aria-label="less">–</button>
                <span>{c}</span>
                <button onClick={() => setCount(m.id, c + 1)} aria-label="more">+</button>
              </div>
            </div>
          );
        })}
      </div>

      <button className="cta" onClick={goList}>
        See shopping list →
      </button>
      <p className="note">Your staples are always added to the list automatically.</p>
    </>
  );
}

// ---- Meals ----------------------------------------------------------------
function MealsView({ data, update, openMeal, setOpenMeal, openImport, formalizeStore }) {
  const addMeal = () => {
    const id = uid();
    update((d) => d.meals.push({ id, name: "", ingredients: [{ id: uid(), name: "", qty: "", store: "" }] }));
    setOpenMeal(id);
  };
  const rename = (id, v) => update((d) => (d.meals.find((m) => m.id === id).name = v));
  const delMeal = (id) =>
    update((d) => {
      d.meals = d.meals.filter((m) => m.id !== id);
      delete d.plan[id];
    });
  const addIng = (id) =>
    update((d) => d.meals.find((m) => m.id === id).ingredients.push({ id: uid(), name: "", qty: "", store: "" }));
  const setIng = (mid, iid, field, v) =>
    update((d) => (d.meals.find((m) => m.id === mid).ingredients.find((i) => i.id === iid)[field] = v));
  const delIng = (mid, iid) =>
    update((d) => {
      const m = d.meals.find((x) => x.id === mid);
      m.ingredients = m.ingredients.filter((i) => i.id !== iid);
    });

  return (
    <>
      <div className="screen-head row">
        <div>
          <h1>Meals</h1>
          <p>Your go-to dishes and what goes in the cart for each.</p>
        </div>
        <button className="mini" onClick={openImport}>⤓ Import</button>
      </div>

      <div className="stack">
        {data.meals.map((m) => {
          const open = openMeal === m.id;
          return (
            <div key={m.id} className={"card meal" + (open ? " open" : "")}>
              <div className="meal-top" onClick={() => setOpenMeal(open ? null : m.id)}>
                <div>
                  <div className="meal-name">{m.name || "Untitled meal"}</div>
                  <div className="meal-stores">
                    {[...new Set(m.ingredients.map((i) => i.store).filter(Boolean))].map((s) => (
                      <span key={s} className="chip" style={{ background: storeColor(s) }}>{s}</span>
                    ))}
                    {m.ingredients.length === 0 && <span className="muted">no items</span>}
                  </div>
                </div>
                <span className={"caret" + (open ? " up" : "")}>▾</span>
              </div>

              {open && (
                <div className="meal-body">
                  <label className="field">
                    <span>Meal name</span>
                    <input value={m.name} placeholder="e.g. Stir-fry" onChange={(e) => rename(m.id, e.target.value)} />
                  </label>

                  <div className="ing-head">
                    <span>Item</span>
                    <span>Qty</span>
                    <span>Store</span>
                    <span />
                  </div>
                  {m.ingredients.map((i) => (
                    <div key={i.id} className="ing-row">
                      <input value={i.name} placeholder="Item" onChange={(e) => setIng(m.id, i.id, "name", e.target.value)} />
                      <input value={i.qty} placeholder="1" onChange={(e) => setIng(m.id, i.id, "qty", e.target.value)} />
                      <input list="storelist" value={i.store} placeholder="Store" onChange={(e) => setIng(m.id, i.id, "store", e.target.value)} onBlur={(e) => formalizeStore(e.target.value)} />
                      <button className="x" onClick={() => delIng(m.id, i.id)} aria-label="remove">×</button>
                    </div>
                  ))}
                  <button className="add-row" onClick={() => addIng(m.id)}>+ Add item</button>

                  <button className="del" onClick={() => delMeal(m.id)}>Delete meal</button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <button className="cta" onClick={addMeal}>+ New meal</button>
    </>
  );
}

// ---- Staples --------------------------------------------------------------
function StaplesView({ data, update, openImport, formalizeStore }) {
  const set = (id, field, v) => update((d) => (d.staples.find((s) => s.id === id)[field] = v));
  const add = () => update((d) => d.staples.push({ id: uid(), name: "", qty: "", store: "" }));
  const del = (id) => update((d) => (d.staples = d.staples.filter((s) => s.id !== id)));

  return (
    <>
      <div className="screen-head row">
        <div>
          <h1>Staples</h1>
          <p>Things you buy most weeks — added to every list.</p>
        </div>
        <button className="mini" onClick={openImport}>⤓ Import</button>
      </div>

      <div className="card pad">
        <div className="ing-head">
          <span>Item</span>
          <span>Qty</span>
          <span>Store</span>
          <span />
        </div>
        {data.staples.map((s) => (
          <div key={s.id} className="ing-row">
            <input value={s.name} placeholder="Item" onChange={(e) => set(s.id, "name", e.target.value)} />
            <input value={s.qty} placeholder="1" onChange={(e) => set(s.id, "qty", e.target.value)} />
            <input list="storelist" value={s.store} placeholder="Store" onChange={(e) => set(s.id, "store", e.target.value)} onBlur={(e) => formalizeStore(e.target.value)} />
            <button className="x" onClick={() => del(s.id)} aria-label="remove">×</button>
          </div>
        ))}
        {data.staples.length === 0 && <div className="empty small">No staples yet.</div>}
        <button className="add-row" onClick={add}>+ Add staple</button>
      </div>
    </>
  );
}

// ---- List -----------------------------------------------------------------
function ListView({ data, update, flash, stores }) {
  const { byStore, order, total } = useMemo(() => buildList(data, stores), [data, stores]);
  const checkedCount = useMemo(
    () => order.reduce((n, s) => n + byStore[s].filter((l) => data.checked[l.key]).length, 0),
    [byStore, order, data.checked]
  );
  const extras = data.extras || [];

  const [qName, setQName] = useState("");
  const [qQty, setQQty] = useState("");
  const [qStore, setQStore] = useState("");

  const addExtra = () => {
    const name = qName.trim();
    if (!name) return;
    const store = qStore.trim();
    update((d) => {
      if (!d.extras) d.extras = [];
      d.extras.push({ id: uid(), name, qty: qQty.trim(), store });
      if (store && !d.stores.some((s) => s.toLowerCase() === store.toLowerCase())) d.stores.push(store);
    });
    setQName("");
    setQQty("");
    setQStore("");
  };
  const removeExtra = (id) => update((d) => (d.extras = (d.extras || []).filter((e) => e.id !== id)));

  const toggle = (key) =>
    update((d) => {
      if (d.checked[key]) delete d.checked[key];
      else d.checked[key] = true;
    });
  const uncheckAll = () => update((d) => (d.checked = {}));

  const copy = () => {
    let txt = "Restock — Shopping List\n";
    order.forEach((s) => {
      txt += `\n— ${s} —\n`;
      byStore[s].forEach((l) => {
        const q = qtyLabel(l);
        txt += `[ ] ${l.name}${q ? "  " + q : ""}\n`;
      });
    });
    const done = () => flash("List copied");
    try {
      navigator.clipboard.writeText(txt).then(done, () => fallback(txt, done));
    } catch (e) {
      fallback(txt, done);
    }
  };
  const fallback = (txt, done) => {
    const ta = document.createElement("textarea");
    ta.value = txt;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    document.body.removeChild(ta);
    done();
  };

  return (
    <>
      <div className="screen-head row">
        <div>
          <h1>Shopping list</h1>
          <p>{total === 0 ? "Nothing on the list yet" : `${checkedCount}/${total} in the cart`}</p>
        </div>
        {total > 0 && (
          <div className="head-actions">
            <button className="mini" onClick={copy}>Copy</button>
            {checkedCount > 0 && <button className="mini ghost" onClick={uncheckAll}>Reset</button>}
          </div>
        )}
      </div>

      <div className="quick">
        <input
          className="q-name"
          value={qName}
          placeholder="Quick add an item…"
          onChange={(e) => setQName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && addExtra()}
        />
        <input
          className="q-qty"
          value={qQty}
          placeholder="qty"
          onChange={(e) => setQQty(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && addExtra()}
        />
        <input
          className="q-store"
          list="storelist"
          value={qStore}
          placeholder="store"
          onChange={(e) => setQStore(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && addExtra()}
        />
        <button className="q-add" onClick={addExtra} disabled={!qName.trim()} aria-label="add item">+</button>
      </div>

      {extras.length > 0 && (
        <div className="extras">
          {extras.map((e) => (
            <span key={e.id} className="ex-chip">
              {e.name}
              <button onClick={() => removeExtra(e.id)} aria-label="remove">×</button>
            </span>
          ))}
        </div>
      )}

      {total === 0 ? (
        <div className="empty">Plan a meal, add a staple, or quick-add an item above — your list shows up here.</div>
      ) : (
        <div className="receipt">
          <div className="tear" />
          <div className="receipt-inner">
            {order.map((s) => (
              <section key={s} className="store-sec">
                <div className="store-title">
                  <span className="dotc" style={{ background: storeColor(s) }} />
                  {s}
                </div>
                {byStore[s].map((l) => {
                  const on = !!data.checked[l.key];
                  const q = qtyLabel(l);
                  return (
                    <button key={l.key} className={"rline" + (on ? " got" : "")} onClick={() => toggle(l.key)}>
                      <span className="box">{on ? "✓" : ""}</span>
                      <span className="rname">{l.name}</span>
                      <span className="rqty">{q}</span>
                    </button>
                  );
                })}
              </section>
            ))}
            <div className="receipt-total">
              <span>{total} item{total > 1 ? "s" : ""}</span>
              <span>{checkedCount} done</span>
            </div>
          </div>
          <div className="tear bottom" />
        </div>
      )}
    </>
  );
}

// ---- Import ----------------------------------------------------------------
function ImportModal({ cfg, stores, onClose, onCommit }) {
  const [step, setStep] = useState("paste"); // paste | review
  const [raw, setRaw] = useState("");
  const [store, setStore] = useState(stores.find((s) => /costco/i.test(s)) || "Costco");
  const [mealName, setMealName] = useState("");
  const [tidy, setTidy] = useState(true);
  const [items, setItems] = useState([]); // {name, qty, keep}
  const [dest, setDest] = useState(cfg.dest);
  const [date, setDate] = useState(isoDaysAgo(0)); // for history logging
  const [ocr, setOcr] = useState(""); // scan status text
  const fileRef = useRef(null);

  // Load the OCR engine on demand (keeps the app file small; needs internet).
  const loadTesseract = () =>
    new Promise((resolve, reject) => {
      if (window.Tesseract) return resolve(window.Tesseract);
      const s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
      s.onload = () => resolve(window.Tesseract);
      s.onerror = () => reject(new Error("load failed"));
      document.head.appendChild(s);
    });

  const onPhoto = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = ""; // let the same photo be re-picked
    if (!file) return;
    let T;
    setOcr("Loading scanner…");
    try {
      T = await loadTesseract();
    } catch (err) {
      setOcr("Couldn't load the scanner. Check your connection, or use Copy Text on the photo and paste below.");
      return;
    }
    try {
      setOcr("Reading receipt…");
      const { data } = await T.recognize(file, "eng", {
        logger: (m) =>
          m.status === "recognizing text" && setOcr("Reading receipt… " + Math.round(m.progress * 100) + "%"),
      });
      const text = ((data && data.text) || "").trim();
      if (!text) {
        setOcr("No text found. Try a flatter, well-lit photo, or paste the text below.");
        return;
      }
      setRaw((prev) => (prev ? prev + "\n" + text : text));
      setOcr("Scanned. Check the text below, then Find items.");
    } catch (err) {
      setOcr("Couldn't read that image. Try again, or paste the text below.");
    }
  };

  const runParse = () => {
    const parsed = parseOrders(raw).map((it) => ({
      name: tidy ? titleCase(it.name) : it.name,
      qty: it.qty,
      keep: true,
    }));
    setItems(parsed);
    setStep("review");
  };

  const kept = items.filter((i) => i.keep && i.name.trim());
  const setItem = (idx, field, v) =>
    setItems((arr) => arr.map((it, i) => (i === idx ? { ...it, [field]: v } : it)));

  return (
    <div className="sheet-wrap" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grip" />
        {step === "paste" && (
          <>
            <h2>Import a receipt or order</h2>
            <p className="sheet-sub">
              Scan a receipt photo, or paste receipt/order text. Restock pulls out the items and
              drops the prices and codes.
            </p>

            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              style={{ display: "none" }}
              onChange={onPhoto}
            />
            <button className="scan-btn" onClick={() => fileRef.current && fileRef.current.click()}>
              <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden>
                <path d="M3 8V6a2 2 0 0 1 2-2h2M17 4h2a2 2 0 0 1 2 2v2M21 16v2a2 2 0 0 1-2 2h-2M7 20H5a2 2 0 0 1-2-2v-2"
                  fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                <circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
              </svg>
              Scan a receipt photo
            </button>
            {ocr && <div className="ocr-status">{ocr}</div>}

            <label className="field">
              <span>Store these came from</span>
              <input list="storelist" value={store} onChange={(e) => setStore(e.target.value)} placeholder="Costco" />
            </label>

            <textarea
              className="paste"
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
              placeholder={"Paste your order history here…\n\ne.g.\nKS ORGANIC PNT BTR   12.99\nROTISSERIE CHICKEN   4.99\nQty 2  BANANAS  1.99"}
            />

            <label className="check-line">
              <input type="checkbox" checked={tidy} onChange={(e) => setTidy(e.target.checked)} />
              <span>Tidy up ALL-CAPS names (Costco-style)</span>
            </label>

            <details className="how">
              <summary>Tips for a good scan</summary>
              <p>
                <b>Scan:</b> flat receipt, good light, fills the frame. Scanning needs internet the
                first time (it loads the reader, then caches it). Thermal receipts read imperfectly,
                so check the items on the next screen.
                <br /><br />
                <b>Sharper alternative:</b> in Photos, press and hold the receipt text, tap
                <b> Copy Text</b> (Apple Live Text), then paste below.
                <br /><br />
                <b>Online order:</b> open the store's order history, select the items, copy, paste.
              </p>
            </details>

            <div className="sheet-actions">
              <button className="ghost-btn" onClick={onClose}>Cancel</button>
              <button className="solid-btn" disabled={!raw.trim()} onClick={runParse}>Find items</button>
            </div>
          </>
        )}

        {step === "review" && (
          <>
            <h2>{kept.length} item{kept.length === 1 ? "" : "s"} found</h2>
            <p className="sheet-sub">Untick anything you don't want. Tap a name to fix it.</p>

            {items.length === 0 && (
              <div className="empty small">
                Nothing recognizable in that text. Go back and try copying just the item lines.
              </div>
            )}

            <div className="review-list">
              {items.map((it, i) => (
                <div key={i} className={"review-row" + (it.keep ? "" : " off")}>
                  <button
                    className={"tick" + (it.keep ? " on" : "")}
                    onClick={() => setItem(i, "keep", !it.keep)}
                    aria-label="keep"
                  >
                    {it.keep ? "✓" : ""}
                  </button>
                  <input value={it.name} onChange={(e) => setItem(i, "name", e.target.value)} />
                  <input className="qty-in" value={it.qty} placeholder="qty" onChange={(e) => setItem(i, "qty", e.target.value)} />
                </div>
              ))}
            </div>

            <div className="dest">
              <span className="dest-label">Add as</span>
              <div className="seg">
                <button className={dest === "history" ? "on" : ""} onClick={() => setDest("history")}>History</button>
                <button className={dest === "staples" ? "on" : ""} onClick={() => setDest("staples")}>Staples</button>
                <button className={dest === "meal" ? "on" : ""} onClick={() => setDest("meal")}>Meal</button>
              </div>
            </div>
            {dest === "meal" && (
              <label className="field">
                <span>Meal name</span>
                <input value={mealName} onChange={(e) => setMealName(e.target.value)} placeholder="e.g. Costco run" />
              </label>
            )}
            {dest === "history" && (
              <label className="field">
                <span>Date of this trip</span>
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              </label>
            )}

            <div className="sheet-actions">
              <button className="ghost-btn" onClick={() => setStep("paste")}>Back</button>
              <button
                className="solid-btn"
                disabled={kept.length === 0}
                onClick={() => onCommit(kept, dest, store.trim() || "Other", mealName.trim(), date)}
              >
                {dest === "history" ? "Log" : "Add"} {kept.length || ""}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---- Swipe (Tinder-style restock) ------------------------------------------
function SwipeView({ data, update, flash, stores, goImport }) {
  // Freeze the deck at mount so adding to the list doesn't reshuffle mid-swipe.
  const [deck] = useState(() => {
    const { byStore, order } = buildList(data, stores);
    const names = new Set();
    order.forEach((s) => byStore[s].forEach((l) => names.add(l.name.toLowerCase())));
    return buildCandidates(data, names);
  });
  const [i, setI] = useState(0);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [exit, setExit] = useState(0); // -1 skip, 1 add, during exit animation
  const startX = useRef(0);
  const busy = useRef(false);

  const current = deck[i];
  const behind = deck[i + 1];
  const added = useRef(0);

  // Photos. Only the cards about to be seen are looked up, one or two requests
  // at a time, and every answer is written back to the household document so
  // it is only ever fetched once for everyone. Nothing here is awaited by the
  // render: cards paint immediately with their fallback tile.
  const images = data.images || {};
  const asked = useRef({});
  useEffect(() => {
    deck.slice(i, i + 3).forEach((c) => {
      const k = IMG_KEY(c.name);
      if (!k || asked.current[k]) return;
      if (imageCacheHit(images[k])) return;
      asked.current[k] = true;
      queueProductImage(c.name).then((r) => {
        delete asked.current[k];
        if (!r) return; // the lookup failed; leave it uncached and try later
        update((d) => {
          if (!d.images) d.images = {};
          d.images[k] = { url: r.url || null, ts: Date.now() };
        });
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deck, i, images]);

  const photoFor = (c) => {
    const hit = c ? imageCacheHit(images[IMG_KEY(c.name)]) : null;
    return hit ? hit.url : null;
  };

  const commitAdd = (c) => {
    update((d) => {
      if (!d.extras) d.extras = [];
      d.extras.push({ id: uid(), name: c.name, qty: "", store: c.store || "" });
      if (c.store && !d.stores.some((s) => s.toLowerCase() === c.store.toLowerCase())) d.stores.push(c.store);
    });
    added.current += 1;
  };

  const finish = (dir) => {
    if (busy.current || !current) return;
    busy.current = true;
    setExit(dir);
    const card = current;
    setTimeout(() => {
      if (dir > 0) commitAdd(card);
      setExit(0);
      setDx(0);
      setI((v) => v + 1);
      busy.current = false;
    }, 180);
  };

  const onDown = (e) => {
    if (busy.current) return;
    setDragging(true);
    startX.current = e.clientX;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) {}
  };
  const onMove = (e) => { if (dragging) setDx(e.clientX - startX.current); };
  const onUp = () => {
    if (!dragging) return;
    setDragging(false);
    const T = 90;
    if (dx > T) finish(1);
    else if (dx < -T) finish(-1);
    else setDx(0);
  };

  // empty / finished states
  if (deck.length === 0)
    return (
      <>
        <div className="screen-head"><h1>Swipe</h1><p>Suggestions to restock</p></div>
        <div className="empty">
          Nothing to suggest yet. Log a few receipts in History and I'll serve up things you've
          bought before. Swipe right to add, left to skip.
          <br /><br />
          <button className="cta inline" onClick={goImport}>Log a receipt</button>
        </div>
      </>
    );
  if (!current)
    return (
      <>
        <div className="screen-head"><h1>Swipe</h1><p>All caught up</p></div>
        <div className="empty">
          That's everything. {added.current > 0 ? `Added ${added.current} to your list.` : "Nothing added this round."}
        </div>
      </>
    );

  const topStyle =
    exit !== 0
      ? { transform: `translateX(${exit * 620}px) rotate(${exit * 22}deg)`, opacity: 0, transition: "transform .18s ease, opacity .18s ease" }
      : { transform: `translateX(${dx}px) rotate(${dx * 0.05}deg)`, transition: dragging ? "none" : "transform .2s ease" };
  const addOp = Math.max(0, Math.min(1, dx / 110));
  const skipOp = Math.max(0, Math.min(1, -dx / 110));

  return (
    <>
      <div className="screen-head row">
        <div><h1>Swipe</h1><p>{deck.length - i} left · right adds, left skips</p></div>
      </div>

      <div className="deck">
        {behind && (
          <div className="swipe-card behind">
            <SwipeCardBody c={behind} photo={photoFor(behind)} />
          </div>
        )}
        <div
          className="swipe-card top"
          style={topStyle}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
        >
          <div className="swipe-badge add" style={{ opacity: addOp }}>ADD</div>
          <div className="swipe-badge skip" style={{ opacity: skipOp }}>SKIP</div>
          <SwipeCardBody c={current} photo={photoFor(current)} />
        </div>
      </div>

      <div className="swipe-actions">
        <button className="swipe-btn skip" onClick={() => finish(-1)} aria-label="skip">✕</button>
        <button className="swipe-btn add" onClick={() => finish(1)} aria-label="add">✓</button>
      </div>
    </>
  );
}

function SwipeCardBody({ c, photo }) {
  return (
    <div className="swipe-body">
      <ProductShot name={c.name} store={c.store} photo={photo} />
      <span className="chip big" style={{ background: storeColor(c.store) }}>{c.store || "Any store"}</span>
      <div className="swipe-name">{c.name}</div>
      <div className="swipe-sub">
        {c.count > 0 ? `Bought ${c.count}×` : "From your meals"}
        {c.last ? ` · last ${fmtDay(c.last)}` : ""}
      </div>
    </div>
  );
}

// The picture on a swipe card. Always draws a tile in the store's colour with
// the item's initial — that is the finished look for anything with no photo
// (loose produce, own-brand oddities), not a placeholder. When a photo does
// exist it fades in over the tile; if it 404s or the household is offline the
// tile simply stays.
function ProductShot({ name, store, photo }) {
  const [shown, setShown] = useState(false);
  const [broken, setBroken] = useState(false);
  useEffect(() => { setShown(false); setBroken(false); }, [photo]);
  const initial = ((name || "?").trim()[0] || "?").toUpperCase();
  return (
    <div className="shot" style={{ "--tint": storeColor(store) }}>
      <span className="shot-initial" aria-hidden>{initial}</span>
      {photo && !broken && (
        <img
          className={"shot-img" + (shown ? " in" : "")}
          src={photo}
          alt=""
          decoding="async"
          onLoad={() => setShown(true)}
          onError={() => setBroken(true)}
        />
      )}
    </div>
  );
}

// ---- History ---------------------------------------------------------------
function HistoryView({ data, update, flash, openImport }) {
  const history = data.history || [];
  const sorted = useMemo(
    () => [...history].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)),
    [history]
  );

  // most-bought item names across all logged trips
  const topItems = useMemo(() => {
    const counts = {};
    history.forEach((h) =>
      (h.items || []).forEach((it) => {
        const k = (it.name || "").trim();
        if (!k) return;
        counts[k.toLowerCase()] = counts[k.toLowerCase()] || { name: k, n: 0 };
        counts[k.toLowerCase()].n++;
      })
    );
    return Object.values(counts)
      .filter((x) => x.n > 1)
      .sort((a, b) => b.n - a.n)
      .slice(0, 6);
  }, [history]);

  const addToList = (entry) => {
    update((d) => {
      if (!d.extras) d.extras = [];
      entry.items.forEach((it) =>
        d.extras.push({ id: uid(), name: it.name, qty: it.qty || "", store: entry.store || "" })
      );
    });
    flash(`${entry.items.length} added to list`);
  };
  const removeEntry = (id) => update((d) => (d.history = (d.history || []).filter((h) => h.id !== id)));

  return (
    <>
      <div className="screen-head row">
        <div>
          <h1>History</h1>
          <p>{history.length === 0 ? "No trips logged yet" : `${history.length} trip${history.length > 1 ? "s" : ""} logged`}</p>
        </div>
        <button className="mini" onClick={openImport}>⤓ Log receipt</button>
      </div>

      {topItems.length > 0 && (
        <div className="top-items">
          <div className="top-label">Bought most often</div>
          <div className="top-chips">
            {topItems.map((t) => (
              <span key={t.name} className="top-chip">{t.name}<em>{t.n}</em></span>
            ))}
          </div>
        </div>
      )}

      {history.length === 0 ? (
        <div className="empty">
          Log a receipt to start tracking what you buy. On iPhone: photograph the receipt, copy its
          text with Live Text, and paste it into Log receipt.
        </div>
      ) : (
        <div className="stack">
          {sorted.map((h) => (
            <div key={h.id} className="card hist">
              <div className="hist-top">
                <span className="chip" style={{ background: storeColor(h.store) }}>{h.store || "Other"}</span>
                <span className="hist-date">{fmtDay(h.date)}</span>
                <span className="hist-n">{(h.items || []).length} items</span>
              </div>
              <div className="hist-items">
                {(h.items || []).map((it, i) => (
                  <span key={i} className="hist-item">
                    {it.name}{it.qty ? <em> {it.qty}</em> : null}
                  </span>
                ))}
              </div>
              <div className="hist-actions">
                <button className="hist-add" onClick={() => addToList(h)}>+ Add all to list</button>
                <button className="hist-del" onClick={() => removeEntry(h.id)}>Delete</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

// ---- Stores manager --------------------------------------------------------
function StoresModal({ data, update, household, onSwitch, onClose }) {
  const [edit, setEdit] = useState(null); // {i, val} while renaming
  const [newName, setNewName] = useState("");

  // Pull any store names that only live on items into the managed list once.
  useEffect(() => {
    const lower = new Set((data.stores || []).map((s) => s.toLowerCase()));
    const missing = [];
    const chk = (s) => {
      const v = (s || "").trim();
      if (v && !lower.has(v.toLowerCase())) {
        lower.add(v.toLowerCase());
        missing.push(v);
      }
    };
    data.staples.forEach((i) => chk(i.store));
    data.meals.forEach((m) => m.ingredients.forEach((i) => chk(i.store)));
    if (missing.length) update((d) => (d.stores = [...(d.stores || []), ...missing]));
    // eslint-disable-next-line
  }, []);

  const list = data.stores || [];

  const usage = (name) => {
    const n = name.toLowerCase();
    let c = 0;
    data.staples.forEach((s) => (s.store || "").toLowerCase() === n && c++);
    data.meals.forEach((m) => m.ingredients.forEach((i) => (i.store || "").toLowerCase() === n && c++));
    return c;
  };

  const move = (i, dir) =>
    update((d) => {
      const j = i + dir;
      if (j < 0 || j >= d.stores.length) return;
      [d.stores[i], d.stores[j]] = [d.stores[j], d.stores[i]];
    });

  const commitRename = () => {
    if (!edit) return;
    const { i, val } = edit;
    const oldN = list[i];
    const newN = val.trim();
    setEdit(null);
    if (!newN || newN === oldN) return;
    update((d) => {
      const o = oldN.toLowerCase();
      d.stores[i] = newN;
      d.staples.forEach((s) => (s.store || "").toLowerCase() === o && (s.store = newN));
      d.meals.forEach((m) => m.ingredients.forEach((ing) => (ing.store || "").toLowerCase() === o && (ing.store = newN)));
      // merge any case-insensitive duplicates, keeping first position
      const seen = new Set();
      d.stores = d.stores.filter((s) => {
        const k = s.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    });
  };

  const remove = (i) => {
    const name = list[i];
    const u = usage(name);
    if (
      u > 0 &&
      !window.confirm(`"${name}" is on ${u} item${u > 1 ? "s" : ""}. Remove it? Those items move to "Other".`)
    )
      return;
    update((d) => {
      const o = name.toLowerCase();
      d.stores.splice(i, 1);
      d.staples.forEach((s) => (s.store || "").toLowerCase() === o && (s.store = ""));
      d.meals.forEach((m) => m.ingredients.forEach((ing) => (ing.store || "").toLowerCase() === o && (ing.store = "")));
    });
  };

  const add = () => {
    const v = newName.trim();
    setNewName("");
    if (!v || list.some((s) => s.toLowerCase() === v.toLowerCase())) return;
    update((d) => {
      if (!d.stores) d.stores = [];
      d.stores.push(v);
    });
  };

  return (
    <div className="sheet-wrap" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grip" />
        <h2>Stores</h2>
        <p className="sheet-sub">Put them in the order you shop — your list follows it. Renaming a store updates it on every item.</p>

        <div className="store-add">
          <input
            value={newName}
            placeholder="Add a store (e.g. Whole Foods)"
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && add()}
          />
          <button className="solid-btn add-store" disabled={!newName.trim()} onClick={add}>Add</button>
        </div>

        <div className="store-list">
          {list.length === 0 && <div className="empty small">No stores yet — add one above.</div>}
          {list.map((s, i) => {
            const n = usage(s);
            return (
              <div key={i} className="store-row">
                <span className="dotc" style={{ background: storeColor(s) }} />
                <input
                  value={edit && edit.i === i ? edit.val : s}
                  onFocus={() => setEdit({ i, val: s })}
                  onChange={(e) => setEdit({ i, val: e.target.value })}
                  onBlur={commitRename}
                  onKeyDown={(e) => e.key === "Enter" && e.target.blur()}
                />
                <span className="store-use" title={`${n} item${n === 1 ? "" : "s"}`}>{n}</span>
                <div className="reorder">
                  <button onClick={() => move(i, -1)} disabled={i === 0} aria-label="move up">▲</button>
                  <button onClick={() => move(i, 1)} disabled={i === list.length - 1} aria-label="move down">▼</button>
                </div>
                <button className="x" onClick={() => remove(i)} aria-label="remove store">×</button>
              </div>
            );
          })}
        </div>

        <div className="sheet-actions">
          <button className="solid-btn" onClick={onClose}>Done</button>
        </div>

        <div className="hh-row">
          <span>Household: <b>{household}</b></span>
          <button onClick={onSwitch}>Switch</button>
        </div>
      </div>
    </div>
  );
}

// ---- Setup + Join screens --------------------------------------------------
function SetupScreen() {
  const [raw, setRaw] = useState("");
  const parsed = useMemo(() => parseConfig(raw), [raw]);
  const valid = parsed.apiKey && parsed.projectId;
  const save = () => {
    if (!valid) return;
    saveConfig(parsed);
    window.location.reload();
  };
  return (
    <div className="join">
      <style>{CSS}</style>
      <div className="join-card">
        <h1>Restock</h1>
        <p className="join-sub">
          One-time setup. In the Firebase console, open <b>Project settings</b> → your web app →
          <b> SDK setup and configuration</b>, copy the <b>firebaseConfig</b> block, and paste it here.
        </p>
        <textarea
          className="join-paste"
          value={raw}
          placeholder={'const firebaseConfig = {\n  apiKey: "AIza...",\n  authDomain: "your-app.firebaseapp.com",\n  projectId: "your-app",\n  appId: "1:...:web:..."\n};'}
          onChange={(e) => setRaw(e.target.value)}
        />
        <div className={"cfg-check" + (valid ? " ok" : "")}>
          {raw.trim()
            ? valid
              ? "Found project: " + parsed.projectId
              : "Couldn't read apiKey / projectId yet. Paste the whole block."
            : ""}
        </div>
        <button className="join-btn" disabled={!valid} onClick={save}>Save &amp; continue</button>
        <p className="join-note">Stored only on this device. These values identify the project; they are not secret for a web app.</p>
      </div>
    </div>
  );
}

function JoinScreen({ onJoin }) {
  const [code, setCode] = useState("");
  const suggestion = useMemo(() => "home-" + Math.random().toString(36).slice(2, 6), []);
  return (
    <div className="join">
      <style>{CSS}</style>
      <div className="join-card">
        <svg width="40" height="40" viewBox="0 0 24 24" aria-hidden style={{ marginBottom: 6 }}>
          <path d="M4 8h16l-1.4 11a2 2 0 0 1-2 1.8H7.4a2 2 0 0 1-2-1.8L4 8Z" fill="#2F5D3F" />
          <path d="M8.4 8 12 3l3.6 5" fill="none" stroke="#C97E1C" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="9.5" cy="13" r="1.1" fill="#fff" />
          <circle cx="14.5" cy="13" r="1.1" fill="#fff" />
        </svg>
        <h1>Restock</h1>
        <p className="join-sub">Pick a household code and use the <b>same code on every phone</b> that should share this list.</p>
        <input
          className="join-input"
          value={code}
          placeholder={suggestion}
          autoCapitalize="none"
          autoCorrect="off"
          onChange={(e) => setCode(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && onJoin(code || suggestion)}
        />
        <button className="join-btn" onClick={() => onJoin(code || suggestion)}>Open my list</button>
        <p className="join-note">Anyone with this code can see and edit the list, so make it hard to guess.</p>
      </div>
    </div>
  );
}

// ---- styles ---------------------------------------------------------------
const CSS = `
.larder{--paper:#EEF1EA;--card:#fff;--ink:#232A22;--green:#2F5D3F;--green-d:#1F3F2A;--amber:#E0962E;--amber-d:#C97E1C;--muted:#6B7568;--line:#DCE2D6;
  font-family:Inter,system-ui,sans-serif;color:var(--ink);background:var(--paper);
  max-width:480px;margin:0 auto;min-height:100vh;position:relative;padding-bottom:calc(78px + var(--badge-lift, 0px));-webkit-font-smoothing:antialiased;
  /* The swipe exit animation flings the card 620px sideways. Without this the
     document widens to ~806px and the layout viewport never recovers, leaving
     the page horizontally pannable after any swipe. clip (not hidden) is
     deliberate: it clips the x axis without making .larder a scroll container,
     so overflow-y stays visible and the fixed .nav is unaffected. */
  overflow-x:clip;}
.larder *{box-sizing:border-box;}
.larder h1{font-family:'Bricolage Grotesque',sans-serif;font-weight:700;font-size:26px;margin:0;letter-spacing:-.01em;color:var(--green-d);}
.loading{padding:80px 24px;text-align:center;color:var(--muted);font-style:italic;}
.banner{background:#FBEFD7;color:#8a5a12;font-size:12.5px;text-align:center;padding:7px 12px;}

.head{display:flex;align-items:center;justify-content:space-between;padding:16px 18px 10px;position:sticky;top:0;background:var(--paper);z-index:5;}
.brand{display:flex;align-items:center;gap:10px;}
.brand-name{font-family:'Bricolage Grotesque',sans-serif;font-weight:700;font-size:21px;color:var(--green-d);line-height:1;}
.brand-sub{font-size:11.5px;color:var(--muted);margin-top:2px;}

.screen{padding:6px 18px 24px;}
.screen-head{margin:8px 0 16px;}
.screen-head.row{display:flex;justify-content:space-between;align-items:flex-end;}
.screen-head p{margin:5px 0 0;color:var(--muted);font-size:13.5px;}
.head-actions{display:flex;gap:8px;}

.stack{display:flex;flex-direction:column;gap:10px;}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;}
.card.pad{padding:14px;}

/* plan */
.plan-card{display:flex;align-items:center;justify-content:space-between;background:var(--card);
  border:1px solid var(--line);border-radius:14px;padding:13px 14px;transition:border-color .15s,box-shadow .15s;}
.plan-card.active{border-color:var(--green);box-shadow:0 0 0 1px var(--green) inset;}
.plan-info{flex:1;cursor:pointer;}
.plan-name{font-weight:600;font-size:15.5px;}
.plan-meta{font-size:12.5px;color:var(--muted);margin-top:2px;}
.stepper{display:flex;align-items:center;gap:2px;background:var(--paper);border-radius:10px;padding:3px;}
.stepper button{width:30px;height:30px;border:none;background:#fff;border-radius:8px;font-size:18px;color:var(--green);cursor:pointer;line-height:1;}
.stepper button:disabled{color:#c3c9bf;cursor:default;}
.stepper span{min-width:22px;text-align:center;font-weight:600;font-variant-numeric:tabular-nums;}

.cta{width:100%;margin-top:16px;background:var(--amber);color:#fff;border:none;border-radius:13px;
  padding:14px;font-size:15px;font-weight:600;font-family:inherit;cursor:pointer;box-shadow:0 2px 0 var(--amber-d);}
.cta:active{transform:translateY(1px);box-shadow:0 1px 0 var(--amber-d);}
.note{font-size:12px;color:var(--muted);text-align:center;margin-top:10px;}

/* meals */
.meal-top{display:flex;justify-content:space-between;align-items:center;padding:13px 14px;cursor:pointer;}
.meal-name{font-weight:600;font-size:15.5px;}
.meal-stores{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px;}
.chip{color:#fff;font-size:11px;font-weight:500;padding:2px 8px;border-radius:20px;}
.muted{color:var(--muted);font-size:12px;}
.caret{color:var(--muted);transition:transform .18s;}
.caret.up{transform:rotate(180deg);}
.meal-body{padding:0 14px 14px;border-top:1px solid var(--line);}
.field{display:block;margin:12px 0;}
.field span{display:block;font-size:12px;color:var(--muted);margin-bottom:5px;}
.larder input{width:100%;font-family:inherit;font-size:14px;color:var(--ink);background:var(--paper);
  border:1px solid transparent;border-radius:9px;padding:9px 10px;outline:none;}
.larder input:focus{border-color:var(--green);background:#fff;}

.ing-head{display:grid;grid-template-columns:1fr 56px 1fr 26px;gap:6px;font-size:11px;color:var(--muted);
  margin:8px 2px 4px;text-transform:uppercase;letter-spacing:.04em;}
.ing-row{display:grid;grid-template-columns:1fr 56px 1fr 26px;gap:6px;margin-bottom:6px;align-items:center;}
.ing-row input{padding:8px;}
.x{border:none;background:none;color:#c08;font-size:20px;cursor:pointer;opacity:.6;line-height:1;}
.x:hover{opacity:1;}
.add-row{margin-top:6px;background:none;border:1px dashed var(--line);color:var(--green);
  border-radius:9px;padding:9px;width:100%;font-family:inherit;font-size:13.5px;cursor:pointer;}
.del{margin-top:14px;background:none;border:none;color:#b04a3a;font-size:13px;cursor:pointer;font-family:inherit;}

/* receipt list */
.receipt{position:relative;margin-top:4px;filter:drop-shadow(0 6px 14px rgba(40,55,40,.12));}
.tear{height:10px;background:
  linear-gradient(-45deg,var(--paper) 6px,transparent 0) 0 100%,
  linear-gradient(45deg,var(--paper) 6px,transparent 0) 0 100%;
  background-size:14px 14px;background-repeat:repeat-x;}
.tear.bottom{transform:scaleY(-1);}
.receipt-inner{background:#fff;padding:6px 18px 4px;}
.store-sec{padding:12px 0;border-bottom:1px dashed #DAD5C7;}
.store-sec:last-of-type{border-bottom:none;}
.store-title{display:flex;align-items:center;gap:7px;font-family:'Bricolage Grotesque',sans-serif;
  font-weight:600;font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--green-d);margin-bottom:6px;}
.dotc{width:9px;height:9px;border-radius:50%;}
.rline{display:flex;align-items:center;gap:11px;width:100%;background:none;border:none;
  padding:8px 2px;font-family:inherit;font-size:14.5px;color:var(--ink);cursor:pointer;text-align:left;}
.box{flex:none;width:21px;height:21px;border:1.6px solid var(--green);border-radius:6px;
  display:flex;align-items:center;justify-content:center;font-size:13px;color:#fff;}
.rname{flex:1;}
.rqty{color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums;}
.rline.got .box{background:var(--green);}
.rline.got .rname{text-decoration:line-through;color:#9aa395;}
.receipt-total{display:flex;justify-content:space-between;font-family:'Bricolage Grotesque',sans-serif;
  font-weight:700;font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--green-d);
  border-top:2px solid var(--ink);margin-top:8px;padding:12px 0 8px;}

.mini{background:var(--green);color:#fff;border:none;border-radius:9px;padding:8px 14px;
  font-family:inherit;font-size:13px;font-weight:600;cursor:pointer;}
.mini.ghost{background:none;color:var(--muted);border:1px solid var(--line);}

/* quick add one-off items */
.quick{display:grid;grid-template-columns:1fr 48px 84px 38px;gap:6px;margin:2px 0 10px;}
.quick input{font-family:inherit;font-size:13.5px;color:var(--ink);background:#fff;border:1px solid var(--line);
  border-radius:9px;padding:9px 10px;outline:none;}
.quick input:focus{border-color:var(--green);}
.q-qty{text-align:center;}
.q-add{border:none;background:var(--green);color:#fff;border-radius:9px;font-size:20px;line-height:1;cursor:pointer;}
.q-add:disabled{background:#c4ccbd;cursor:default;}
.extras{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 12px;}
.ex-chip{display:inline-flex;align-items:center;gap:5px;background:#EDE5D4;color:#7a5a1e;
  font-size:12.5px;padding:4px 6px 4px 11px;border-radius:20px;}
.ex-chip button{border:none;background:none;color:#a07b2e;font-size:15px;line-height:1;cursor:pointer;padding:0;}

.empty{background:#fff;border:1px dashed var(--line);border-radius:14px;padding:26px 18px;
  text-align:center;color:var(--muted);font-size:14px;line-height:1.5;}
.empty.small{padding:14px;border:none;}

/* history */
.top-items{background:#fff;border:1px solid var(--line);border-radius:14px;padding:12px 14px;margin-bottom:12px;}
.top-label{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin-bottom:8px;}
.top-chips{display:flex;flex-wrap:wrap;gap:6px;}
.top-chip{display:inline-flex;align-items:center;gap:6px;background:var(--paper);border-radius:20px;
  padding:4px 10px;font-size:12.5px;color:var(--ink);}
.top-chip em{font-style:normal;font-weight:700;color:var(--green);font-size:11px;}
.card.hist{padding:13px 14px;}
.hist-top{display:flex;align-items:center;gap:8px;margin-bottom:9px;}
.hist-date{font-weight:600;font-size:14px;color:var(--ink);}
.hist-n{margin-left:auto;font-size:12px;color:var(--muted);}
.hist-items{display:flex;flex-wrap:wrap;gap:5px;}
.hist-item{background:var(--paper);border-radius:7px;padding:4px 8px;font-size:13px;color:var(--ink);}
.hist-item em{font-style:normal;color:var(--muted);}
.hist-actions{display:flex;gap:14px;margin-top:11px;padding-top:10px;border-top:1px solid var(--line);}
.hist-add{background:none;border:none;color:var(--green);font-family:inherit;font-size:13px;font-weight:600;cursor:pointer;padding:0;}
.hist-del{background:none;border:none;color:#b04a3a;font-family:inherit;font-size:13px;cursor:pointer;padding:0;margin-left:auto;}

/* swipe deck */
.cta.inline{width:auto;display:inline-block;margin-top:14px;padding:11px 20px;}
.deck{position:relative;margin:6px 0 4px;
  /* Reclaim exactly the space the nav takes when it lifts over Netlify's
     badge. Without this the add/skip buttons sit under the raised nav and
     a tap on their centre hits a nav tab instead. Collapses to a plain
     360px whenever there is no badge. */
  height:calc(360px - var(--badge-lift, 0px));}
.swipe-card{position:absolute;inset:0;background:#fff;border:1px solid var(--line);border-radius:20px;
  box-shadow:0 10px 24px rgba(40,55,40,.12);display:flex;align-items:center;justify-content:center;
  padding:24px;overflow:hidden;}
.swipe-card.top{cursor:grab;touch-action:none;z-index:2;will-change:transform;}
.swipe-card.top:active{cursor:grabbing;}
.swipe-card.behind{transform:scale(.94) translateY(14px);opacity:.6;z-index:1;}
.swipe-body{text-align:center;}
.chip.big{font-size:12.5px;padding:4px 12px;border-radius:20px;}
.swipe-name{font-family:'Bricolage Grotesque',sans-serif;font-weight:700;font-size:27px;line-height:1.15;
  color:var(--ink);margin:13px 0 8px;word-break:break-word;}

/* product photo, with the designed fallback underneath it */
.shot{position:relative;width:142px;height:142px;margin:0 auto 15px;border-radius:22px;overflow:hidden;
  display:flex;align-items:center;justify-content:center;background-color:var(--tint);
  background-image:linear-gradient(155deg,rgba(255,255,255,.26),rgba(0,0,0,.14));
  box-shadow:inset 0 0 0 1px rgba(255,255,255,.2),0 6px 14px rgba(40,55,40,.14);}
.shot-initial{font-family:'Bricolage Grotesque',sans-serif;font-weight:700;font-size:58px;line-height:1;
  letter-spacing:-.02em;color:rgba(255,255,255,.94);text-shadow:0 1px 2px rgba(0,0,0,.14);}
.shot-img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#fff;
  opacity:0;transition:opacity .28s ease;}
.shot-img.in{opacity:1;}
.swipe-sub{font-size:13.5px;color:var(--muted);}
.swipe-badge{position:absolute;top:22px;font-family:'Bricolage Grotesque',sans-serif;font-weight:700;
  font-size:26px;letter-spacing:.08em;padding:4px 12px;border-radius:10px;border:3px solid;transform:rotate(-12deg);pointer-events:none;}
.swipe-badge.add{left:22px;color:var(--green);border-color:var(--green);}
.swipe-badge.skip{right:22px;color:#b04a3a;border-color:#b04a3a;transform:rotate(12deg);}
.swipe-actions{display:flex;justify-content:center;gap:28px;margin-top:14px;}
.swipe-btn{width:62px;height:62px;border-radius:50%;border:1px solid var(--line);background:#fff;
  font-size:24px;cursor:pointer;box-shadow:0 3px 8px rgba(40,55,40,.1);}
.swipe-btn.skip{color:#b04a3a;}
.swipe-btn.add{color:var(--green);}
.swipe-btn:active{transform:translateY(1px);}

/* nav */
.nav{position:fixed;bottom:var(--badge-lift, 0px);left:50%;transform:translateX(-50%);width:100%;max-width:480px;
  display:flex;background:#fff;border-top:1px solid var(--line);padding:6px 4px calc(6px + env(safe-area-inset-bottom,0px));z-index:10;}
.navbtn{flex:1;background:none;border:none;display:flex;flex-direction:column;align-items:center;gap:2px;
  padding:6px 0;color:var(--muted);font-family:inherit;font-size:11px;cursor:pointer;position:relative;}
.navbtn.on{color:var(--green);}
.navbtn .dot{position:absolute;top:4px;right:50%;margin-right:-16px;width:7px;height:7px;border-radius:50%;background:var(--amber);}

.toast{position:fixed;bottom:calc(92px + var(--badge-lift, 0px));left:50%;transform:translateX(-50%);background:var(--ink);color:#fff;
  padding:10px 18px;border-radius:22px;font-size:13.5px;z-index:20;box-shadow:0 4px 14px rgba(0,0,0,.2);}

/* import sheet */
.sheet-wrap{position:fixed;inset:0;background:rgba(31,40,30,.42);z-index:30;display:flex;align-items:flex-end;justify-content:center;}
.sheet{background:var(--paper);width:100%;max-width:480px;max-height:92vh;overflow-y:auto;
  border-radius:20px 20px 0 0;padding:8px 18px calc(22px + env(safe-area-inset-bottom,0px));animation:rise .22s ease;}
@keyframes rise{from{transform:translateY(24px);opacity:.6;}to{transform:none;opacity:1;}}
.sheet-grip{width:38px;height:4px;border-radius:4px;background:#cfd6c8;margin:6px auto 12px;}
.sheet h2{font-family:'Bricolage Grotesque',sans-serif;font-weight:700;font-size:21px;margin:0 0 6px;color:var(--green-d);}
.sheet-sub{font-size:13.5px;color:var(--muted);margin:0 0 14px;line-height:1.45;}
.paste{width:100%;min-height:130px;font-family:inherit;font-size:13.5px;line-height:1.5;color:var(--ink);
  background:#fff;border:1px solid var(--line);border-radius:11px;padding:11px;resize:vertical;outline:none;}
.paste:focus{border-color:var(--green);}
.scan-btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;margin:2px 0 10px;
  background:var(--green);color:#fff;border:none;border-radius:12px;padding:13px;font-family:inherit;
  font-size:15px;font-weight:600;cursor:pointer;}
.scan-btn:active{transform:translateY(1px);}
.ocr-status{font-size:12.5px;color:var(--muted);margin:-4px 2px 12px;line-height:1.4;}
.check-line{display:flex;align-items:center;gap:9px;font-size:13.5px;color:var(--ink);margin:12px 2px 4px;cursor:pointer;}
.check-line input{width:17px;height:17px;accent-color:var(--green);}
.how{margin-top:12px;font-size:13px;}
.how summary{color:var(--green);cursor:pointer;font-weight:500;}
.how p{color:var(--muted);line-height:1.5;margin:8px 0 0;}
.sheet-actions{display:flex;gap:10px;margin-top:18px;}
.solid-btn,.ghost-btn{flex:1;border-radius:12px;padding:13px;font-family:inherit;font-size:14.5px;font-weight:600;cursor:pointer;}
.solid-btn{background:var(--amber);color:#fff;border:none;box-shadow:0 2px 0 var(--amber-d);}
.solid-btn:disabled{background:#d8cbb2;box-shadow:none;cursor:default;}
.ghost-btn{background:none;color:var(--muted);border:1px solid var(--line);}
.review-list{max-height:46vh;overflow-y:auto;margin:4px -4px 2px;padding:0 4px;}
.review-row{display:grid;grid-template-columns:26px 1fr 58px;gap:8px;align-items:center;margin-bottom:7px;}
.review-row.off input{opacity:.4;text-decoration:line-through;}
.review-row input{font-family:inherit;font-size:14px;color:var(--ink);background:#fff;border:1px solid var(--line);border-radius:8px;padding:8px 9px;outline:none;}
.review-row input:focus{border-color:var(--green);}
.review-row .qty-in{text-align:center;}
.tick{width:24px;height:24px;border:1.6px solid var(--green);border-radius:6px;background:#fff;color:#fff;
  font-size:14px;cursor:pointer;display:flex;align-items:center;justify-content:center;}
.tick.on{background:var(--green);}
.dest{display:flex;align-items:center;justify-content:space-between;margin:16px 0 4px;}
.dest-label{font-size:13px;color:var(--muted);}
.seg{display:flex;background:#fff;border:1px solid var(--line);border-radius:10px;padding:3px;}
.seg button{border:none;background:none;padding:7px 16px;border-radius:8px;font-family:inherit;font-size:13.5px;color:var(--muted);cursor:pointer;}
.seg button.on{background:var(--green);color:#fff;}

/* header setup menu (Plan / Meals / Staples / Stores) + stores manager */
.head.menu-open{z-index:24;}
.menu-wrap{position:relative;z-index:2;}
.head-menu{display:flex;align-items:center;gap:6px;background:#fff;border:1px solid var(--line);color:var(--green-d);
  border-radius:20px;padding:7px 12px;font-family:inherit;font-size:13px;font-weight:600;cursor:pointer;}
.head-menu svg{color:var(--green);}
.head-menu .caret{color:currentColor;opacity:.7;}
.head-menu.open{background:var(--green);border-color:var(--green);color:#fff;}
.head-menu.open svg{color:#fff;}
.head-menu:focus-visible,.menu-item:focus-visible{outline:2px solid var(--amber);outline-offset:2px;}
.menu-scrim{position:fixed;inset:0;z-index:1;}
.menu-pop{position:absolute;top:calc(100% + 8px);right:0;z-index:2;width:256px;background:#fff;
  border:1px solid var(--line);border-radius:16px;padding:6px;animation:pop .14s ease;
  box-shadow:0 14px 30px rgba(40,55,40,.18);}
@keyframes pop{from{transform:translateY(-6px);opacity:0;}to{transform:none;opacity:1;}}
.menu-item{display:flex;align-items:center;gap:11px;width:100%;background:none;border:none;border-radius:11px;
  padding:11px 10px;font-family:inherit;text-align:left;color:var(--ink);cursor:pointer;}
.menu-item svg{flex:none;color:var(--green);}
.menu-item.on,.menu-item:active{background:var(--paper);}
.menu-text{display:flex;flex-direction:column;gap:2px;font-size:14.5px;font-weight:600;line-height:1.15;}
.menu-text em{font-style:normal;font-size:11.5px;font-weight:400;color:var(--muted);}
.menu-tick{margin-left:auto;color:var(--green);font-size:13px;}
.menu-sep{height:1px;background:var(--line);margin:5px 8px;}
.store-add{display:flex;gap:8px;margin:4px 0 14px;}
.store-add input{flex:1;font-family:inherit;font-size:14px;background:#fff;border:1px solid var(--line);
  border-radius:10px;padding:11px;outline:none;color:var(--ink);}
.store-add input:focus{border-color:var(--green);}
.add-store{flex:none;width:auto;padding:11px 18px;}
.store-list{max-height:54vh;overflow-y:auto;margin:0 -2px;padding:0 2px;}
.store-row{display:grid;grid-template-columns:14px 1fr auto auto 24px;gap:9px;align-items:center;
  background:#fff;border:1px solid var(--line);border-radius:11px;padding:9px 11px;margin-bottom:8px;}
.store-row input{font-family:inherit;font-size:14.5px;font-weight:500;color:var(--ink);background:none;
  border:none;border-bottom:1px solid transparent;padding:3px 0;outline:none;width:100%;}
.store-row input:focus{border-bottom-color:var(--green);}
.store-use{font-size:11.5px;color:var(--muted);min-width:16px;text-align:center;font-variant-numeric:tabular-nums;}
.reorder{display:flex;flex-direction:column;gap:2px;}
.reorder button{border:none;background:none;color:var(--green);font-size:9px;line-height:1;cursor:pointer;padding:1px 3px;}
.reorder button:disabled{color:#cdd4c6;cursor:default;}

/* household row in stores sheet */
.hh-row{display:flex;align-items:center;justify-content:space-between;margin-top:16px;padding-top:14px;
  border-top:1px solid var(--line);font-size:12.5px;color:var(--muted);}
.hh-row b{color:var(--ink);}
.hh-row button{background:none;border:none;color:var(--green);font-family:inherit;font-size:12.5px;font-weight:600;cursor:pointer;}

/* setup / join screens */
.join{font-family:Inter,system-ui,sans-serif;background:var(--paper);min-height:100vh;
  display:flex;align-items:center;justify-content:center;padding:24px;}
.join-card{background:#fff;border:1px solid var(--line);border-radius:20px;padding:30px 24px;
  max-width:380px;width:100%;text-align:center;box-shadow:0 8px 24px rgba(40,55,40,.08);}
.join-card h1{font-family:'Bricolage Grotesque',sans-serif;font-weight:700;font-size:30px;color:var(--green-d);margin:0;letter-spacing:-.01em;}
.join-sub{font-size:13.5px;color:var(--muted);line-height:1.5;margin:8px 0 16px;text-align:left;}
.join-input{width:100%;font-family:inherit;font-size:16px;text-align:center;color:var(--ink);
  background:var(--paper);border:1px solid var(--line);border-radius:11px;padding:13px;outline:none;}
.join-input:focus{border-color:var(--green);background:#fff;}
.join-paste{width:100%;min-height:150px;font-family:ui-monospace,Menlo,monospace;font-size:12px;line-height:1.5;
  color:var(--ink);background:var(--paper);border:1px solid var(--line);border-radius:11px;padding:11px;
  outline:none;resize:vertical;text-align:left;}
.join-paste:focus{border-color:var(--green);background:#fff;}
.cfg-check{font-size:12px;color:var(--muted);text-align:left;margin:8px 2px 0;min-height:16px;}
.cfg-check.ok{color:var(--green);font-weight:600;}
.join-btn{width:100%;margin-top:12px;background:var(--amber);color:#fff;border:none;border-radius:12px;
  padding:14px;font-family:inherit;font-size:15px;font-weight:600;cursor:pointer;box-shadow:0 2px 0 var(--amber-d);}
.join-btn:disabled{background:#d8cbb2;box-shadow:none;cursor:default;}
.join-btn:active{transform:translateY(1px);box-shadow:0 1px 0 var(--amber-d);}
.join-note{font-size:11.5px;color:var(--muted);line-height:1.45;margin:14px 0 0;text-align:left;}
`;
