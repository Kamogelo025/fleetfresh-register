(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  let me = null;
  let partnersCache = [];
  let vehiclesCache = [];
  let emailDeliveryMode = "outbox";

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
  }
  function fmtDate(d) { return d ? String(d).slice(0,10) : "-"; }
  function mailtoLink(to, subject, body) {
    const addr = encodeURIComponent(String(to || "").trim()).replace(/%40/g, "@").replace(/%2C/g, ",");
    return `mailto:${addr}?subject=${encodeURIComponent(String(subject || ""))}&body=${encodeURIComponent(String(body || ""))}`;
  }
  function badge(status) {
    const map = {
      "Washed": "badge-washed", "Due soon": "badge-due-soon", "Due": "badge-due", "Overdue": "badge-overdue",
      "Needs baseline wash": "badge-baseline", "Paused / inactive": "badge-paused",
      "pending": "badge-due-soon", "confirmed": "badge-washed", "completed": "badge-baseline", "cancelled": "badge-paused"
    };
    return `<span class="badge ${map[status] || "badge-paused"}">${esc(status)}</span>`;
  }
  async function api(path, opts = {}) {
    const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) throw new Error((data && data.error) || res.statusText || "Request failed");
    return data;
  }
  function show(el, yes) { if (el) el.classList.toggle("hidden", !yes); }
  function setMsg(el, text, ok) { if (!el) return; el.textContent = text || ""; el.className = "msg " + (ok ? "ok" : (text ? "err" : "")); }

  function canAdmin() { return me && me.role === "admin"; }
  function canManageBookings() { return me && (me.role === "admin" || me.role === "staff"); }
  function canWriteWash() { return me && (me.role === "admin" || me.role === "staff"); }

  function applyRoleUI() {
    $$(".admin-only").forEach(el => {
      const isTab = el.classList.contains("tab");
      el.classList.toggle("hidden", !canAdmin());
      if (isTab && !canAdmin() && el.classList.contains("active")) switchTab("dashboard");
    });
    $("#userBadge").textContent = me ? `${me.username} (${me.role})` : "";
    show($("#userBadge"), !!me);
    show($("#logoutBtn"), !!me);
    show($("#publicNav"), !me);
  }

  function switchTab(name) {
    $$(".tab").forEach(t => t.classList.toggle("active", t.dataset.tab === name));
    $$(".tab-panel").forEach(p => p.classList.toggle("hidden", p.id !== `tab-${name}`));
    if (name === "dashboard") loadDashboard();
    if (name === "bookings") loadBookings();
    if (name === "vehicles") { loadPartners().then(loadVehicles); }
    if (name === "partners") loadPartnersTable();
    if (name === "notifications") { loadEmailConfig(); loadNotifications(); }
    if (name === "users") loadUsers();
  }

  function showApp(yes) {
    show($("#landingView"), !yes);
    show($("#appView"), yes);
    if (yes) window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // --- auth ---
  async function checkAuth() {
    const data = await api("/api/me");
    me = data.user;
    applyRoleUI();
    if (me) { showApp(true); switchTab("dashboard"); }
    else { showApp(false); }
  }

  $("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#loginError").textContent = "";
    const fd = new FormData(e.target);
    try {
      const data = await api("/api/login", { method: "POST", body: JSON.stringify({ username: fd.get("username"), password: fd.get("password") }) });
      me = data.user;
      e.target.reset();
      applyRoleUI();
      showApp(true);
      switchTab("dashboard");
    } catch (err) { $("#loginError").textContent = err.message; }
  });
  $("#logoutBtn").addEventListener("click", async () => {
    await api("/api/logout", { method: "POST", body: "{}" }).catch(() => {});
    me = null; applyRoleUI(); showApp(false);
  });

  $("#staffLoginBtn").addEventListener("click", () => { $("#staff-login").scrollIntoView({ behavior: "smooth" }); $("#loginForm input[name=username]").focus(); });
  $("#brandHome").addEventListener("click", () => { if (!me) window.scrollTo({ top: 0, behavior: "smooth" }); });
  $("#brandHome").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#brandHome").click(); });

  $$(".tab").forEach(t => t.addEventListener("click", () => switchTab(t.dataset.tab)));

  // --- public booking ---
  $("#publicBookingForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(fd.entries());
    const msg = $("#bookingFormMsg");
    setMsg(msg, "Submitting...", true);
    try {
      const r = await api("/api/public/bookings", { method: "POST", body: JSON.stringify(body) });
      e.target.reset();
      setMsg(msg, `Booking submitted! Your reference is ${r.ref}. Save it to check your status.`, true);
    } catch (err) { setMsg(msg, err.message, false); }
  });

  $("#checkBookingForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const ref = String(fd.get("ref") || "").trim();
    const registration = String(fd.get("registration") || "").trim();
    const msg = $("#checkBookingMsg");
    const box = $("#bookingStatusResult");
    setMsg(msg, "Checking...", true);
    box.classList.add("hidden");
    try {
      const b = await api(`/api/public/bookings?ref=${encodeURIComponent(ref)}&registration=${encodeURIComponent(registration)}`);
      setMsg(msg, "", true);
      box.classList.remove("hidden");
      box.innerHTML = `
        <div class="result-head"><strong>${esc(b.ref)}</strong> ${badge(b.status)}</div>
        <div class="detail-grid">
          <div class="detail-item"><div class="k">Driver</div><div class="v">${esc(b.driver_name)}</div></div>
          <div class="detail-item"><div class="k">Vehicle</div><div class="v mono">${esc(b.registration)}</div></div>
          <div class="detail-item"><div class="k">Preferred date</div><div class="v">${fmtDate(b.preferred_date)}</div></div>
          <div class="detail-item"><div class="k">Confirmed date</div><div class="v">${fmtDate(b.confirmed_date)}</div></div>
        </div>
        ${b.admin_notes ? `<div class="inline-note"><strong>Message:</strong> ${esc(b.admin_notes)}</div>` : `<p class="muted small-note">If pending, admin will confirm a suitable date soon.</p>`}
      `;
    } catch (err) { setMsg(msg, err.message, false); }
  });

  // --- dashboard ---
  async function loadDashboard() {
    try {
      const d = await api("/api/dashboard");
      $("#statTotal").textContent = d.totalActive;
      $("#statWashed").textContent = d.counts["Washed"] || 0;
      $("#statDueSoon").textContent = d.counts["Due soon"] || 0;
      $("#statDue").textContent = d.counts["Due"] || 0;
      $("#statOverdue").textContent = d.counts["Overdue"] || 0;
      $("#statBaseline").textContent = d.counts["Needs baseline wash"] || 0;
      $("#statMonthWashes").textContent = d.washesThisMonth;
      $("#statPendingBookings").textContent = d.pendingBookings || 0;
      const rows = await api("/api/vehicles?active=1");
      const attention = rows.filter(v => ["Needs baseline wash","Due soon","Due","Overdue"].includes(v.status));
      $("#attentionBody").innerHTML = attention.length ? attention.map(v => `
        <tr>
          <td class="mono">${esc(v.registration)}</td>
          <td>${esc(v.partner_name || "-")}</td>
          <td>${badge(v.status)}</td>
          <td>${fmtDate(v.lastWashDate)}</td>
          <td>${fmtDate(v.nextDueDate)}</td>
          <td class="actions"><button class="btn small" data-view="${v.id}">View</button></td>
        </tr>`).join("") : `<tr><td colspan="6" class="empty">No vehicles need attention.</td></tr>`;
      $("#attentionBody").querySelectorAll("[data-view]").forEach(b => b.addEventListener("click", () => openVehicle(Number(b.dataset.view))));
    } catch (e) { $("#attentionBody").innerHTML = `<tr><td colspan="6" class="error">${esc(e.message)}</td></tr>`; }
  }
  $("#refreshDashBtn").addEventListener("click", loadDashboard);

  // --- bookings admin ---
  async function loadBookings() {
    try {
      const params = new URLSearchParams();
      const q = $("#bSearch").value.trim();
      const status = $("#bStatus").value;
      if (q) params.set("q", q);
      if (status) params.set("status", status);
      const rows = await api(`/api/bookings?${params.toString()}`);
      $("#bookingsBody").innerHTML = rows.length ? rows.map(b => `
        <tr>
          <td class="mono">${esc(b.ref)}</td>
          <td>${esc(b.driver_name)}<div class="muted" style="font-size:.78rem">${esc(b.driver_contact||"")}</div></td>
          <td class="mono">${esc(b.registration)}<div class="muted" style="font-size:.78rem">${esc(b.make_model||"")}</div></td>
          <td>${fmtDate(b.preferred_date)}</td>
          <td>${fmtDate(b.confirmed_date)}</td>
          <td>${badge(b.status)}</td>
          <td class="actions">
            <button class="btn small" data-booking="${b.id}">${canManageBookings() ? "View / Set slot" : "View"}</button>
          </td>
        </tr>`).join("") : `<tr><td colspan="7" class="empty">No booking requests found.</td></tr>`;
      $("#bookingsBody").querySelectorAll("[data-booking]").forEach(btn => btn.addEventListener("click", () => openBooking(Number(btn.dataset.booking))));
    } catch (e) { $("#bookingsBody").innerHTML = `<tr><td colspan="7" class="error">${esc(e.message)}</td></tr>`; }
  }
  $("#refreshBookingsBtn").addEventListener("click", loadBookings);
  $("#bFilterBtn").addEventListener("click", loadBookings);
  $("#bSearch").addEventListener("keydown", (e) => { if (e.key === "Enter") loadBookings(); });

  async function openBooking(id) {
    try {
      const b = await api(`/api/bookings/${id}`);
      openModal(`Booking ${b.ref}`, `
        <div class="detail-grid">
          <div class="detail-item"><div class="k">Status</div><div class="v">${badge(b.status)}</div></div>
          <div class="detail-item"><div class="k">Reference</div><div class="v mono">${esc(b.ref)}</div></div>
          <div class="detail-item"><div class="k">Driver</div><div class="v">${esc(b.driver_name)}</div></div>
          <div class="detail-item"><div class="k">Contact</div><div class="v">${esc(b.driver_contact || "-")}</div></div>
          <div class="detail-item"><div class="k">Email</div><div class="v">${esc(b.driver_email || "-")}</div></div>
          <div class="detail-item"><div class="k">Registration</div><div class="v mono">${esc(b.registration)}</div></div>
          <div class="detail-item"><div class="k">Vehicle</div><div class="v">${esc(b.make_model || "-")}</div></div>
          <div class="detail-item"><div class="k">Partner</div><div class="v">${esc(b.partner_name || "-")}</div></div>
          <div class="detail-item"><div class="k">Preferred date</div><div class="v">${fmtDate(b.preferred_date)}</div></div>
          <div class="detail-item"><div class="k">Confirmed date</div><div class="v">${fmtDate(b.confirmed_date)}</div></div>
          <div class="detail-item"><div class="k">Service</div><div class="v">${esc(b.service_type || "-")}</div></div>
          <div class="detail-item"><div class="k">Submitted</div><div class="v">${fmtDate(b.created_at)}</div></div>
        </div>
        ${b.notes ? `<div class="inline-note"><strong>Driver notes:</strong> ${esc(b.notes)}</div>` : ""}
        ${canManageBookings() ? `
        <form id="bookingManageForm" class="form-grid two" style="margin-top:18px">
          <label>Booking status
            <select name="status">
              ${['pending','confirmed','completed','cancelled'].map(s => `<option value="${s}" ${b.status===s?'selected':''}>${s}</option>`).join('')}
            </select>
          </label>
          <label>Confirmed slot / date <input name="confirmed_date" type="date" value="${esc((b.confirmed_date||'').slice(0,10))}"></label>
          <label style="grid-column:1/-1">Admin message / note <textarea name="admin_notes" placeholder="Message to driver (e.g. confirmed slot/time, what to bring)">${esc(b.admin_notes||'')}</textarea></label>
          <div class="form-actions" style="grid-column:1/-1">
            <button type="submit" class="btn btn-primary">Confirm Slot & Save</button>
            ${b.status !== 'confirmed' ? `<button type="button" class="btn" id="quickConfirmBooking">Accept & Confirm Slot</button>` : ""}
            <span id="bookingManageMsg" class="msg"></span>
          </div>
        </form>
        <p class="muted small-note">Set a suitable date, then confirm. Confirming links/creates the vehicle in the register. The driver can see the confirmed slot via booking reference.</p>
        ` : `<div class="inline-note">You have read-only access.</div>`}
      `);
      const form = $("#bookingManageForm");
      if (form) {
        const submitBooking = async (body) => {
          await api(`/api/bookings/${id}`, { method:"PUT", body: JSON.stringify(body) });
          setMsg($("#bookingManageMsg"), "Booking updated. Driver can check status with their reference.", true);
          await loadBookings();
          await loadDashboard();
          setTimeout(closeModal, 400);
        };
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const fd = new FormData(form);
          const body = Object.fromEntries(fd.entries());
          try { await submitBooking(body); } catch (err) { setMsg($("#bookingManageMsg"), err.message, false); }
        });
        const quick = $("#quickConfirmBooking");
        if (quick) quick.addEventListener("click", async () => {
          const fd = new FormData(form);
          const body = Object.fromEntries(fd.entries());
          body.status = "confirmed";
          if (!body.confirmed_date) { setMsg($("#bookingManageMsg"), "Pick a confirmed slot/date first.", false); return; }
          try { await submitBooking(body); } catch (err) { setMsg($("#bookingManageMsg"), err.message, false); }
        });
      }
    } catch (e) { openModal("Error", `<p class="error">${esc(e.message)}</p>`); }
  }
  // --- partners ---
  async function loadPartners() {
    partnersCache = await api("/api/partners");
    const sel = $("#vPartnerFilter");
    const val = sel.value;
    sel.innerHTML = `<option value="">All partners</option>` + partnersCache.filter(p=>p.active).map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join("");
    sel.value = val;
    return partnersCache;
  }
  async function loadPartnersTable() {
    try {
      const rows = await loadPartners();
      $("#partnersBody").innerHTML = rows.length ? rows.map(p => `
        <tr>
          <td>${esc(p.name)}</td>
          <td>${esc(p.contact_name || "-")}</td>
          <td>${esc(p.contact_email || "-")}</td>
          <td>${esc(p.contact_phone || "-")}</td>
          <td>${esc(p.preferred_channel || "-")}</td>
          <td>${p.active ? '<span class="pill">Active</span>' : '<span class="pill">Inactive</span>'}</td>
          <td class="actions">${canAdmin() ? `<button class="btn small" data-edit-partner="${p.id}">Edit</button>` : ''}</td>
        </tr>`).join("") : `<tr><td colspan="7" class="empty">No partners yet.</td></tr>`;
      $("#partnersBody").querySelectorAll("[data-edit-partner]").forEach(b => b.addEventListener("click", () => openPartnerForm(Number(b.dataset.editPartner))));
    } catch (e) { $("#partnersBody").innerHTML = `<tr><td colspan="7" class="error">${esc(e.message)}</td></tr>`; }
  }

  function openPartnerForm(id) {
    const p = id ? partnersCache.find(x => x.id === id) : null;
    openModal(id ? "Edit partner" : "Add partner", `
      <form id="partnerForm" class="form-grid two">
        <label>Partner name <input name="name" required value="${esc(p?.name||"")}" placeholder="E-hailing company / fleet operator"></label>
        <label>Contact name <input name="contact_name" value="${esc(p?.contact_name||"")}"></label>
        <label>Contact email <input name="contact_email" type="email" value="${esc(p?.contact_email||"")}"></label>
        <label>Contact phone <input name="contact_phone" value="${esc(p?.contact_phone||"")}"></label>
        <label>Preferred channel
          <select name="preferred_channel">
            ${["email","sms","whatsapp","phone"].map(c => `<option value="${c}" ${p?.preferred_channel===c?"selected":""}>${c}</option>`).join("")}
          </select>
        </label>
        <label>Active
          <select name="active"><option value="1" ${(p?.active??1)?"selected":""}>Active</option><option value="0" ${p && !p.active?"selected":""}>Inactive</option></select>
        </label>
        <label style="grid-column:1/-1">Agreement / note <textarea name="agreement_note" placeholder="Participation agreement, notice procedure, etc.">${esc(p?.agreement_note||"")}</textarea></label>
        <div class="form-actions" style="grid-column:1/-1">
          <button type="submit" class="btn btn-primary">Save partner</button>
          <span id="partnerMsg" class="msg"></span>
        </div>
      </form>
    `);
    $("#partnerForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const body = Object.fromEntries(fd.entries());
      body.active = Number(body.active);
      const msg = $("#partnerMsg");
      try {
        if (id) await api(`/api/partners/${id}`, { method:"PUT", body: JSON.stringify(body) });
        else await api("/api/partners", { method:"POST", body: JSON.stringify(body) });
        setMsg(msg, "Saved.", true);
        await loadPartners();
        await loadPartnersTable();
        setTimeout(closeModal, 350);
      } catch (err) { setMsg(msg, err.message, false); }
    });
  }
  $("#newPartnerBtn").addEventListener("click", () => openPartnerForm(null));

  // --- vehicles ---
  async function loadVehicles() {
    const params = new URLSearchParams();
    const q = $("#vSearch").value.trim();
    const status = $("#vStatus").value;
    const partner = $("#vPartnerFilter").value;
    const active = $("#vActive").value;
    if (q) params.set("q", q);
    if (status) params.set("status", status);
    if (partner) params.set("partner_id", partner);
    if (active !== "") params.set("active", active); else params.set("active", "");
    try {
      vehiclesCache = await api(`/api/vehicles?${params.toString()}`);
      $("#vehiclesBody").innerHTML = vehiclesCache.length ? vehiclesCache.map(v => `
        <tr>
          <td class="mono">${esc(v.registration)}</td>
          <td>${esc(v.make_model || "-")}</td>
          <td>${esc(v.partner_name || "-")}</td>
          <td>${esc(v.driver_name || "-")}<div class="muted" style="font-size:.78rem">${esc(v.driver_contact||"")}</div></td>
          <td>${badge(v.status)}</td>
          <td>${fmtDate(v.lastWashDate)}</td>
          <td>${fmtDate(v.nextDueDate)}</td>
          <td class="actions">
            <button class="btn small" data-view="${v.id}">View</button>
            ${canWriteWash() && v.active ? `<button class="btn small" data-wash="${v.id}">Log wash</button>` : ""}
            ${canAdmin() ? `<button class="btn small" data-edit="${v.id}">Edit</button>` : ""}
          </td>
        </tr>`).join("") : `<tr><td colspan="8" class="empty">No vehicles found.</td></tr>`;
      $("#vehiclesBody").querySelectorAll("[data-view]").forEach(b => b.addEventListener("click", () => openVehicle(Number(b.dataset.view))));
      $("#vehiclesBody").querySelectorAll("[data-wash]").forEach(b => b.addEventListener("click", () => openWashForm(Number(b.dataset.wash))));
      $("#vehiclesBody").querySelectorAll("[data-edit]").forEach(b => b.addEventListener("click", () => openVehicleForm(Number(b.dataset.edit))));
    } catch (e) { $("#vehiclesBody").innerHTML = `<tr><td colspan="8" class="error">${esc(e.message)}</td></tr>`; }
  }
  $("#vFilterBtn").addEventListener("click", loadVehicles);
  $("#vSearch").addEventListener("keydown", (e) => { if (e.key === "Enter") loadVehicles(); });
  $("#exportCsvBtn").addEventListener("click", () => {
    const params = new URLSearchParams();
    const q = $("#vSearch").value.trim();
    const status = $("#vStatus").value;
    const partner = $("#vPartnerFilter").value;
    const active = $("#vActive").value;
    if (q) params.set("q", q); if (status) params.set("status", status); if (partner) params.set("partner_id", partner);
    if (active !== "") params.set("active", active);
    window.location = "/api/export/vehicles.csv?" + params.toString();
  });

  function openVehicleForm(id) {
    const v = id ? vehiclesCache.find(x => x.id === id) : null;
    const render = (veh) => {
      const p = veh || {};
      openModal(id ? "Edit vehicle" : "Add vehicle", `
        <form id="vehicleForm" class="form-grid two">
          <label>Registration number * <input name="registration" required value="${esc(p.registration||"")}" placeholder="e.g. CA 123-456"></label>
          <label>Make / model <input name="make_model" value="${esc(p.make_model||"")}" placeholder="Optional"></label>
          <label>Partner / fleet operator
            <select name="partner_id">
              <option value="">(none)</option>
              ${partnersCache.filter(x=>x.active || x.id===p.partner_id).map(x => `<option value="${x.id}" ${p.partner_id==x.id?"selected":""}>${esc(x.name)}${x.active?"":" (inactive)"}</option>`).join("")}
            </select>
          </label>
          <label>Active
            <select name="active"><option value="1" ${(p.active??1)?"selected":""}>Active</option><option value="0" ${p && !p.active?"selected":""}>Paused / inactive</option></select>
          </label>
          <label>Driver / owner name <input name="driver_name" value="${esc(p.driver_name||"")}"></label>
          <label>Driver contact (phone/email) <input name="driver_contact" value="${esc(p.driver_contact||"")}"></label>
          <label style="grid-column:1/-1" class="check-row">
            <input type="checkbox" name="consent_partner_notify" value="1" ${p.consent_partner_notify?"checked":""}>
            <span>Driver/owner has consented to sharing wash status with the affiliated partner for this programme. <span class="field-hint">Record consent date when applicable.</span></span>
          </label>
          <label>Consent date <input name="consent_date" type="date" value="${esc((p.consent_date||"").slice(0,10))}"></label>
          <label>Notes <input name="notes" value="${esc(p.notes||"")}" placeholder="Optional operational note"></label>
          <div class="form-actions" style="grid-column:1/-1">
            <button type="submit" class="btn btn-primary">Save vehicle</button>
            <span id="vehicleMsg" class="msg"></span>
          </div>
        </form>
        <div class="inline-note">New vehicles start as <strong>Needs baseline wash</strong> until a qualifying deep wash is logged. The six-month cycle resets from each completed wash date.</div>
      `);
      $("#vehicleForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const body = Object.fromEntries(fd.entries());
        body.consent_partner_notify = fd.get("consent_partner_notify") ? 1 : 0;
        body.active = Number(body.active);
        const msg = $("#vehicleMsg");
        try {
          if (id) await api(`/api/vehicles/${id}`, { method:"PUT", body: JSON.stringify(body) });
          else await api("/api/vehicles", { method:"POST", body: JSON.stringify(body) });
          setMsg(msg, "Saved.", true);
          await loadVehicles();
          setTimeout(closeModal, 350);
        } catch (err) { setMsg(msg, err.message, false); }
      });
    };
    if (id && !v) {
      api(`/api/vehicles/${id}`).then(render).catch(e => openModal("Error", `<p class="error">${esc(e.message)}</p>`));
    } else {
      render(v);
    }
  }
  $("#newVehicleBtn").addEventListener("click", async () => { await loadPartners(); openVehicleForm(null); });

  async function openVehicle(id) {
    try {
      const v = await api(`/api/vehicles/${id}`);
      openModal(`Vehicle ${v.registration}`, `
        <div class="detail-grid">
          <div class="detail-item"><div class="k">Status</div><div class="v">${badge(v.status)}</div></div>
          <div class="detail-item"><div class="k">Registration</div><div class="v mono">${esc(v.registration)}</div></div>
          <div class="detail-item"><div class="k">Make / model</div><div class="v">${esc(v.make_model || "-")}</div></div>
          <div class="detail-item"><div class="k">Partner</div><div class="v">${esc(v.partner_name || "-")}</div></div>
          <div class="detail-item"><div class="k">Driver / owner</div><div class="v">${esc(v.driver_name || "-")}</div></div>
          <div class="detail-item"><div class="k">Driver contact</div><div class="v">${esc(v.driver_contact || "-")}</div></div>
          <div class="detail-item"><div class="k">Partner notice consent</div><div class="v">${v.consent_partner_notify ? "Yes" : "No"} ${v.consent_date ? `( ${esc(v.consent_date.slice(0,10))} )` : ""}</div></div>
          <div class="detail-item"><div class="k">Last wash</div><div class="v">${fmtDate(v.lastWashDate)}</div></div>
          <div class="detail-item"><div class="k">Next due (6 months)</div><div class="v">${fmtDate(v.nextDueDate)}</div></div>
          <div class="detail-item"><div class="k">Active</div><div class="v">${v.active ? "Yes" : "No (paused/inactive)"}</div></div>
        </div>
        ${v.notes ? `<div class="inline-note"><strong>Notes:</strong> ${esc(v.notes)}</div>` : ""}
        <div class="row-actions">
          ${canWriteWash() && v.active ? `<button class="btn btn-primary" id="modalLogWash">Log qualifying wash</button>` : ""}
          ${canAdmin() ? `<button class="btn" id="modalEditVehicle">Edit vehicle</button>` : ""}
        </div>

        <h4 class="section-title">Service history</h4>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Service date</th><th>Type</th><th>Price</th><th>Staff</th><th>Receipt/ref</th><th>Notes</th></tr></thead>
            <tbody>
              ${(v.washes||[]).length ? v.washes.map(w => `
                <tr>
                  <td>${esc(w.service_date)}</td>
                  <td>${esc(w.service_type)}</td>
                  <td>R${(w.price_cents/100).toFixed(2)}</td>
                  <td>${esc(w.staff_user)}</td>
                  <td>${esc(w.receipt_ref || "-")}</td>
                  <td>${esc(w.notes || "-")}${w.evidence_note ? `<div class="muted" style="font-size:.78rem">Evidence: ${esc(w.evidence_note)}</div>`:""}</td>
                </tr>`).join("") : `<tr><td colspan="6" class="empty">No washes logged yet. Status is Needs baseline wash until first qualifying wash.</td></tr>`}
            </tbody>
          </table>
        </div>

        <h4 class="section-title">Recent reminder drafts</h4>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Date</th><th>Kind</th><th>Channel</th><th>Recipient</th><th>Status</th></tr></thead>
            <tbody>
              ${(v.notifications||[]).length ? v.notifications.map(n => `
                <tr><td>${esc(n.created_at.slice(0,10))}</td><td>${esc(n.kind)}</td><td>${esc(n.channel||"-")}</td><td>${esc(n.recipient||"-")}</td><td>${esc(n.status)}</td></tr>
              `).join("") : `<tr><td colspan="5" class="empty">No reminders drafted for this vehicle.</td></tr>`}
            </tbody>
          </table>
        </div>
      `);
      const lw = $("#modalLogWash"); if (lw) lw.addEventListener("click", () => { closeModal(); openWashForm(id); });
      const ev = $("#modalEditVehicle"); if (ev) ev.addEventListener("click", async () => { closeModal(); await loadPartners(); const fresh = await api(`/api/vehicles/${id}`); vehiclesCache = [fresh]; openVehicleForm(id); });
    } catch (e) { openModal("Error", `<p class="error">${esc(e.message)}</p>`); }
  }

  function openWashForm(vehicleId) {
    const v = vehiclesCache.find(x => x.id === vehicleId);
    const reg = v ? v.registration : `#${vehicleId}`;
    const today = new Date().toISOString().slice(0,10);
    openModal(`Log qualifying wash — ${reg}`, `
      <form id="washForm" class="form-grid two">
        <label>Service date * <input name="service_date" type="date" required value="${today}"></label>
        <label>Service type
          <select name="service_type">
            <option>Deep wash (interior-focused)</option>
            <option>Deep wash + basic exterior</option>
          </select>
        </label>
        <label>Price (R) <input name="price_rands" type="number" min="0" step="0.01" value="400.00"></label>
        <label>Receipt / reference <input name="receipt_ref" placeholder="e.g. FF-2026-0012"></label>
        <label style="grid-column:1/-1">Notes <textarea name="notes" placeholder="Checklist notes, exclusions, pre-existing damage noted, etc."></textarea></label>
        <label style="grid-column:1/-1">Evidence note (optional) <input name="evidence_note" placeholder="e.g. completion photo ref / signed checklist"></label>
        <div class="form-actions" style="grid-column:1/-1">
          <button type="submit" class="btn btn-primary">Save wash & update cycle</button>
          <span id="washMsg" class="msg"></span>
        </div>
      </form>
      <div class="inline-note">Saving records a <strong>qualifying completed wash</strong>. The vehicle status becomes <strong>Washed</strong> and the next due date is set to service date + 6 calendar months. Cancelled bookings do not reset the cycle.</div>
    `);
    $("#washForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const body = Object.fromEntries(fd.entries());
      body.vehicle_id = vehicleId;
      body.price_rands = Number(body.price_rands);
      const msg = $("#washMsg");
      try {
        const res = await api("/api/washes", { method:"POST", body: JSON.stringify(body) });
        setMsg(msg, `Saved. Next due: ${res.vehicle.nextDueDate || "-"}.`, true);
        await loadVehicles();
        setTimeout(() => { closeModal(); openVehicle(vehicleId); }, 500);
      } catch (err) { setMsg(msg, err.message, false); }
    });
  }

  // --- notifications ---
  function emailButtonLabel() {
    return emailDeliveryMode === "smtp" ? "Send due emails now" : "Prepare due email drafts";
  }

  async function loadEmailConfig() {
    try {
      const r = await api("/api/email-reminders/config");
      emailDeliveryMode = r.mode === "smtp" && r.configured ? "smtp" : "outbox";
      $("#emailConfigLine").textContent = emailDeliveryMode === "smtp"
        ? `Automatic email delivery is active. Sender: ${r.from}. Recipients are the driver emails from bookings.`
        : r.mode === "smtp"
          ? "SMTP mode is selected but not configured yet. Reminders are saved to the local outbox until SMTP credentials are added."
          : "Local outbox mode: draft reminders are saved here. Open a draft to send it from your email app; recipients are the driver emails from bookings.";
      $("#sendDueEmailsBtn").textContent = emailButtonLabel();
      $("#testEmailHeading").textContent = emailDeliveryMode === "smtp" ? "Send a test email (admin)" : "Prepare a test email draft (admin)";
      $("#testEmailBtn").textContent = emailDeliveryMode === "smtp" ? "Send test email" : "Prepare test draft";
      $("#outboxHelp").textContent = emailDeliveryMode === "smtp"
        ? "Saved drafts from outbox mode remain here. New reminders are sent automatically."
        : "Drafts are addressed to the driver email provided at booking. Click Open draft to send it from your email app.";
    } catch (e) { $("#emailConfigLine").textContent = "Could not load email configuration."; }
    await loadOutbox();
  }

  async function loadOutbox() {
    try {
      const rows = await api("/api/email-outbox");
      $("#outboxBody").innerHTML = rows.length ? rows.map(n => `
        <tr>
          <td>${esc((n.created_at || "").slice(0, 16).replace("T", " "))}</td>
          <td class="mono">${esc(n.to || "-")}</td>
          <td>${esc(n.subject || "-")}</td>
          <td style="min-width:280px; white-space:pre-wrap">${esc(n.text || "")}</td>
          <td><a class="btn small" href="${esc(mailtoLink(n.to, n.subject, n.text))}">Open draft</a></td>
        </tr>`).join("") : `<tr><td colspan="5" class="empty">No emails saved to the local outbox yet.</td></tr>`;
    } catch (e) { $("#outboxBody").innerHTML = `<tr><td colspan="5" class="error">${esc(e.message)}</td></tr>`; }
  }

  $("#sendDueEmailsBtn").addEventListener("click", async () => {
    const btn = $("#sendDueEmailsBtn");
    btn.disabled = true; btn.textContent = "Sending...";
    try {
      const r = await api("/api/email-reminders/send-due", { method:"POST", body:"{}" });
      btn.textContent = `Prepared ${r.queued || 0} draft(s), sent ${r.sent || 0}, failed ${r.failed || 0}`;
      await loadNotifications();
      await loadOutbox();
      setTimeout(() => { btn.disabled = false; btn.textContent = emailButtonLabel(); }, 1800);
    } catch (e) { btn.disabled = false; btn.textContent = emailButtonLabel(); alert(e.message); }
  });

  $("#testEmailForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msg = $("#testEmailMsg");
    try {
      const r = await api("/api/email-reminders/send-test", { method:"POST", body: JSON.stringify({ to: fd.get("to") }) });
      setMsg(msg, r.mode === "outbox" ? "Test draft saved to local outbox. Open it to send." : "Test email sent.", true);
      await loadOutbox();
      e.target.reset();
    } catch (err) { setMsg(msg, err.message, false); }
  });

  async function loadNotifications() {
    try {
      const rows = await api("/api/notifications");
      $("#notifsBody").innerHTML = rows.length ? rows.map(n => `
        <tr>
          <td>${esc(n.created_at.slice(0,10))}</td>
          <td class="mono">${esc(n.registration || "")}</td>
          <td>${esc(n.partner_name || "-")}</td>
          <td>${esc(n.kind)}</td>
          <td>${esc(n.channel || "-")}</td>
          <td>${esc(n.recipient || "-")}</td>
          <td style="min-width:280px">${esc(n.message)}</td>
          <td>${badge(n.status)}</td>
        </tr>`).join("") : `<tr><td colspan="8" class="empty">No reminders drafted yet. Reminders are created when vehicles are due soon/due/overdue.</td></tr>`;
    } catch (e) { $("#notifsBody").innerHTML = `<tr><td colspan="8" class="error">${esc(e.message)}</td></tr>`; }
  }
  $("#generateNotifsBtn").addEventListener("click", async () => {
    const btn = $("#generateNotifsBtn");
    btn.disabled = true; btn.textContent = "Generating...";
    try {
      const r = await api("/api/notifications/generate", { method:"POST", body: "{}" });
      await loadNotifications();
      btn.textContent = `Generated (${r.created} new)`;
      setTimeout(() => { btn.textContent = "Generate reminders now"; btn.disabled = false; }, 1500);
    } catch (e) { btn.textContent = "Generate reminders now"; btn.disabled = false; alert(e.message); }
  });

  // --- users ---
  async function loadUsers() {
    if (!canAdmin()) return;
    try {
      const rows = await api("/api/users");
      $("#usersBody").innerHTML = rows.map(u => `<tr><td>${esc(u.username)}</td><td>${esc(u.role)}</td><td>${esc((u.created_at||"").slice(0,10))}</td></tr>`).join("");
    } catch (e) { $("#usersBody").innerHTML = `<tr><td colspan="3" class="error">${esc(e.message)}</td></tr>`; }
  }
  $("#newUserForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(fd.entries());
    const msg = $("#userFormMsg");
    try {
      await api("/api/users", { method:"POST", body: JSON.stringify(body) });
      setMsg(msg, "User created.", true);
      e.target.reset();
      loadUsers();
    } catch (err) { setMsg(msg, err.message, false); }
  });

  // --- modal ---
  function openModal(title, html) {
    $("#modalTitle").textContent = title;
    $("#modalBody").innerHTML = html;
    $("#modal").classList.remove("hidden");
  }
  function closeModal() { $("#modal").classList.add("hidden"); $("#modalBody").innerHTML = ""; }
  $("#modalClose").addEventListener("click", closeModal);
  $("#modalBackdrop").addEventListener("click", closeModal);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

  // boot
  checkAuth().catch(e => {
    console.error(e);
    show($("#landingView"), true);
  });
})();
