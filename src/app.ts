import path from 'node:path';
import compression from 'compression';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { BRAND } from './config/catalog.js';
import { env } from './config/env.js';
import { db } from './db/index.js';
import { errorHandler, notFoundHandler } from './lib/http.js';
import { adminRouter } from './routes/admin.js';
import { authRouter } from './routes/auth.js';
import { catalogRouter } from './routes/catalog.js';
import { partnerRouter } from './routes/partner.js';
import { trackRouter } from './routes/track.js';

export function corsOrigins(): string[] | true {
  if (env.CORS_ORIGIN === '*') return true;
  return env.CORS_ORIGIN.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const startedAt = Date.now();

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' }, contentSecurityPolicy: false }));
  app.use(cors({ origin: corsOrigins(), credentials: true }));
  app.use(compression());
  app.use(express.json({ limit: '1mb' }));

  if (!env.WEB_DIST_DIR) {
    app.get('/', (_req, res) => {
      res.json({ name: `${BRAND.partnerApp} API`, status: 'ok', docs: 'See README.md for the endpoint list' });
    });
  }

  app.get('/health', async (_req, res) => {
    let dbOk = true;
    try {
      await db.query('SELECT 1');
    } catch {
      dbOk = false;
    }
    res.status(dbOk ? 200 : 503).json({
      ok: dbOk,
      db: db.kind,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      env: env.NODE_ENV,
    });
  });

  app.use('/uploads', express.static(path.resolve(env.UPLOAD_DIR), { maxAge: '7d' }));
  app.use('/api/auth', authRouter);
  app.use('/api/catalog', catalogRouter);
  app.use('/api/partner', partnerRouter);
  app.use('/api/track', trackRouter);
  app.use('/api/admin', adminRouter);

  if (env.WEB_DIST_DIR) {
    // One domain for everything: the built web app (ops console, partner portal, customer
    // tracking, privacy/terms pages) is served here, with index.html for client-side routes.
    const webDir = path.resolve(env.WEB_DIST_DIR);
    const indexHtml = path.join(webDir, 'index.html');
    app.use(
      express.static(webDir, {
        index: false,
        maxAge: '1h',
        setHeaders: (res, file) => {
          // Vite's hashed assets never change.
          if (/[\\/]assets[\\/]/.test(file)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        },
      }),
    );
    app.get(/^(?!\/(api|uploads|socket\.io|health)(\/|$)).*/, (req, res, next) => {
      // Client routes never have a file extension; a missing /assets/x.js or /logo.png is a real 404.
      if (!req.accepts('html') || path.extname(req.path)) return next();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexHtml, (err) => err && next());
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
