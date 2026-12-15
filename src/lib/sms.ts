/**
 * Delivers login codes by SMS. Choose the gateway with SMS_PROVIDER:
 *
 *   log      Development: the code is printed in the server log (and returned to the
 *            client when DEV_HINTS is on). Technicians cannot sign in with this in production.
 *   webhook  POSTs JSON { phone, code, text } to SMS_WEBHOOK_URL, with
 *            "Authorization: Bearer SMS_WEBHOOK_SECRET" when set. Connect any gateway or
 *            automation tool (n8n, Make, a small serverless function).
 *   twilio   Twilio Programmable Messaging (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and
 *            TWILIO_FROM or TWILIO_MESSAGING_SERVICE_SID).
 *   msg91    MSG91 Flow API with a DLT-approved template (MSG91_AUTH_KEY, MSG91_TEMPLATE_ID).
 *            The template's variable must be named ##otp##.
 *
 * Indian numbers: commercial SMS needs a DLT-registered sender ID and template, whichever
 * gateway you use.
 */
import { env } from '../config/env.js';
import { log } from './logger.js';

export interface OtpSms {
  /** 10-digit Indian mobile number. */
  phone: string;
  code: string;
  text: string;
}

export class SmsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmsError';
  }
}

const TIMEOUT_MS = 10_000;

async function check(r: Response, gateway: string) {
  if (r.ok) return;
  const body = (await r.text().catch(() => '')).slice(0, 300);
  throw new SmsError(`${gateway} answered ${r.status}: ${body}`);
}

export async function sendOtpSms(m: OtpSms): Promise<void> {
  switch (env.SMS_PROVIDER) {
    case 'log':
      log.info(`[sms → ${m.phone}] ${m.text}`);
      return;

    case 'webhook': {
      const r = await fetch(env.SMS_WEBHOOK_URL!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(env.SMS_WEBHOOK_SECRET ? { Authorization: `Bearer ${env.SMS_WEBHOOK_SECRET}` } : {}) },
        body: JSON.stringify({ phone: m.phone, e164: `+91${m.phone}`, code: m.code, text: m.text }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await check(r, 'SMS webhook');
      return;
    }

    case 'twilio': {
      const sid = env.TWILIO_ACCOUNT_SID!;
      const form = new URLSearchParams({ To: `+91${m.phone}`, Body: m.text });
      if (env.TWILIO_MESSAGING_SERVICE_SID) form.set('MessagingServiceSid', env.TWILIO_MESSAGING_SERVICE_SID);
      else form.set('From', env.TWILIO_FROM!);
      const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await check(r, 'Twilio');
      return;
    }

    case 'msg91': {
      const r = await fetch('https://control.msg91.com/api/v5/flow', {
        method: 'POST',
        headers: { authkey: env.MSG91_AUTH_KEY!, 'Content-Type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ template_id: env.MSG91_TEMPLATE_ID, short_url: '0', recipients: [{ mobiles: `91${m.phone}`, otp: m.code }] }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await check(r, 'MSG91');
      const body = (await r.json().catch(() => null)) as { type?: string; message?: string } | null;
      if (body?.type === 'error') throw new SmsError(`MSG91: ${body.message ?? 'rejected'}`);
      return;
    }
  }
}
