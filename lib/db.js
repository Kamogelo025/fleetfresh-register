const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = path.join(__dirname, "..", "data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, "fleetfresh.db");

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','staff','viewer')),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS partners (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  contact_name TEXT,
  contact_email TEXT,
  contact_phone TEXT,
  preferred_channel TEXT DEFAULT 'email',
  agreement_note TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vehicles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  registration TEXT NOT NULL,
  make_model TEXT,
  partner_id INTEGER REFERENCES partners(id),
  driver_name TEXT,
  driver_contact TEXT,
  consent_partner_notify INTEGER NOT NULL DEFAULT 0,
  consent_date TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicles_reg_active ON vehicles(registration) WHERE active = 1;
CREATE TABLE IF NOT EXISTS washes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  service_date TEXT NOT NULL,
  service_type TEXT NOT NULL DEFAULT 'Deep wash (interior-focused)',
  price_cents INTEGER NOT NULL DEFAULT 40000,
  staff_user TEXT NOT NULL,
  receipt_ref TEXT,
  notes TEXT,
  evidence_note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  kind TEXT NOT NULL,
  channel TEXT,
  recipient TEXT,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'drafted',
  created_at TEXT NOT NULL,
  created_by TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  username TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id INTEGER,
  details TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  driver_name TEXT NOT NULL,
  driver_contact TEXT NOT NULL,
  driver_email TEXT,
  registration TEXT NOT NULL,
  make_model TEXT,
  partner_name TEXT,
  preferred_date TEXT,
  confirmed_date TEXT,
  service_type TEXT NOT NULL DEFAULT 'Deep wash (interior-focused)',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','completed','cancelled')),
  notes TEXT,
  admin_notes TEXT,
  vehicle_id INTEGER REFERENCES vehicles(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);

function nowIso() { return new Date().toISOString(); }

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64).toString("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(candidate, "hex"));
  } catch { return false; }
}

function seedAdmin() {
  const count = db.prepare("SELECT COUNT(*) as c FROM users").get().c;
  if (count > 0) return;
  const username = process.env.ADMIN_USER || "admin";
  const password = process.env.ADMIN_PASS || "fleetfresh123";
  db.prepare("INSERT INTO users (username, pass_hash, role, created_at) VALUES (?,?,?,?)")
    .run(username, hashPassword(password), "admin", nowIso());
  console.log(`[seed] admin user created: ${username}`);
}

function audit(username, action, entity, entityId, details) {
  db.prepare("INSERT INTO audit_log (at, username, action, entity, entity_id, details) VALUES (?,?,?,?,?,?)")
    .run(nowIso(), username || null, action, entity || null, entityId || null, details || null);
}

function normalizeReg(reg) {
  return String(reg || "").trim().toUpperCase().replace(/\s+/g, " ");
}

function addMonthsCalendar(isoDate, months) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const total = (y * 12 + (m - 1)) + months;
  const ny = Math.floor(total / 12);
  const nm = total % 12;
  const lastDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  const nd = Math.min(d, lastDay);
  const dt = new Date(Date.UTC(ny, nm, nd));
  return dt.toISOString().slice(0, 10);
}

function daysBetween(aIso, bIso) {
  const a = new Date(aIso + "T00:00:00Z");
  const b = new Date(bIso + "T00:00:00Z");
  return Math.round((b - a) / 86400000);
}

function computeStatus(vehicle, lastWashDate, todayIso, advanceDays = 30, graceDays = 0) {
  if (!vehicle.active) return { status: "Paused / inactive", lastWashDate, nextDueDate: null, daysUntilDue: null };
  if (!lastWashDate) return { status: "Needs baseline wash", lastWashDate: null, nextDueDate: null, daysUntilDue: null };
  const nextDueDate = addMonthsCalendar(lastWashDate, 6);
  const daysUntilDue = daysBetween(todayIso, nextDueDate);
  let status;
  if (daysUntilDue < -graceDays) status = "Overdue";
  else if (daysUntilDue <= 0) status = "Due";
  else if (daysUntilDue <= advanceDays) status = "Due soon";
  else status = "Washed";
  return { status, lastWashDate, nextDueDate, daysUntilDue };
}

function getLastWash(vehicleId) {
  return db.prepare("SELECT * FROM washes WHERE vehicle_id = ? ORDER BY service_date DESC, id DESC LIMIT 1").get(vehicleId);
}

function getVehicleWithStatus(id, opts = {}) {
  const v = db.prepare(`
    SELECT v.*, p.name as partner_name, p.contact_email as partner_email, p.contact_phone as partner_phone,
           p.preferred_channel as partner_channel
    FROM vehicles v LEFT JOIN partners p ON p.id = v.partner_id WHERE v.id = ?
  `).get(id);
  if (!v) return null;
  const last = getLastWash(v.id);
  const todayIso = opts.todayIso || new Date().toISOString().slice(0, 10);
  const s = computeStatus(v, last ? last.service_date : null, todayIso, opts.advanceDays ?? 30, opts.graceDays ?? 0);
  return { ...v, ...s, last_wash: last || null };
}

function listVehicles(filters = {}) {
  const conds = [];
  const args = {};
  if (filters.partner_id) { conds.push("v.partner_id = @partner_id"); args.partner_id = Number(filters.partner_id); }
  if (filters.q) { conds.push("(v.registration LIKE @q OR v.driver_name LIKE @q OR v.make_model LIKE @q)"); args.q = `%${filters.q}%`; }
  if (filters.active === "0" || filters.active === "1") { conds.push("v.active = @active"); args.active = Number(filters.active); }
  const where = conds.length ? "WHERE " + conds.join(" AND ") : "";
  const rows = db.prepare(`
    SELECT v.*, p.name as partner_name FROM vehicles v LEFT JOIN partners p ON p.id = v.partner_id
    ${where} ORDER BY v.active DESC, v.registration ASC
  `).all(args);
  const todayIso = new Date().toISOString().slice(0, 10);
  const advance = Number(filters.advanceDays ?? 30);
  const grace = Number(filters.graceDays ?? 0);
  let out = rows.map(v => {
    const last = getLastWash(v.id);
    const s = computeStatus(v, last ? last.service_date : null, todayIso, advance, grace);
    return { ...v, ...s };
  });
  if (filters.status) out = out.filter(v => v.status === filters.status);
  return out;
}

function dashboardSummary() {
  const vehicles = listVehicles({ active: "1" });
  const counts = {
    "Needs baseline wash": 0, "Washed": 0, "Due soon": 0, "Due": 0, "Overdue": 0
  };
  for (const v of vehicles) { counts[v.status] = (counts[v.status] || 0) + 1; }
  const totalActive = vehicles.length;
  const totalPartners = db.prepare("SELECT COUNT(*) as c FROM partners WHERE active=1").get().c;
  const washesThisMonth = db.prepare("SELECT COUNT(*) as c FROM washes WHERE substr(service_date,1,7)=substr(date('now'),1,7)").get().c;
  const pendingBookings = db.prepare("SELECT COUNT(*) as c FROM bookings WHERE status='pending'").get().c;
  return { counts, totalActive, totalPartners, washesThisMonth, pendingBookings };
}

function makeBookingRef() {
  const d = new Date();
  const ymd = d.toISOString().slice(0,10).replace(/-/g,"");
  const rand = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `FF-${ymd}-${rand}`;
}

function findOrCreateVehicleForBooking(b) {
  const reg = normalizeReg(b.registration);
  const contact = b.driver_email || b.driver_contact || null;
  const existing = db.prepare("SELECT * FROM vehicles WHERE registration = ? AND active = 1").get(reg);
  if (existing) {
    db.prepare("UPDATE vehicles SET driver_name=COALESCE(?, driver_name), driver_contact=COALESCE(?, driver_contact), make_model=COALESCE(?, make_model), updated_at=? WHERE id=?")
      .run(b.driver_name || null, contact, b.make_model || null, nowIso(), existing.id);
    return existing.id;
  }
  const info = db.prepare(`INSERT INTO vehicles (registration, make_model, partner_id, driver_name, driver_contact, consent_partner_notify, consent_date, active, notes, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,1,?,?,?)`).run(reg, b.make_model||null, null, b.driver_name||null, contact, 0, null, `Registered via booking ${b.ref}`, nowIso(), nowIso());
  return Number(info.lastInsertRowid);
}

function syncBookingEmailsToVehicles() {
  const rows = db.prepare(`SELECT b.vehicle_id, TRIM(b.driver_email) AS email
    FROM bookings b
    JOIN vehicles v ON v.id = b.vehicle_id
    WHERE b.driver_email IS NOT NULL AND TRIM(b.driver_email) <> ''
    ORDER BY b.created_at DESC`).all();
  const seen = new Set();
  let updated = 0;
  for (const row of rows) {
    if (!row.vehicle_id || seen.has(row.vehicle_id)) continue;
    seen.add(row.vehicle_id);
    if (!/\S+@\S+\.\S+/.test(row.email)) continue;
    const vehicle = db.prepare("SELECT driver_contact FROM vehicles WHERE id=?").get(row.vehicle_id);
    if (!vehicle || vehicle.driver_contact === row.email) continue;
    db.prepare("UPDATE vehicles SET driver_contact=?, updated_at=? WHERE id=?").run(row.email, nowIso(), row.vehicle_id);
    updated++;
  }
  return updated;
}

function emailKindForVehicle(vehicle) {
  if (!vehicle.active || !vehicle.driver_contact || !/\S+@\S+\.\S+/.test(String(vehicle.driver_contact))) return null;
  if (!vehicle.lastWashDate) return "baseline";
  if (vehicle.status === "Due soon") return "due_soon";
  if (vehicle.status === "Due") return "due";
  if (vehicle.status === "Overdue") return "overdue";
  return null;
}

function createSession(username, role) {
  const token = crypto.randomBytes(32).toString("hex");
  const expires = new Date(Date.now() + 1000 * 60 * 60 * 12).toISOString();
  db.prepare("INSERT INTO sessions (token, username, role, created_at, expires_at) VALUES (?,?,?,?,?)")
    .run(token, username, role, nowIso(), expires);
  return { token, expires };
}
function getSession(token) {
  if (!token) return null;
  const s = db.prepare("SELECT * FROM sessions WHERE token = ?").get(token);
  if (!s) return null;
  if (s.expires_at < nowIso()) { db.prepare("DELETE FROM sessions WHERE token=?").run(token); return null; }
  return s;
}
function deleteSession(token) { if (token) db.prepare("DELETE FROM sessions WHERE token=?").run(token); }

seedAdmin();

module.exports = {
  db, nowIso, hashPassword, verifyPassword, audit, normalizeReg, addMonthsCalendar,
  computeStatus, getVehicleWithStatus, listVehicles, dashboardSummary, getLastWash,
  createSession, getSession, deleteSession, makeBookingRef, findOrCreateVehicleForBooking,
  emailKindForVehicle, syncBookingEmailsToVehicles
};
