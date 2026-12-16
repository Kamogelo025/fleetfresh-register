require("./env");
const fs = require("fs");
const net = require("net");
const path = require("path");
const tls = require("tls");

const outboxPath = path.join(__dirname, "..", "data", "email-outbox.jsonl");


function emailMode() {
  const mode = String(process.env.EMAIL_MODE || "").trim().toLowerCase();
  if (mode === "smtp" || mode === "outbox") return mode;
  return process.env.SMTP_HOST ? "smtp" : "outbox";
}

function smtpConfig() {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || (process.env.SMTP_SECURE === "true" || process.env.SMTP_PORT === "465" ? 465 : 587));
  const user = process.env.SMTP_USER || "";
  const pass = process.env.SMTP_PASS || "";
  const from = process.env.MAIL_FROM || user || "no-reply@fleetfresh.local";
  if (!host) return null;
  return { host, port, user, pass, from, secure: process.env.SMTP_SECURE === "true" || port === 465 };
}

function safeHeader(value) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

function buildMessage({ to, subject, text }) {
  const from = safeHeader(smtpConfig().from);
  const recipient = safeHeader(to);
  const title = safeHeader(subject);
  const safeText = String(text || "").replace(/\r?\n/g, "\r\n").replace(/\r\n\./g, "\r\n..");
  const headers = [
    `From: ${from}`,
    `To: ${recipient}`,
    `Subject: ${title}`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=UTF-8`,
    ""
  ].join("\r\n");
  return headers + "\r\n" + safeText + "\r\n";
}

function saveToOutbox({ to, subject, text }) {
  fs.mkdirSync(path.dirname(outboxPath), { recursive: true });
  const entry = {
    created_at: new Date().toISOString(),
    to,
    from: process.env.MAIL_FROM || process.env.SMTP_USER || "FleetFresh",
    subject: String(subject || "FleetFresh reminder"),
    text: String(text || "")
  };
  fs.appendFileSync(outboxPath, JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

function readOutbox() {
  if (!fs.existsSync(outboxPath)) return [];
  return fs.readFileSync(outboxPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean)
    .reverse();
}

function sendMail({ to, subject, text }) {
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to))) return Promise.resolve({ ok: false, error: "Invalid recipient email" });
  const cfg = smtpConfig();
  if (emailMode() === "outbox" || !cfg) {
    const saved = saveToOutbox({ to, subject, text });
    return Promise.resolve({ ok: true, mode: "outbox", message: "Saved to local outbox", saved });
  }

  return new Promise((resolve) => {
    let socket;
    let buffer = "";
    let pending = [];
    let step = 0;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { socket && socket.destroy(); } catch {}
      resolve(result);
    };
    const send = (line) => {
      try { socket.write(line + "\r\n"); } catch (e) { finish({ ok:false, error:e.message }); }
    };
    const handleLine = (line) => {
      const response = String(line).split("\n")[0];
      const code = Number(response.slice(0,3));
      if (step === 0) {
        if (code >= 200 && code < 300) { step = 1; send(`EHLO fleetfresh.local`); }
        else finish({ ok:false, error:line });
        return;
      }
      if (step === 1) {
        if (code >= 200 && code < 300) {
          if (cfg.secure) { step = cfg.user ? 4 : 5; send(cfg.user ? `AUTH LOGIN` : `MAIL FROM:<${cfg.from}>`); }
          else { step = 2; send(`STARTTLS`); }
        } else finish({ ok:false, error:line });
        return;
      }
      if (step === 2) {
        if (code === 220) {
          const plain = socket;
          plain.removeListener("data", onData);
          plain.removeListener("error", onError);
          socket = tls.connect({ socket: plain, servername: cfg.host }, () => {
            buffer = "";
            pending = [];
            step = 3;
            send(`EHLO fleetfresh.local`);
          });
          socket.setEncoding("utf8");
          socket.setTimeout(15000, () => finish({ ok:false, error:"SMTP TLS timeout" }));
          socket.on("data", onData);
          socket.on("error", onError);
        } else finish({ ok:false, error:line });
        return;
      }
      if (step === 3) {
        if (code >= 200 && code < 300) { step = cfg.user ? 4 : 5; send(cfg.user ? `AUTH LOGIN` : `MAIL FROM:<${cfg.from}>`); }
        else finish({ ok:false, error:line });
        return;
      }
      if (step === 4) {
        if (code === 334) { step = 41; send(Buffer.from(cfg.user).toString("base64")); }
        else finish({ ok:false, error:line });
        return;
      }
      if (step === 41) {
        if (code === 334) { step = 42; send(Buffer.from(cfg.pass).toString("base64")); }
        else finish({ ok:false, error:line });
        return;
      }
      if (step === 42) {
        if (code >= 200 && code < 300) { step = 5; send(`MAIL FROM:<${cfg.from}>`); }
        else finish({ ok:false, error:line });
        return;
      }
      if (step === 5) {
        if (code >= 200 && code < 300) { step = 6; send(`RCPT TO:<${to}>`); }
        else finish({ ok:false, error:line });
        return;
      }
      if (step === 6) {
        if (code >= 200 && code < 300) { step = 7; send(`DATA`); }
        else finish({ ok:false, error:line });
        return;
      }
      if (step === 7) {
        if (code === 354) {
          step = 8;
          const message = buildMessage({ to, subject, text });
          socket.write(message + (message.endsWith("\r\n.\r\n") ? "" : "\r\n.\r\n"));
        } else finish({ ok:false, error:line });
        return;
      }
      if (step === 8) {
        if (code >= 200 && code < 300) { step = 9; send(`QUIT`); }
        else finish({ ok:false, error:line });
        return;
      }
      if (step === 9) finish({ ok:true });
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      let i;
      while ((i = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        pending.push(line);
        if (line.length > 3 && line[3] === "-") continue;
        const response = pending.join("\n");
        pending = [];
        handleLine(response);
        if (done) return;
      }
    };
    const onError = (err) => finish({ ok:false, error:err.message });

    socket = cfg.secure ? tls.connect({ host: cfg.host, port: cfg.port }, () => {}) : net.connect({ host: cfg.host, port: cfg.port });
    socket.setEncoding("utf8");
    socket.setTimeout(15000, () => finish({ ok:false, error:"SMTP timeout" }));
    socket.on("data", onData);
    socket.on("error", onError);
  });
}

module.exports = { sendMail, smtpConfig, emailMode, readOutbox };
