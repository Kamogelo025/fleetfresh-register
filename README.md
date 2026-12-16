# FleetFresh

FleetFresh is a deep-cleaning register for e-hailing vehicles. It records each participating vehicle's latest qualifying wash, calculates the next six-month due date, tracks status (Needs baseline wash, Washed, Due soon, Due, Overdue, Paused), and drafts operational reminder notices for drivers and partner operators.

Based on the FleetFresh concept: R400 interior-focused deep wash, six-month service cycle, partner-aware status reporting with consent controls.

## Features

- Vehicle register (registration number as primary identifier, partner/driver contact, consent flag)
- Partner register (contact, preferred channel, agreement note)
- Append-only service log (qualifying washes reset the six-month cycle)
- Automatic status calculation using calendar-month arithmetic
- Dashboard with status counts and filters (status/partner/search)
- Due-soon / due / overdue reminder drafts and owner email reminders (live SMTP or local outbox)
- CSV export of vehicle status
- Role-based access: **admin** (manage partners/vehicles/washes), **staff** (record washes), **viewer** (read-only)
- Local SQLite database (`data/fleetfresh.db`) using Node's built-in `node:sqlite`

## Run

Requires Node.js 22+ (uses built-in SQLite).

```bash
npm start
# open http://localhost:3000
```

Default admin login (change on first use via env vars):

- username: `admin`
- password: `fleetfresh123`

Environment variables:

- `PORT` (default 3000)
- `ADMIN_USER` / `ADMIN_PASS` (seed admin account on first run)
- `PUBLIC_BOOKING_URL` (link included in email reminders)
- `EMAIL_MODE` (`outbox` by default): saves reminder emails to `data/email-outbox.jsonl`; open each draft from **Reminders → Local email outbox** to send it from your email app; no SMTP account required
- Email reminders (SMTP mode): set `EMAIL_MODE=smtp`, then `SMTP_HOST`, `SMTP_PORT` (default 587/465), `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`, `SMTP_SECURE=true` for implicit TLS

For automatic delivery without a Gmail app password, use Brevo: create a free Brevo account, verify a sender address, create an SMTP key, then set `EMAIL_MODE=smtp`, `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, `SMTP_USER=<Brevo login email>`, `SMTP_PASS=<Brevo SMTP key>`, `MAIL_FROM=<verified sender>`, `SMTP_SECURE=false`.

SendGrid equivalent: `SMTP_HOST=smtp.sendgrid.net`, `SMTP_PORT=587`, `SMTP_USER=apikey`, `SMTP_PASS=<SendGrid API key>`, `MAIL_FROM=<verified sender>`.

The app loads `.env` automatically on start; restart after changing it. `.env` and the local outbox are git-ignored.

- In outbox mode, admin prepares due/baseline owner email drafts from **Reminders → Prepare due email drafts** and opens each draft under **Local email outbox**. In SMTP mode, the button becomes **Send due emails now** and emails are sent automatically. Drafts are addressed to the driver email provided at booking; confirming a booking, starting the app, or sending due reminders copies that email onto the vehicle record.

## Notes

- The six-month due date is calculated as service date + 6 calendar months (end-of-month clamped).
- A qualifying wash is a completed, logged service; cancelled bookings do not reset the cycle.
- Notices are operational drafts only. Share status with partners only where authorised/consented; partners decide any follow-up action under their own rules.
- This is an operational prototype, not legal/compliance certification.
