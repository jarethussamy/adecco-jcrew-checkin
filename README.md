# Adecco at J.Crew — Check-In, Shared Backend Package

The check-in site **plus** the shared backend. When this package is hosted on
Netlify, every employee phone posts to **one shared database**: the manager's
Shift Log shows all phones' check-ins, and the CSV export reflects the shared
data. Check-in / check-out timestamps are assigned by the **server** — nobody
types a date or time, ever.

## The manager is the only person who can see the list or export it

This is enforced **by the server**, not just by hiding buttons:

- The **manager PIN** is stored in the database only as a **salted SHA-256
  hash** — the PIN itself is never stored or sent back.
- Signing in returns a random **session token** (12 hours; only its hash is
  stored). Manager requests send it as `Authorization: Bearer <token>`.
- **Manager-only** (401 without a valid token): the full state (every
  employee + every record), the CSV export, and all roster/record edits.
- **Employee-safe** (no PIN, no token): a **names-only** pick list
  (name / badge / shift — no records, no hours), an employee's **own**
  open-shift status, check-in, check-out, and one-time self-registration.
  The employee view (`?checkin=1`) never fetches, and never displays, the
  full list, anyone else's shifts, hours, or any export control.

### PIN setup, login, change, reset

- **Setup:** the first time the manager view is opened against a fresh
  backend, it shows a one-time **"Create manager PIN"** screen. Whoever sets
  it first becomes the manager — **set it before handing out the QR poster.**
  Setup is only possible while no PIN exists; after that the setup endpoint
  returns 409.
- **Login:** after that, the manager view opens to a lock screen. The list,
  log, roster, and export are not rendered until the PIN is entered. The
  token lives in `sessionStorage` (gone when the browser tab/session ends),
  and **Manager log out** ends it immediately.
- **Change the PIN:** `POST /api/manager/change-pin` with
  `{ "currentPin": "...", "newPin": "..." }` (e.g. with `curl` against your
  site). Changing the PIN signs out every other session and returns a fresh
  token.
- **Forgot / reset the PIN:** edit the database document and delete the
  `manager` and `sessions` fields, then open the manager view and set a new
  PIN. Local/self-host: those fields are in `data/db.json`. On Netlify: the
  document is the `db` key of the `adecco-checkin` Blobs store — editing that
  JSON keeps the roster and records; deleting the whole key wipes **everything**
  (roster + records too), so edit, don't delete, if you want to keep the log.

## Package layout (zip root = site root)

```
index.html                  the wired frontend (Station / Shift Log / Roster / QR Poster + Netlify)
netlify.toml                publish "." + route /api/* to the function
netlify/functions/api.mjs   the backend on Netlify (database: Netlify Blobs)
lib/api.mjs                 the API implementation shared by both runtimes
package.json                declares the one dependency: @netlify/blobs
server.mjs                  zero-dependency local/self-host server (same API, JSON-file DB)
README.md                   this file
```

The package ships **empty**: no database file, no PIN, no test rows. The PIN
is created by the manager on first open (see above).

## How the frontend talks to the backend

- **Manager view** (no `?checkin=1`): on load it calls
  `GET /api/manager/status`. PIN not set → setup screen. PIN set and no valid
  token → lock screen. Signed in → `GET /api/state` loads the shared log, and
  every action — check in, check out, add/deactivate/remove employee, fix a
  record's times/note, delete a record, clear-all — is posted to the API with
  the token and the page re-reads the shared state (open phones also re-sync
  every 30 s). The CSV buttons fetch `GET /api/export.csv` **with the token**;
  a 401 bounces straight back to the lock screen.
- **Employee view** (`?checkin=1`): loads `GET /api/roster` (names only) and,
  for the remembered employee, `GET /api/my-status`. One tap posts check-in /
  check-out. It never calls the manager endpoints.
- **No backend reachable** (for example the page opened as a plain static
  file, like the Muse demo): the page keeps its original in-browser session
  behavior exactly as before — and even then, the `?checkin=1` view shows no
  export control and no manager tabs.

## Employees never type their name, initials, or the time

- **First time on a phone** (the `?checkin=1` employee view): tap your name
  once — "This is me". If you're not on the roster yet, there's a one-time
  form (name/initials + badge) that self-registers you. The phone saves who
  you are in `localStorage`.
- **Every visit after that**: the page opens already knowing who you are
  ("You're checking in as ___") with **one big tap** — Check In, or Check Out
  if you have an open shift. No typing at all. A small "Not you? Switch
  person" link clears the saved identity.
- After the tap, a confirmation shows your name and the **server-recorded**
  date & time (and your shift duration when you check out).
- The manager's Station view keeps its add-on-the-spot flow for new starters.

## Deploy on Netlify

### Option A — Git import (recommended; Netlify Drop alone can't add functions from a zip in all plans)

1. Put this package's contents in a Git repo (GitHub/GitLab) — `netlify.toml`
   at the repo root.
2. Netlify → **Add new site → Import an existing project**, pick the repo.
   Build settings come from `netlify.toml` (publish `.`, functions
   `netlify/functions`); no build command is needed. Netlify installs
   `@netlify/blobs` from `package.json`.
3. Deploy. The database (Netlify Blobs store `adecco-checkin`) is created
   automatically on first use and starts **empty**.
4. **Open the site yourself first and create the manager PIN** (see above)
   before anyone else visits the manager view.
5. **Then:** open the site's **QR Poster + Netlify** tab, paste your Netlify
   URL, tap **Update QR**, and **re-print the poster**. The QR then points to
   `https://your-site.netlify.app/?checkin=1`. Any older printed poster is
   stale.
6. Test with a second phone (not signed in to anything): scan → pick name →
   check in; then confirm the manager view (after PIN sign-in) shows it, and
   that the same phone in the manager view without the PIN shows only the
   lock screen.

### Option B — Netlify Drop

Drag-and-drop at app.netlify.com/drop deploys **static files**. If you drop
this package there and Functions/Blobs are not enabled for the drop, the site
runs in session-only fallback mode (each phone keeps its own log, no PIN
gate — there is no server to enforce one) — the shared backend with the
manager PIN needs the git-import deploy above (or dropping a pre-built folder
from the Netlify CLI: `netlify deploy --prod`).

## Run it locally / self-host

```
node server.mjs            # http://localhost:8080  (PORT=xxxx to change)
```

Zero dependencies. Serves `index.html` and the identical `/api/*` routes,
backed by a JSON file DB at `data/db.json` (created on first write;
`DB_PATH=/some/path.json` to move it). Records, the PIN hash, and sessions
survive restarts.

## API (JSON in/out, permissive CORS)

### Manager auth

| Method & path | Body / result |
|---|---|
| `GET /api/manager/status` | `{ pinSet, authed }` — is a PIN set, and is this request's token valid |
| `POST /api/manager/setup` | `{ pin }` → `{ token, expiresAt }`; **409** if a PIN is already set. PIN ≥ 4 characters |
| `POST /api/manager/login` | `{ pin }` → `{ token, expiresAt }`; **401** on a wrong PIN |
| `POST /api/manager/change-pin` | `{ currentPin, newPin }` → fresh `{ token, expiresAt }`; signs out all other sessions; **401** on a wrong current PIN |
| `POST /api/manager/logout` | ends the session for the presented token |

### Employee-safe (no token)

| Method & path | Body / result |
|---|---|
| `GET /api/roster` | `{ employees: [{ id, name, badge, shift, active }] }` — names/badges only, **no records, no hours** |
| `GET /api/my-status?employeeId=N` | `{ employee, openRecord }` — that employee's **own** open shift only, never anyone else's |
| `POST /api/register` | `{ name, badge, shift }` → one-time self-registration (no check-in); reuses the roster entry with the same badge |
| `POST /api/checkin` | `{ employeeId }` **or** `{ name, badge, shift }` (creates the employee if new) → record with server check-in time; **409** if that employee already has an open shift |
| `POST /api/checkout` | `{ employeeId }` or `{ recordId }` → closes the open record with server check-out time |

### Manager-only (`Authorization: Bearer <token>` required — 401 without it)

| Method & path | Body / result |
|---|---|
| `GET /api/state` | `{ employees, records }` — records carry `id, employeeId, employeeName, badge, date, checkIn, checkOut, status, note` |
| `GET /api/export.csv` | CSV download: roster, all records (employee, badge, date, check-in, check-out, duration hours, status, notes), weekly hours totals |
| `POST /api/employees` | `{ name, badge, shift }` → created employee |
| `POST /api/employees/update` | `{ id, name?, badge?, shift?, active? }` |
| `POST /api/employees/delete` | `{ id }` (past records stay in the log) |
| `POST /api/records/update` | `{ id, checkIn?, checkOut?, note? }` (manager corrections; `checkOut: null` re-opens) |
| `POST /api/records/delete` | `{ id }` |

## Known limits (v1)

- The PIN gate protects the **list, log, roster, edits, and export**.
  Employee endpoints are intentionally open: anyone with the check-in link
  can check in as anyone on the roster (same trust level as a paper sign-in
  sheet) — they just can't *see* anything beyond the names pick list and
  their own open shift.
- One manager PIN per site (shared by whoever manages the site); sessions
  last 12 hours and live in `sessionStorage` in the manager's browser.
- The DB is a single JSON document in Blobs (whole-document read/write per
  request) — right-sized for one site's shift log; not a multi-site system.
- Timestamps use the server clock (UTC in ISO; the page and CSV format them
  in the viewer's local time, same as before).
