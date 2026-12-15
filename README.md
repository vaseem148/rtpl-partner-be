# FixGo Partner: backend

The one server behind FixGo Partner, on-demand laptop repair run like a quick-commerce delivery network: REST API,
live updates over Socket.IO, the dispatch engine that offers each booking to the best nearby technician, OTP login
and SMS gateways. The web and Android apps are in [rtpl-partner-fe](https://github.com/vaseem148/rtpl-partner-fe).

Express 5, Socket.IO, zod, jose (JWT) and Postgres. Development uses embedded Postgres (PGlite), so there is
nothing to install.

## Run it

Needs Node 22+.

```bash
npm install
npm run dev   # → http://localhost:4000, with a demo city of simulated technicians and bookings
```

Demo logins (a development server shows the code on screen; it is always `123456`):

| Who | Mobile |
|---|---|
| Technician (Gold, verified) | 98765 43210 |
| Ops admin (web `/ops`) | 90000 00001 |
| New technician (KYC pending) | 98765 00000 |

The local database lives in `data/` and uploaded documents in `storage/`; both are git-ignored.
`npm run db:reset` (with the server stopped) wipes the database and creates fresh demo data.

## Checks

```bash
npm test            # API tests (vitest)
npm run typecheck
```

## Deploy

The `Dockerfile` builds the production server (port 4000). On Dokploy, or any Docker host:

1. Create a Postgres database and copy its internal connection URL.
2. Create an application from this repo with build type **Dockerfile**.
3. Set its environment (every setting is explained in `.env.example`):

   ```bash
   NODE_ENV=production
   DATABASE_URL=postgresql://…      # from step 1
   JWT_SECRET=…                     # node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
   CORS_ORIGIN=https://<web domain>,https://localhost,capacitor://localhost
   PUBLIC_WEB_URL=https://<web domain>
   ADMIN_PHONE=<mobile number>      # becomes the first ops admin on an empty database
   ```

4. Mount a persistent volume at `/data` (uploaded photos).
5. Point a domain at container port 4000 with HTTPS (the Play Store build of the app only talks to https), deploy,
   and check `https://<api domain>/health`.

The server refuses to start in production with the demo JWT secret or `CORS_ORIGIN=*`.

- **Login codes:** until `SMS_PROVIDER` is set (MSG91, Twilio or your own webhook), codes are only written to the
  server log. India needs DLT registration for OTP SMS.
- **Demo server:** `SEED_DEMO=true`, `SIMULATOR=true` and `DEV_HINTS=true` give the simulated demo city with the demo
  logins. Every login code is then `123456`, so never use them with real accounts.
- **Without Docker:** `npm run build`, then `npm start` with the same environment.
