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

## Production

```bash
npm run build
NODE_ENV=production npm start
```

- Every setting is explained in `.env.example`. Use a real Postgres in production (`DATABASE_URL`). The server
  refuses to start in production with the demo JWT secret or `CORS_ORIGIN=*`.
- To serve the web app from this server too, build it in the frontend repo (`npm run build -w partner-web`) and point
  `WEB_DIST_DIR` at its `web/dist` folder.
- Put HTTPS in front: the Play Store build of the app only talks to https.
- **SMS:** set `SMS_PROVIDER` (MSG91, Twilio or your own webhook). India needs DLT registration for OTP SMS.
