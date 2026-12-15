import { Router } from 'express';
import {
  BRAND,
  CANCEL_REASONS_PARTNER,
  DEVICE_BRANDS,
  DIAGNOSIS_CHECKS,
  INCENTIVE_RULES,
  PARTS,
  PRICING,
  REJECT_REASONS,
  SERVICES,
  SKILLS,
  TIERS,
  ZONES,
} from '../config/catalog.js';
import { env } from '../config/env.js';
import { surgeSnapshot } from '../services/pricing.js';

export const catalogRouter = Router();

catalogRouter.get('/', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    brand: BRAND,
    services: SERVICES.map(({ issues: _issues, demandWeight: _w, ...s }) => s),
    parts: PARTS,
    deviceBrands: DEVICE_BRANDS.map((b) => ({ name: b.name, models: b.models })),
    zones: ZONES,
    skills: SKILLS,
    diagnosisChecks: DIAGNOSIS_CHECKS,
    rejectReasons: REJECT_REASONS,
    cancelReasons: CANCEL_REASONS_PARTNER,
    tiers: TIERS,
    incentives: INCENTIVE_RULES,
    pricing: { visitFee: PRICING.visitFee, expressFee: PRICING.expressCustomerFee, minPayout: PRICING.minPayout },
    offerTtlSec: env.OFFER_TTL_SEC,
    devHints: env.DEV_HINTS,
    companyUpi: env.COMPANY_UPI,
  });
});

catalogRouter.get('/surge', (_req, res) => {
  res.json({ zones: surgeSnapshot() });
});
