// Shared API core for the Adecco at J.Crew Check-In backend.
//
// One implementation, two runtimes:
//   - Netlify:  netlify/functions/api.mjs  (store backed by Netlify Blobs)
//   - Local:    server.mjs                 (store backed by a local JSON file)
//
// A "store" is { data, persist } where `data` is the whole DB object:
//   { nextEmpId, nextRecId,
//     employees: [{ id, name, badge, shift, active }],
//     records:   [{ id, empId, inISO, outISO|null, note }],
//     manager:   { pinSalt, pinHash } | null,
//     sessions:  [{ tokenHash, expiresAt }] }
// and persist() (sync or async) saves it after a mutation.
//
// routeApi(store, method, pathname, body, ctx) -> { status, type, payload }
//   ctx = { query, auth } — query is a URLSearchParams (or plain object),
//   auth is the raw Authorization header value (or null).
//   type "json" -> payload is an object; type "csv" -> payload is a string.
// All timestamps are assigned HERE, from the server clock. Clients never
// send check-in / check-out times for live taps.
//
// AUTH MODEL — "the manager is the only person who can see the list or
// export it":
//   - The manager PIN is stored ONLY as a salted SHA-256 hash.
//   - Login returns a random session token (12 h); only its SHA-256 hash is
//     stored. Manager requests send `Authorization: Bearer <token>`.
//   - Manager-only: full state, CSV export, roster edits, record edits.
//   - Employee-safe (no token): names-only roster pick list, an employee's
//     OWN open-shift status, check-in, check-out, one-time self-register.

export function emptyDb() {
  return {
    nextEmpId: 1, nextRecId: 1, employees: [], records: [],
    manager: null, sessions: [],
  };
}

export function normalizeDb(db) {
  if (!db || typeof db !== "object") return emptyDb();
  if (!Array.isArray(db.employees)) db.employees = [];
  if (!Array.isArray(db.records)) db.records = [];
  if (typeof db.nextEmpId !== "number") {
    db.nextEmpId = db.employees.reduce((m, e) => Math.max(m, e.id || 0), 0) + 1;
  }
  if (typeof db.nextRecId !== "number") {
    db.nextRecId = db.records.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1;
  }
  if (!db.manager || typeof db.manager !== "object" || !db.manager.pinHash) db.manager = null;
  if (!Array.isArray(db.sessions)) db.sessions = [];
  return db;
}

/* ---------------- crypto helpers (Web Crypto: Node + Netlify) ---------------- */

async function sha256hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const SESSION_MS = 12 * 60 * 60 * 1000; // 12 hours

async function hashPin(salt, pin) {
  return sha256hex(salt + ":" + pin);
}

async function pinMatches(db, pin) {
  if (!db.manager) return false;
  return (await hashPin(db.manager.pinSalt, pin)) === db.manager.pinHash;
}

function bearerToken(ctx) {
  const h = ctx && ctx.auth ? String(ctx.auth) : "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

async function isManager(db, ctx) {
  const token = bearerToken(ctx);
  if (!token) return false;
  const th = await sha256hex(token);
  const now = Date.now();
  return db.sessions.some((s) => s.tokenHash === th && s.expiresAt > now);
}

async function newSession(db) {
  const token = randomHex(32);
  const expiresAt = Date.now() + SESSION_MS;
  db.sessions = db.sessions.filter((s) => s.expiresAt > Date.now());
  db.sessions.push({ tokenHash: await sha256hex(token), expiresAt });
  return { token, expiresAt };
}

function validPin(pin) {
  return typeof pin === "string" && pin.length >= 4 && pin.length <= 64;
}

/* ---------------- presentation ---------------- */

function empById(db, id) {
  return db.employees.find((e) => e.id === id) || null;
}

// All dates/times in the log and export use the crew's timezone — the
// server itself runs on UTC, and a 4 PM–midnight Virginia shift crosses
// the UTC date line at 7 PM, which used to date evening punches tomorrow.
const SITE_TZ = "America/New_York";
function dayKeyOf(iso) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: SITE_TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(iso));
  const p = {};
  for (const part of parts) p[part.type] = part.value;
  return p.year + "-" + p.month + "-" + p.day;
}

export function presentEmployee(e) {
  return { id: e.id, name: e.name, badge: e.badge || "", shift: e.shift || "", active: !!e.active };
}

export function presentRecord(db, r) {
  const e = empById(db, r.empId);
  return {
    id: r.id,
    employeeId: r.empId,
    employeeName: e ? e.name : "Former employee",
    badge: e ? e.badge || "" : "",
    date: dayKeyOf(r.inISO),
    checkIn: r.inISO,
    checkOut: r.outISO || null,
    status: r.outISO ? "Completed" : "On shift",
    note: r.note || "",
    editedAt: r.editedAt || null,
  };
}

export function presentState(db) {
  return {
    employees: db.employees.map(presentEmployee),
    records: db.records.map((r) => presentRecord(db, r)),
  };
}

/* ---------------- CSV export (mirrors the frontend export) ---------------- */

function pad(n) { return (n < 10 ? "0" : "") + n; }
function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString("en-US", {
    timeZone: SITE_TZ, hour: "numeric", minute: "2-digit",
  });
}
function fmtDate(iso) {
  return new Date(iso).toLocaleDateString("en-US", {
    timeZone: SITE_TZ, weekday: "short", month: "short", day: "numeric", year: "numeric",
  });
}
function durMs(r, now) {
  const end = r.outISO ? new Date(r.outISO).getTime() : now;
  return Math.max(0, end - new Date(r.inISO).getTime());
}
function fmtDur(ms) {
  const mins = Math.round(ms / 60000), h = Math.floor(mins / 60), m = mins % 60;
  if (h === 0) return m + "m";
  return h + "h " + pad(m) + "m";
}
function weekStart(d) {
  // Monday of the week containing d, on the SITE_TZ calendar. Returned as
  // UTC noon of that Monday so dayKeyOf/display stay on the right date.
  const key = dayKeyOf(d.toISOString());
  const [y, m, dd] = key.split("-").map(Number);
  const dow = (new Date(Date.UTC(y, m - 1, dd)).getUTCDay() + 6) % 7; // Monday = 0
  return new Date(Date.UTC(y, m - 1, dd - dow, 12));
}
function csvCell(v) {
  const s = String(v == null ? "" : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
const csvRow = (cells) => cells.map(csvCell).join(",");

export function buildCsv(db) {
  const now = Date.now();
  const lines = [];
  lines.push(csvRow(["Adecco at J.Crew — Shift Check-In Export"]));
  lines.push(csvRow(["Exported", new Date().toLocaleString("en-US", { timeZone: SITE_TZ })]));
  lines.push("");

  lines.push(csvRow(["EMPLOYEE ROSTER"]));
  lines.push(csvRow(["Employee Name", "Employee ID / Badge", "Shift", "Status"]));
  for (const e of db.employees) {
    lines.push(csvRow([e.name, e.badge || "", e.shift || "", e.active ? "Active" : "Deactivated"]));
  }
  lines.push("");

  lines.push(csvRow(["CHECK-IN / CHECK-OUT RECORDS"]));
  lines.push(csvRow(["Employee Name", "Employee ID / Badge", "Date", "Check-In Time", "Check-Out Time", "Duration (hours)", "Duration", "Status", "Notes", "Edited"]));
  const sorted = db.records.slice().sort((a, b) => (a.inISO < b.inISO ? -1 : 1));
  for (const r of sorted) {
    const e = empById(db, r.empId);
    const hours = (durMs(r, now) / 3600000).toFixed(2);
    lines.push(csvRow([
      e ? e.name : "Former employee",
      e ? e.badge || "" : "",
      fmtDate(r.inISO),
      fmtTime(r.inISO),
      r.outISO ? fmtTime(r.outISO) : "",
      r.outISO ? hours : "",
      fmtDur(durMs(r, now)),
      r.outISO ? "Completed" : "On shift (still checked in)",
      r.note || "",
      r.editedAt ? "Yes — corrected " + fmtDate(r.editedAt) + " " + fmtTime(r.editedAt) : "",
    ]));
  }
  lines.push("");

  lines.push(csvRow(["WEEKLY HOURS TOTALS"]));
  lines.push(csvRow(["Employee Name", "Employee ID / Badge", "Week Starting (Monday)", "Shifts", "Total Hours"]));
  const weeks = {};
  for (const r of db.records) {
    const ws = weekStart(new Date(r.inISO));
    const k = dayKeyOf(ws.toISOString());
    if (!weeks[k]) weeks[k] = { start: ws, byEmp: {} };
    if (!weeks[k].byEmp[r.empId]) weeks[k].byEmp[r.empId] = { ms: 0, shifts: 0 };
    weeks[k].byEmp[r.empId].ms += durMs(r, now);
    weeks[k].byEmp[r.empId].shifts++;
  }
  for (const k of Object.keys(weeks).sort()) {
    const wk = weeks[k];
    for (const e of db.employees) {
      const t = wk.byEmp[e.id];
      if (!t) continue;
      lines.push(csvRow([
        e.name, e.badge || "",
        wk.start.toLocaleDateString("en-US", { timeZone: SITE_TZ, month: "short", day: "numeric", year: "numeric" }),
        t.shifts, (t.ms / 3600000).toFixed(2),
      ]));
    }
  }
  return lines.join("\r\n");
}

/* ---------------- routing ---------------- */

const json = (status, payload) => ({ status, type: "json", payload });
const err = (status, message) => json(status, { error: message });
const needManager = () => err(401, "Manager sign-in required");

function qget(ctx, name) {
  const q = ctx && ctx.query;
  if (!q) return null;
  if (typeof q.get === "function") return q.get(name);
  return q[name] !== undefined ? String(q[name]) : null;
}

function createEmployee(db, b) {
  const name = String(b.name || "").trim();
  if (!name) return null;
  const emp = {
    id: db.nextEmpId++, name,
    badge: String(b.badge || "").trim(),
    shift: String(b.shift || ""),
    active: true,
  };
  db.employees.push(emp);
  return emp;
}

export async function routeApi(store, method, pathname, body, ctx) {
  const db = store.data;
  const b = body || {};
  ctx = ctx || {};
  const save = async () => { if (store.persist) await store.persist(); };
  const mgr = () => isManager(db, ctx);

  /* ---------- manager auth ---------- */

  if (method === "GET" && pathname === "/api/manager/status") {
    return json(200, { pinSet: !!db.manager, authed: await mgr() });
  }

  if (method === "POST" && pathname === "/api/manager/setup") {
    if (db.manager) return err(409, "Manager PIN is already set");
    const pin = String(b.pin == null ? "" : b.pin);
    if (!validPin(pin)) return err(400, "PIN must be 4–64 characters");
    const salt = randomHex(16);
    db.manager = { pinSalt: salt, pinHash: await hashPin(salt, pin) };
    const s = await newSession(db);
    await save();
    return json(200, { ok: true, token: s.token, expiresAt: s.expiresAt });
  }

  if (method === "POST" && pathname === "/api/manager/login") {
    if (!db.manager) return err(409, "No manager PIN is set yet — set one up first");
    const pin = String(b.pin == null ? "" : b.pin);
    if (!(await pinMatches(db, pin))) return err(401, "Wrong PIN");
    const s = await newSession(db);
    await save();
    return json(200, { ok: true, token: s.token, expiresAt: s.expiresAt });
  }

  if (method === "POST" && pathname === "/api/manager/change-pin") {
    if (!db.manager) return err(409, "No manager PIN is set yet");
    const currentPin = String(b.currentPin == null ? "" : b.currentPin);
    const newPin = String(b.newPin == null ? "" : b.newPin);
    if (!(await pinMatches(db, currentPin))) return err(401, "Current PIN is wrong");
    if (!validPin(newPin)) return err(400, "New PIN must be 4–64 characters");
    const salt = randomHex(16);
    db.manager = { pinSalt: salt, pinHash: await hashPin(salt, newPin) };
    db.sessions = []; // changing the PIN signs out every other session
    const s = await newSession(db);
    await save();
    return json(200, { ok: true, token: s.token, expiresAt: s.expiresAt });
  }

  if (method === "POST" && pathname === "/api/manager/logout") {
    const token = bearerToken(ctx);
    if (token) {
      const th = await sha256hex(token);
      db.sessions = db.sessions.filter((s) => s.tokenHash !== th);
      await save();
    }
    return json(200, { ok: true });
  }

  /* ---------- employee-safe (no token) ---------- */

  if (method === "GET" && pathname === "/api/roster") {
    // Names/badges only — for the first-time "tap your name" pick list.
    // NO records, NO hours, nothing about anyone's shifts.
    return json(200, { employees: db.employees.map(presentEmployee) });
  }

  if (method === "GET" && pathname === "/api/my-status") {
    const id = Number(qget(ctx, "employeeId"));
    const emp = Number.isFinite(id) ? empById(db, id) : null;
    if (!emp) return err(404, "employee not found");
    const open = db.records.find((r) => r.empId === emp.id && !r.outISO) || null;
    return json(200, {
      employee: presentEmployee(emp),
      openRecord: open ? presentRecord(db, open) : null,
    });
  }

  if (method === "POST" && pathname === "/api/register") {
    // One-time self-registration from the employee view (same trust level
    // as check-in's create-if-new): adds the caller to the roster so their
    // phone can remember them. Does NOT check them in.
    const badge = String(b.badge || "").trim();
    if (badge) {
      const existing = db.employees.find((e) => (e.badge || "") === badge);
      if (existing) return json(200, { employee: presentEmployee(existing) });
    }
    const emp = createEmployee(db, b);
    if (!emp) return err(400, "name is required");
    await save();
    return json(201, { employee: presentEmployee(emp) });
  }

  if (method === "POST" && pathname === "/api/checkin") {
    let emp = null;
    if (b.employeeId !== undefined && b.employeeId !== null) {
      emp = empById(db, b.employeeId);
      if (!emp) return err(404, "employee not found");
    } else if (b.name) {
      // Create-if-new: reuse an employee with the same non-empty badge,
      // otherwise add a new roster entry (quick-add & check-in in one tap).
      const badge = String(b.badge || "").trim();
      if (badge) emp = db.employees.find((e) => (e.badge || "") === badge) || null;
      if (!emp) {
        emp = createEmployee(db, b);
        if (!emp) return err(400, "name is required");
      }
    } else {
      return err(400, "employeeId or name is required");
    }
    if (!emp.active) return err(409, "employee is deactivated");
    const open = db.records.find((r) => r.empId === emp.id && !r.outISO);
    if (open) return err(409, emp.name + " already has an open shift (record " + open.id + ")");
    const rec = {
      id: db.nextRecId++, empId: emp.id,
      inISO: new Date().toISOString(), outISO: null, note: "",
    };
    db.records.push(rec);
    await save();
    return json(201, { employee: presentEmployee(emp), record: presentRecord(db, rec) });
  }

  if (method === "POST" && pathname === "/api/checkout") {
    let rec = null;
    if (b.recordId !== undefined && b.recordId !== null) {
      rec = db.records.find((r) => r.id === b.recordId) || null;
      if (!rec) return err(404, "record not found");
      if (rec.outISO) return err(409, "record is already closed");
    } else if (b.employeeId !== undefined && b.employeeId !== null) {
      rec = db.records.find((r) => r.empId === b.employeeId && !r.outISO) || null;
      if (!rec) return err(404, "no open shift for this employee");
    } else {
      return err(400, "employeeId or recordId is required");
    }
    rec.outISO = new Date().toISOString();
    await save();
    return json(200, { record: presentRecord(db, rec) });
  }

  /* ---------- manager-only (valid session token required) ---------- */

  if (method === "GET" && pathname === "/api/state") {
    if (!(await mgr())) return needManager();
    return json(200, presentState(db));
  }

  if (method === "GET" && pathname === "/api/export.csv") {
    if (!(await mgr())) return needManager();
    return { status: 200, type: "csv", payload: buildCsv(db) };
  }

  if (method === "POST" && pathname === "/api/employees") {
    if (!(await mgr())) return needManager();
    const emp = createEmployee(db, b);
    if (!emp) return err(400, "name is required");
    await save();
    return json(201, { employee: presentEmployee(emp) });
  }

  if (method === "POST" && pathname === "/api/employees/update") {
    if (!(await mgr())) return needManager();
    const emp = empById(db, b.id);
    if (!emp) return err(404, "employee not found");
    if (b.name !== undefined) emp.name = String(b.name).trim() || emp.name;
    if (b.badge !== undefined) emp.badge = String(b.badge);
    if (b.shift !== undefined) emp.shift = String(b.shift);
    if (b.active !== undefined) emp.active = !!b.active;
    await save();
    return json(200, { employee: presentEmployee(emp) });
  }

  if (method === "POST" && pathname === "/api/employees/delete") {
    if (!(await mgr())) return needManager();
    const emp = empById(db, b.id);
    if (!emp) return err(404, "employee not found");
    db.employees = db.employees.filter((e) => e.id !== b.id);
    await save();
    return json(200, { deleted: b.id });
  }

  if (method === "POST" && pathname === "/api/records/update") {
    if (!(await mgr())) return needManager();
    const rec = db.records.find((r) => r.id === b.id) || null;
    if (!rec) return err(404, "record not found");
    const inISO = b.checkIn !== undefined ? b.checkIn : rec.inISO;
    const outISO = b.checkOut !== undefined ? b.checkOut : rec.outISO;
    if (!inISO || isNaN(new Date(inISO).getTime())) return err(400, "checkIn must be a valid ISO time");
    if (outISO !== null && outISO !== undefined) {
      if (isNaN(new Date(outISO).getTime())) return err(400, "checkOut must be a valid ISO time or null");
      if (new Date(outISO) <= new Date(inISO)) return err(400, "checkOut must be after checkIn");
    }
    rec.inISO = new Date(inISO).toISOString();
    rec.outISO = outISO ? new Date(outISO).toISOString() : null;
    if (b.note !== undefined) rec.note = String(b.note);
    rec.editedAt = new Date().toISOString(); // audit trail: corrections are labelled, never silent
    await save();
    return json(200, { record: presentRecord(db, rec) });
  }

  if (method === "POST" && pathname === "/api/records/delete") {
    if (!(await mgr())) return needManager();
    const rec = db.records.find((r) => r.id === b.id) || null;
    if (!rec) return err(404, "record not found");
    db.records = db.records.filter((r) => r.id !== b.id);
    await save();
    return json(200, { deleted: b.id });
  }

  return err(404, "unknown route: " + method + " " + pathname);
}

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};
