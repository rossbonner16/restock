# Restock — project guide

Personal shared grocery + meal-planning web app for Ross and Julie. Single-page
React app, Firestore backend, Netlify-hosted, auto-deploys from this repo.

Mobile-first PWA (used on iPhones via Add to Home Screen). One shared list per
household, keyed by a "household code."

## Stack

| Piece | What |
|---|---|
| UI | React 18 + Vite 5 |
| Build | `vite-plugin-singlefile` → one self-contained `dist/index.html` (~900 KB, all JS/CSS inlined) |
| Sync | Firebase 13: Firestore (data) + Anonymous Auth (to satisfy rules) |
| Host | Netlify, auto-build from this repo (`netlify.toml`) |
| OCR | Tesseract.js, loaded from CDN at runtime (receipt scanning) |

No backend server. Everything is client-side.

## Commands

```
npm install
npm run dev      # local dev server (Vite)
npm run build    # → dist/index.html (single file)
npm run preview  # serve the build locally
```

## Deploy

Push to `main` → Netlify builds (`npm run build`) and publishes `dist/`. Nothing
else. Do not hand-deliver files; the push is the deploy.

## Files

| Path | Role |
|---|---|
| `src/App.jsx` | The entire app: data model, all views, and a CSS-in-JS string (`CSS`) at the bottom. ~1800 lines, one file by design. |
| `src/firebaseClient.js` | Firebase init, baked-in config, `ensureAuth` (anonymous), `parseConfig`/`saveConfig`. |
| `src/main.jsx` | Entry point. |
| `index.html` | Vite entry template (references `/src/main.jsx`). |
| `netlify.toml` | Build command + publish dir. |
| `public/icon-*.png` | PWA / home-screen icons. |

### App.jsx map
- Pure helpers: `makeSeed`, `migrate`, `buildList`, `buildCandidates`, `parseOrders`, `qtyLabel`, `fmtDay`, `storeColor`.
- Root `Restock()`: household + data state, Firestore load/save/live-sync effects, tab router, nav.
- Views (one component each): `PlanView`, `SwipeView`, `MealsView`, `StaplesView`, `ListView`, `HistoryView`.
- Modals/screens: `ImportModal`, `StoresModal`, `SetupScreen`, `JoinScreen`.
- All styling lives in the single `CSS` template literal at the bottom. No separate CSS files, no Tailwind.

## Data model

One Firestore document per household: `households/{code}`, field `data` holds the
whole app state as JSON:

```
{ meals[], staples[], plan{mealId:count}, checked{}, stores[], history[], extras[] }
```

- `meals`: `{id, name, ingredients:[{id,name,qty,store}]}`
- `staples`: `{id,name,qty,store}` — auto-added to every shopping list
- `plan`: which meals are planned this week (meal id → count)
- `extras`: one-off items added to the list (incl. swipe-right adds)
- `history`: logged shopping trips `{id,date,store,items:[{name,qty}]}`
- `stores`: ordered list; the shopping list groups by this order
- `checked`: shopping-list check state

Device also caches the latest `data` in `localStorage` (`restock:cache:<code>`)
for instant load + offline. Household code is remembered in `localStorage`
(`restock:household`).

## Auth & security

- Anonymous Firebase Auth. `ensureAuth()` signs in anonymously; hardened to
  re-sign-in if a cached account was cleaned up (Firebase deletes idle anon
  accounts after 30 days).
- Firestore rule: `allow read, write: if request.auth != null;` on
  `households/{code}`. The household code is the shared password; keep it
  non-obvious. Anyone with the code sees the list.
- Firebase config is **public** (identifies the project, not a secret). It's
  baked into `firebaseClient.js` (`DEFAULT_CONFIG`), so there's no setup screen.
  Project: `restock-44049`.

## Behavior notes / gotchas

- Must be served over **https** (or localhost). Firestore and the Tesseract
  scanner both fail from a `file://` page.
- Staples always auto-add to the list. Swipe candidates = items from `history` +
  meal ingredients, minus whatever's already on the list, ranked by purchase
  frequency.
- Receipt import: paste text or scan a photo (Tesseract OCR, needs internet on
  first use). On iPhone, Apple Live Text (Copy Text → paste) is more accurate
  than the in-app scan.
- Offline: the app caches locally and shows an "Offline" banner; writes sync on
  reconnect. Live sync between devices uses Firestore `onSnapshot`.
- Smoke-testing during dev: the app can be rendered under jsdom + react-dom to
  check a view renders without a live Firebase (the load effect falls back to
  seed data when the network is unavailable). Useful for CI-free sanity checks.

## Accounts / infra

- Repo: `rossbonner16/restock` (Ross's **personal** GitHub). Claude access is via
  collaborator `rossbonner1016` + the Claude GitHub App installed on the personal
  account.
- Firebase project: `restock-44049` (Spark/free tier; Firestore does not pause on
  inactivity).
- Netlify: connected to this repo for continuous deploy.

## Working features

Plan week · Meals library (with per-item store) · Staples · Stores manager
(reorder/rename, drives list order) · Shopping list (grouped by store, check off,
copy) · Receipt/order import (paste or scan) → staples / meal / history · dated
History with reorder · Tinder-style Swipe deck · quick-add one-offs · shared live
sync · offline cache · PWA install.

## Deferred / next ideas

- Aisle/category grouping within a store
- Pantry "already have it" so stocked staples drop off the list
- Export/import backup of the whole dataset
- Persistent swipe dismissals ("never suggest X")
- Per-store color picker
- Native wrapper + App Intents for "Hey Siri, add milk to Restock"
