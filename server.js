require("./lib/env");
const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");
const {
  db, nowIso, audit, normalizeReg, getVehicleWithStatus, listVehicles,
  dashboardSummary, getLastWash, createSession, getSession, deleteSession,
  verifyPassword, hashPassword, makeBookingRef, findOrCreateVehicleForBooking,
  emailKindForVehicle, syncBookingEmailsToVehicles
} = require("./lib/db");
const { sendMail, smtpConfig, emailMode, readOutbox } = require("./lib/mail");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
function notFound(res) { json(res, 404, { error: "Not found" }); }
function badRequest(res, msg) { json(res, 400, { error: msg }); }
function unauthorized(res) { json(res, 401, { error: "Unauthorized" }); }
function forbidden(res) { json(res, 403, { error: "Forbidden" }); }

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  header.split(";").forEach(p => {
    const i = p.indexOf("=");
    if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", chunk => { data += chunk; if (data.length > 1e6) { reject(new Error("Body too large")); req.destroy(); } });
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error("Invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function getAuth(req) {
  const cookies = parseCookies(req);
  const token = cookies.ff_session;
  const session = getSession(token);
  return { session, token };
}

function requireAuth(req, res, roles = null) {
  const { session } = getAuth(req);
  if (!session) { unauthorized(res); return null; }
  if (roles && !roles.includes(session.role)) { forbidden(res); return null; }
  return session;
}

function serveStatic(req, res, pathname) {
  let filePath = pathname === "/" ? "/index.html" : pathname;
  const safe = path.normalize(filePath).replace(/^([.][.][/\\])+/, "");
  const full = path.join(PUBLIC_DIR, safe);
  if (!full.startsWith(PUBLIC_DIR)) return notFound(res);
  fs.readFile(full, (err, data) => {
    if (err) return notFound(res);
    const ext = path.extname(full).toLowerCase();
    const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
    res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream" });
    res.end(data);
  });
}

function csvEscape(v) {
  const s = v == null ? "" : String(v);
  if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function buildNotice(vehicle, kind) {
  const reg = vehicle.registration;
  const partner = vehicle.partner_name || "(no partner)";
  const last = vehicle.lastWashDate || "none";
  const due = vehicle.nextDueDate || "n/a";
  if (kind === "due_soon") {
    return `FleetFresh reminder: vehicle ${reg} last had a deep wash on ${last}. Its next six-month wash is due on ${due}. Book at your FleetFresh contact.`;
  }
  const label = kind === "overdue" ? "overdue" : "due";
  return `FleetFresh status update: vehicle ${reg}, registered with ${partner}, is ${label} for its six-month deep wash. Last recorded wash: ${last}. Please ask the driver to book or update us if the vehicle has left your fleet.`;
}

function reminderEmailText(vehicle, kind) {
  const reg = vehicle.registration;
  const last = vehicle.lastWashDate || "none";
  const due = vehicle.nextDueDate || "n/a";
  if (kind === "baseline") {
    return `Hello ${vehicle.driver_name || "there"},\n\nYour vehicle ${reg} is registered with FleetFresh but we do not yet have a recorded baseline deep wash.\n\nPlease book your first interior-focused deep wash (R400) so we can start your six-month service cycle.\n\nThank you,\nFleetFresh`;
  }
  if (kind === "due_soon") {
    return `Hello ${vehicle.driver_name || "there"},\n\nFleetFresh reminder: vehicle ${reg} last had a deep wash on ${last}. Its next six-month wash is due on ${due}.\n\nPlease book your deep wash soon: ${process.env.PUBLIC_BOOKING_URL || "http://localhost:3000/#book"}\n\nThank you,\nFleetFresh`;
  }
  const label = kind === "overdue" ? "overdue" : "due";
  return `Hello ${vehicle.driver_name || "there"},\n\nFleetFresh status update: vehicle ${reg} is ${label} for its six-month interior deep wash. Last recorded wash: ${last}. Next due date: ${due}.\n\nPlease book at ${process.env.PUBLIC_BOOKING_URL || "http://localhost:3000/#book"} or reply to this email if the vehicle is no longer active.\n\nThank you,\nFleetFresh`;
}

function emailAlreadySentToday(vehicleId, kind) {
  return !!db.prepare("SELECT id FROM notifications WHERE vehicle_id=? AND kind=? AND channel='email' AND substr(created_at,1,10)=?").get(vehicleId, kind, new Date().toISOString().slice(0,10));
}

async function sendOwnerEmailIfDue(vehicle, actor) {
  const kind = emailKindForVehicle(vehicle);
  if (!kind || emailAlreadySentToday(vehicle.id, kind)) return { sent: false, reason: "not due or already sent" };
  const to = String(vehicle.driver_contact).trim();
  const subjectMap = {
    baseline: `FleetFresh: book your baseline deep wash for ${vehicle.registration}`,
    due_soon: `FleetFresh: deep wash due soon for ${vehicle.registration}`,
    due: `FleetFresh: deep wash due for ${vehicle.registration}`,
    overdue: `FleetFresh: deep wash overdue for ${vehicle.registration}`
  };
  const result = await sendMail({ to, subject: subjectMap[kind], text: reminderEmailText(vehicle, kind) });
  const status = result.mode === "outbox" ? "outbox" : result.ok ? "sent" : "failed";
  const message = status === "outbox"
    ? `Email saved to local outbox: ${subjectMap[kind]}`
    : status === "sent" ? `Email sent: ${subjectMap[kind]}` : `Email failed: ${result.error || "unknown"}`;
  const action = status === "outbox" ? "email_outbox" : status === "sent" ? "email_sent" : "email_failed";
  db.prepare(`INSERT INTO notifications (vehicle_id, kind, channel, recipient, message, status, created_at, created_by)
    VALUES (?,?,?,?,?,?,?,?)`).run(vehicle.id, `email_${kind}`, "email", to, message, status, nowIso(), actor || "system");
  audit(actor || "system", action, "vehicle", vehicle.id, `${vehicle.registration} ${kind}`);
  return result;
}

function maybeCreateReminder(vehicle, actor) {
  if (!vehicle.active) return;
  const kindMap = { "Due soon": "due_soon", "Due": "due", "Overdue": "overdue" };
  const kind = kindMap[vehicle.status];
  if (!kind) return;
  const today = new Date().toISOString().slice(0, 10);
  const existing = db.prepare("SELECT id FROM notifications WHERE vehicle_id=? AND kind=? AND substr(created_at,1,10)=?").get(vehicle.id, kind, today);
  if (existing) return;
  const msg = buildNotice(vehicle, kind);
  if (vehicle.driver_contact) {
    db.prepare("INSERT INTO notifications (vehicle_id, kind, channel, recipient, message, status, created_at, created_by) VALUES (?,?,?,?,?,?,?,?)")
      .run(vehicle.id, kind, "driver", vehicle.driver_contact, msg, "drafted", nowIso(), actor || "system");
  }
  if (vehicle.partner_id && vehicle.consent_partner_notify) {
    const recip = vehicle.partner_email || vehicle.partner_phone || vehicle.partner_name;
    const pmsg = buildNotice(vehicle, kind);
    db.prepare("INSERT INTO notifications (vehicle_id, kind, channel, recipient, message, status, created_at, created_by) VALUES (?,?,?,?,?,?,?,?)")
      .run(vehicle.id, kind, "partner", recip, pmsg, "drafted", nowIso(), actor || "system");
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  const method = req.method;

  try {
    // --- public booking endpoints ---
    if (method === "POST" && pathname === "/api/public/bookings") {
      const b = await readBody(req);
      const driver_name = String(b.driver_name || "").trim();
      const driver_contact = String(b.driver_contact || "").trim();
      const registration = normalizeReg(b.registration);
      if (!driver_name || !driver_contact || !registration) return badRequest(res, "driver_name, driver_contact, and registration are required");
      const ref = makeBookingRef();
      const info = db.prepare(`INSERT INTO bookings (ref, driver_name, driver_contact, driver_email, registration, make_model, partner_name, preferred_date, confirmed_date, service_type, status, notes, admin_notes, vehicle_id, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          ref, driver_name, driver_contact, String(b.driver_email||"").trim() || null, registration, String(b.make_model||"").trim() || null,
          String(b.partner_name||"").trim() || null, String(b.preferred_date||"").slice(0,10) || null, null,
          String(b.service_type||"Deep wash (interior-focused)"), "pending", String(b.notes||"").trim() || null, null, null, nowIso(), nowIso()
        );
      audit("public", "create", "booking", info.lastInsertRowid, `${ref} ${registration}`);
      return json(res, 201, { ok: true, ref, id: Number(info.lastInsertRowid) });
    }
    if (method === "GET" && pathname === "/api/public/bookings") {
      const ref = String(url.searchParams.get("ref") || "").trim().toUpperCase();
      const reg = normalizeReg(url.searchParams.get("registration") || "");
      if (!ref || !reg) return badRequest(res, "ref and registration are required");
      const row = db.prepare("SELECT ref, driver_name, registration, preferred_date, confirmed_date, service_type, status, notes, admin_notes, created_at, updated_at FROM bookings WHERE UPPER(ref)=? AND registration=?").get(ref, reg);
      if (!row) return notFound(res);
      return json(res, 200, row);
    }

    // --- auth ---
    if (method === "POST" && pathname === "/api/login") {
      const body = await readBody(req);
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const user = db.prepare("SELECT * FROM users WHERE username=?").get(username);
      if (!user || !verifyPassword(password, user.pass_hash)) return json(res, 401, { error: "Invalid username or password" });
      const { token, expires } = createSession(user.username, user.role);
      audit(user.username, "login", "user", user.id, null);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": `ff_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${12 * 60 * 60}`
      });
      return res.end(JSON.stringify({ ok: true, user: { username: user.username, role: user.role }, expires }));
    }
    if (method === "POST" && pathname === "/api/logout") {
      const { session, token } = getAuth(req);
      if (session) { audit(session.username, "logout", "user", null, null); deleteSession(token); }
      res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": "ff_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax" });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (method === "GET" && pathname === "/api/me") {
      const { session } = getAuth(req);
      if (!session) return json(res, 200, { user: null });
      return json(res, 200, { user: { username: session.username, role: session.role } });
    }

    // --- dashboard ---
    if (method === "GET" && pathname === "/api/dashboard") {
      const auth = requireAuth(req, res, ["admin", "staff", "viewer"]); if (!auth) return;
      return json(res, 200, dashboardSummary());
    }

    // --- bookings (admin/staff) ---
    if (method === "GET" && pathname === "/api/bookings") {
      const auth = requireAuth(req, res, ["admin", "staff", "viewer"]); if (!auth) return;
      const status = String(url.searchParams.get("status") || "").trim();
      const q = String(url.searchParams.get("q") || "").trim();
      const conds = []; const args = {};
      if (status) { conds.push("status=@status"); args.status = status; }
      if (q) { conds.push("(ref LIKE @q OR registration LIKE @q OR driver_name LIKE @q OR driver_contact LIKE @q)"); args.q = `%${q}%`; }
      const where = conds.length ? "WHERE " + conds.join(" AND ") : "";
      const rows = db.prepare(`SELECT * FROM bookings ${where} ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'confirmed' THEN 1 ELSE 2 END, created_at DESC LIMIT 300`).all(args);
      return json(res, 200, rows);
    }

    const bookingMatch = pathname.match(/^\/api\/bookings\/(\d+)$/);
    if (bookingMatch) {
      const id = Number(bookingMatch[1]);
      if (method === "GET") {
        const auth = requireAuth(req, res, ["admin", "staff", "viewer"]); if (!auth) return;
        const row = db.prepare("SELECT * FROM bookings WHERE id=?").get(id);
        if (!row) return notFound(res);
        return json(res, 200, row);
      }
      if (method === "PUT") {
        const auth = requireAuth(req, res, ["admin", "staff"]); if (!auth) return;
        const b = await readBody(req);
        const row = db.prepare("SELECT * FROM bookings WHERE id=?").get(id);
        if (!row) return notFound(res);
        const status = String(b.status || row.status);
        if (!['pending','confirmed','completed','cancelled'].includes(status)) return badRequest(res, "Invalid status");
        const confirmed_date = b.confirmed_date ? String(b.confirmed_date).slice(0,10) : (row.confirmed_date || null);
        const admin_notes = b.admin_notes !== undefined ? String(b.admin_notes||"").trim() : row.admin_notes;
        let vehicle_id = row.vehicle_id;
        // on confirm/completed, ensure vehicle exists in register
        if (status === 'confirmed' || status === 'completed') {
          if (!vehicle_id) vehicle_id = findOrCreateVehicleForBooking(row);
          const bookingEmail = String(row.driver_email || "").trim();
          if (bookingEmail) db.prepare("UPDATE vehicles SET driver_contact=?, updated_at=? WHERE id=?").run(bookingEmail, nowIso(), vehicle_id);
        }
        db.prepare("UPDATE bookings SET status=?, confirmed_date=?, admin_notes=?, vehicle_id=?, updated_at=? WHERE id=?")
          .run(status, confirmed_date, admin_notes || null, vehicle_id || null, nowIso(), id);
        audit(auth.username, "update", "booking", id, `${row.ref} -> ${status}${confirmed_date ? ' '+confirmed_date : ''}`);
        const updated = db.prepare("SELECT * FROM bookings WHERE id=?").get(id);
        return json(res, 200, updated);
      }
    }

    // --- partners ---
    if (method === "GET" && pathname === "/api/partners") {
      const auth = requireAuth(req, res, ["admin", "staff", "viewer"]); if (!auth) return;
      const rows = db.prepare("SELECT * FROM partners ORDER BY active DESC, name ASC").all();
      return json(res, 200, rows);
    }
    if (method === "POST" && pathname === "/api/partners") {
      const auth = requireAuth(req, res, ["admin"]); if (!auth) return;
      const b = await readBody(req);
      const name = String(b.name || "").trim();
      if (!name) return badRequest(res, "Partner name is required");
      try {
        const info = db.prepare(`INSERT INTO partners (name, contact_name, contact_email, contact_phone, preferred_channel, agreement_note, active, created_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(name, b.contact_name||null, b.contact_email||null, b.contact_phone||null, b.preferred_channel||"email", b.agreement_note||null, b.active===0?0:1, nowIso());
        audit(auth.username, "create", "partner", info.lastInsertRowid, name);
        return json(res, 201, { id: Number(info.lastInsertRowid) });
      } catch (e) {
        if (String(e.message).includes("UNIQUE")) return badRequest(res, "Partner name already exists");
        throw e;
      }
    }
    if (method === "PUT" && pathname.startsWith("/api/partners/")) {
      const auth = requireAuth(req, res, ["admin"]); if (!auth) return;
      const id = Number(pathname.split("/").pop());
      const b = await readBody(req);
      const name = String(b.name || "").trim();
      if (!name) return badRequest(res, "Partner name is required");
      const r = db.prepare(`UPDATE partners SET name=?, contact_name=?, contact_email=?, contact_phone=?, preferred_channel=?, agreement_note=?, active=? WHERE id=?`)
        .run(name, b.contact_name||null, b.contact_email||null, b.contact_phone||null, b.preferred_channel||"email", b.agreement_note||null, b.active?1:0, id);
      if (r.changes === 0) return notFound(res);
      audit(auth.username, "update", "partner", id, name);
      return json(res, 200, { ok: true });
    }

    // --- vehicles ---
    if (method === "GET" && pathname === "/api/vehicles") {
      const auth = requireAuth(req, res, ["admin", "staff", "viewer"]); if (!auth) return;
      const filters = {
        partner_id: url.searchParams.get("partner_id") || "",
        status: url.searchParams.get("status") || "",
        q: url.searchParams.get("q") || "",
        active: url.searchParams.get("active") ?? "1",
        advanceDays: url.searchParams.get("advanceDays") || 30,
        graceDays: url.searchParams.get("graceDays") || 0,
      };
      const rows = listVehicles(filters);
      for (const v of rows) { if (["Due soon","Due","Overdue"].includes(v.status)) maybeCreateReminder(v, auth.username); }
      return json(res, 200, rows);
    }

    if (method === "POST" && pathname === "/api/vehicles") {
      const auth = requireAuth(req, res, ["admin"]); if (!auth) return;
      const b = await readBody(req);
      const reg = normalizeReg(b.registration);
      if (!reg) return badRequest(res, "Registration number is required");
      const partnerId = b.partner_id ? Number(b.partner_id) : null;
      const consent = b.consent_partner_notify ? 1 : 0;
      try {
        const info = db.prepare(`INSERT INTO vehicles (registration, make_model, partner_id, driver_name, driver_contact, consent_partner_notify, consent_date, active, notes, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(reg, b.make_model||null, partnerId, b.driver_name||null, b.driver_contact||null, consent, b.consent_date|| (consent? new Date().toISOString().slice(0,10): null), b.active===0?0:1, b.notes||null, nowIso(), nowIso());
        audit(auth.username, "create", "vehicle", info.lastInsertRowid, reg);
        return json(res, 201, { id: Number(info.lastInsertRowid) });
      } catch (e) {
        if (String(e.message).includes("UNIQUE")) return badRequest(res, "An active vehicle with this registration already exists");
        throw e;
      }
    }

    const vehicleMatch = pathname.match(/^\/api\/vehicles\/(\d+)$/);
    if (vehicleMatch) {
      const id = Number(vehicleMatch[1]);
      if (method === "GET") {
        const auth = requireAuth(req, res, ["admin", "staff", "viewer"]); if (!auth) return;
        const v = getVehicleWithStatus(id);
        if (!v) return notFound(res);
        const washes = db.prepare("SELECT * FROM washes WHERE vehicle_id=? ORDER BY service_date DESC, id DESC").all(id);
        const notifs = db.prepare("SELECT * FROM notifications WHERE vehicle_id=? ORDER BY created_at DESC LIMIT 20").all(id);
        return json(res, 200, { ...v, washes, notifications: notifs });
      }
      if (method === "PUT") {
        const auth = requireAuth(req, res, ["admin"]); if (!auth) return;
        const b = await readBody(req);
        const reg = normalizeReg(b.registration);
        if (!reg) return badRequest(res, "Registration number is required");
        try {
          const r = db.prepare(`UPDATE vehicles SET registration=?, make_model=?, partner_id=?, driver_name=?, driver_contact=?, consent_partner_notify=?, consent_date=?, active=?, notes=?, updated_at=? WHERE id=?`)
            .run(reg, b.make_model||null, b.partner_id?Number(b.partner_id):null, b.driver_name||null, b.driver_contact||null, b.consent_partner_notify?1:0, b.consent_date||null, b.active?1:0, b.notes||null, nowIso(), id);
          if (r.changes === 0) return notFound(res);
          audit(auth.username, "update", "vehicle", id, reg);
          return json(res, 200, { ok: true });
        } catch (e) {
          if (String(e.message).includes("UNIQUE")) return badRequest(res, "An active vehicle with this registration already exists");
          throw e;
        }
      }
    }

    // --- washes ---
    if (method === "POST" && pathname === "/api/washes") {
      const auth = requireAuth(req, res, ["admin", "staff"]); if (!auth) return;
      const b = await readBody(req);
      const vehicleId = Number(b.vehicle_id);
      const serviceDate = String(b.service_date || "").slice(0, 10);
      if (!vehicleId || !/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) return badRequest(res, "vehicle_id and valid service_date (YYYY-MM-DD) are required");
      const v = db.prepare("SELECT id, registration, active FROM vehicles WHERE id=?").get(vehicleId);
      if (!v) return badRequest(res, "Vehicle not found");
      if (!v.active) return badRequest(res, "Vehicle is inactive");
      const priceCents = Math.round(Number(b.price_rands ?? 400) * 100);
      const info = db.prepare(`INSERT INTO washes (vehicle_id, service_date, service_type, price_cents, staff_user, receipt_ref, notes, evidence_note, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(vehicleId, serviceDate, b.service_type || "Deep wash (interior-focused)", priceCents, auth.username, b.receipt_ref||null, b.notes||null, b.evidence_note||null, nowIso());
      audit(auth.username, "create", "wash", info.lastInsertRowid, `${v.registration} ${serviceDate}`);
      const updated = getVehicleWithStatus(vehicleId);
      return json(res, 201, { id: Number(info.lastInsertRowid), vehicle: updated });
    }
    if (method === "GET" && pathname === "/api/washes") {
      const auth = requireAuth(req, res, ["admin", "staff", "viewer"]); if (!auth) return;
      const vehicleId = url.searchParams.get("vehicle_id");
      const rows = vehicleId
        ? db.prepare(`SELECT w.*, v.registration FROM washes w JOIN vehicles v ON v.id=w.vehicle_id WHERE w.vehicle_id=? ORDER BY w.service_date DESC, w.id DESC`).all(Number(vehicleId))
        : db.prepare(`SELECT w.*, v.registration FROM washes w JOIN vehicles v ON v.id=w.vehicle_id ORDER BY w.service_date DESC, w.id DESC LIMIT 200`).all();
      return json(res, 200, rows);
    }

    // --- notifications ---
    if (method === "GET" && pathname === "/api/notifications") {
      const auth = requireAuth(req, res, ["admin", "staff", "viewer"]); if (!auth) return;
      const rows = db.prepare(`SELECT n.*, v.registration, p.name as partner_name FROM notifications n
        JOIN vehicles v ON v.id=n.vehicle_id LEFT JOIN partners p ON p.id=v.partner_id
        ORDER BY n.created_at DESC LIMIT 200`).all();
      return json(res, 200, rows);
    }
    if (method === "GET" && pathname === "/api/email-reminders/config") {
      const auth = requireAuth(req, res, ["admin", "staff", "viewer"]); if (!auth) return;
      const cfg = smtpConfig();
      const mode = emailMode();
      return json(res, 200, { configured: !!cfg, mode, ready: mode === "outbox" || !!cfg, from: cfg && mode === "smtp" ? cfg.from : "FleetFresh local outbox" });
    }
    if (method === "GET" && pathname === "/api/email-outbox") {
      const auth = requireAuth(req, res, ["admin", "staff"]); if (!auth) return;
      return json(res, 200, readOutbox().slice(0, 100));
    }
    if (method === "POST" && pathname === "/api/email-reminders/send-due") {
      const auth = requireAuth(req, res, ["admin", "staff"]); if (!auth) return;
      syncBookingEmailsToVehicles();
      const vehicles = listVehicles({ active: "1" });
      let sent = 0, queued = 0, failed = 0, skipped = 0;
      const details = [];
      for (const v of vehicles) {
        const full = getVehicleWithStatus(v.id);
        const r = await sendOwnerEmailIfDue(full, auth.username);
        if (r.ok && r.mode === "outbox") { queued++; details.push(`${v.registration}: saved to outbox`); }
        else if (r.ok) { sent++; details.push(`${v.registration}: sent`); }
        else if (r.reason) skipped++;
        else { failed++; details.push(`${v.registration}: ${r.error || "failed"}`); }
      }
      audit(auth.username, "send_email_reminders", "notifications", null, `sent=${sent} queued=${queued} failed=${failed} skipped=${skipped}`);
      return json(res, 200, { ok: true, sent, queued, failed, skipped, details });
    }
    if (method === "POST" && pathname === "/api/email-reminders/send-test") {
      const auth = requireAuth(req, res, ["admin"]); if (!auth) return;
      const b = await readBody(req);
      const to = String(b.to || "").trim();
      if (!to) return badRequest(res, "Recipient email is required");
      const result = await sendMail({ to, subject: "FleetFresh test email", text: "This is a test email from FleetFresh. If you received it, email reminders are configured correctly." });
      audit(auth.username, "test_email", "notifications", null, `${to}: ${result.ok ? "sent" : result.error}`);
      return json(res, result.ok ? 200 : 400, result);
    }
    if (method === "POST" && pathname === "/api/notifications/generate") {
      const auth = requireAuth(req, res, ["admin", "staff"]); if (!auth) return;
      const rows = listVehicles({ active: "1" });
      let created = 0;
      for (const v of rows) {
        const before = db.prepare("SELECT COUNT(*) as c FROM notifications").get().c;
        maybeCreateReminder(getVehicleWithStatus(v.id), auth.username);
        const after = db.prepare("SELECT COUNT(*) as c FROM notifications").get().c;
        created += (after - before);
      }
      audit(auth.username, "generate", "notifications", null, `created=${created}`);
      return json(res, 200, { ok: true, created });
    }

    // --- export ---
    if (method === "GET" && pathname === "/api/export/vehicles.csv") {
      const auth = requireAuth(req, res, ["admin", "staff", "viewer"]); if (!auth) return;
      const rows = listVehicles({ active: url.searchParams.get("active") ?? "1", partner_id: url.searchParams.get("partner_id") || "", status: url.searchParams.get("status") || "", q: url.searchParams.get("q") || "" });
      const header = ["registration","make_model","partner","driver_name","driver_contact","consent_partner_notify","status","last_wash_date","next_due_date","active"];
      const lines = [header.join(",")];
      for (const r of rows) {
        lines.push([r.registration, r.make_model, r.partner_name, r.driver_name, r.driver_contact, r.consent_partner_notify ? "yes":"no", r.status, r.lastWashDate || "", r.nextDueDate || "", r.active?"yes":"no"].map(csvEscape).join(","));
      }
      const body = lines.join("\n");
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=\"fleetfresh-vehicles.csv\"" });
      return res.end(body);
    }

    // --- users (admin minimal) ---
    if (method === "GET" && pathname === "/api/users") {
      const auth = requireAuth(req, res, ["admin"]); if (!auth) return;
      const rows = db.prepare("SELECT id, username, role, created_at FROM users ORDER BY username").all();
      return json(res, 200, rows);
    }
    if (method === "POST" && pathname === "/api/users") {
      const auth = requireAuth(req, res, ["admin"]); if (!auth) return;
      const b = await readBody(req);
      const username = String(b.username || "").trim();
      const password = String(b.password || "");
      const role = String(b.role || "viewer");
      if (!username || password.length < 6) return badRequest(res, "username and password (>=6 chars) required");
      if (!["admin","staff","viewer"].includes(role)) return badRequest(res, "invalid role");
      try {
        const info = db.prepare("INSERT INTO users (username, pass_hash, role, created_at) VALUES (?,?,?,?)")
          .run(username, hashPassword(password), role, nowIso());
        audit(auth.username, "create", "user", info.lastInsertRowid, `${username} (${role})`);
        return json(res, 201, { id: Number(info.lastInsertRowid) });
      } catch (e) {
        if (String(e.message).includes("UNIQUE")) return badRequest(res, "Username already exists");
        throw e;
      }
    }

    // --- static ---
    if (method === "GET") return serveStatic(req, res, pathname);
    return notFound(res);
  } catch (e) {
    console.error(e);
    if (e.message === "Invalid JSON" || e.message === "Body too large") return badRequest(res, e.message);
    return json(res, 500, { error: "Internal server error" });
  }
});

server.listen(PORT, () => {
  syncBookingEmailsToVehicles();
  console.log(`FleetFresh running at http://localhost:${PORT}`);
  if (emailMode() === "outbox" || smtpConfig()) {
    setInterval(async () => {
      try {
        const vehicles = listVehicles({ active: "1" });
        for (const v of vehicles) await sendOwnerEmailIfDue(getVehicleWithStatus(v.id), "system");
      } catch (e) { console.error("scheduled email reminder error", e.message); }
    }, 1000 * 60 * 60 * 24);
  }
});
