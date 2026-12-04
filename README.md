# Skydome Attendance

Attendance for site workers and staff: phone web app, admin web page and optional Android app.
Hosted on **Vercel** with a **Neon Postgres** database.

## Deploy on Vercel

1. In Vercel: **Add New > Project**, import this GitHub repo. Leave the framework as **Other** and the root directory as is. Click **Deploy**.
2. In the project open **Storage > Create Database > Neon (Postgres)**, region **Singapore**, and connect it to the project. This adds `DATABASE_URL`.
3. **Settings > Environment Variables**: add `ADMIN_PASS` (your first admin password, 8+ characters). Optional: `ADMIN_USER` (default `admin`).
4. **Deployments > ... > Redeploy**.
5. Open `https://<your-project>.vercel.app`, log in, change the password in **Settings**, then add **Sites** and **Staff**.
6. Send workers `https://<your-project>.vercel.app/app/` and approve each phone under **Phones**.

Tables and the 2026 Tamil Nadu holiday list are created automatically on first use.

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | set by Neon | Postgres connection |
| `ADMIN_PASS` / `ADMIN_USER` | none / admin | Used only while there is no admin yet |
| `TZ_NAME` | Asia/Kolkata | Time zone for dates and reports |
| `GEOCODE` | on | Road/area name from GPS via OpenStreetMap (only coordinates are sent). `off` disables |
| `AUTO_APPROVE` | off | `1` skips phone approval (less secure) |

Functions run in Singapore (`regions` in `vercel.json`); keep the database in the same region.

## What it does

- **Phone app** (`/app/`): name once, then SITE drop-down, optional remarks, CHECK IN / CHECK OUT. One of each per day. GPS, date and time recorded. Taps made with no signal upload later. On iPhone: open in Safari > Share > Add to Home Screen, and register from that icon.
- **Admin** (`/`): attendance with road/area names, daily summary with check-in and check-out locations, weekly and monthly reports, staff, phone approval, sites, holidays, admin users. Print and CSV.
- **Report rules:** Sundays and listed holidays count as present. A check-in with no check-out is a full day; checking out before 1 pm is a half day. Days before a person was added, and future days, are not counted.

## Run on your computer

```bash
npm install
npm start
```

Without `DATABASE_URL` a local database is kept in `.localdata/`. The first run prints an admin password.

## Android app (optional)

Add a repository variable `SERVER_URL` (your Vercel address) under GitHub **Settings > Secrets and variables > Actions**, run the **Build attendance APK** workflow and download the APK from the run's Artifacts. Or open `android/` in Android Studio after setting `SERVER_URL` in `android/gradle.properties`.
