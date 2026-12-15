# FleetFresh

FleetFresh is a deep-cleaning register for e-hailing vehicles. It records each participating vehicle's latest qualifying wash, calculates the next six-month due date, tracks status (Needs baseline wash, Washed, Due soon, Due, Overdue, Paused), and drafts operational reminder notices for drivers and partner operators.

Based on the FleetFresh concept: R400 interior-focused deep wash, six-month service cycle, partner-aware status reporting with consent controls.

## Features

- Vehicle register (registration number as primary identifier, partner/driver contact, consent flag)
- Partner register (contact, preferred channel, agreement note)
- Append-only service log (qualifying washes reset the six-month cycle)
- Automatic status calculation using calendar-month arithmetic
- Dashboard with status counts and filters (status/partner/search)
- Due-soon / due / overdue reminder drafts (recorded in-app; no external sending)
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
- `SESSION_SECRET` (session signing secret; set in production)

## Notes

- The six-month due date is calculated as service date + 6 calendar months (end-of-month clamped).
- A qualifying wash is a completed, logged service; cancelled bookings do not reset the cycle.
- Notices are operational drafts only. Share status with partners only where authorised/consented; partners decide any follow-up action under their own rules.
- This is an operational prototype, not legal/compliance certification.
