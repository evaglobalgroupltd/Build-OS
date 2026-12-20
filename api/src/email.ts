/* =============================================================================
 * api/src/email.ts
 *
 * Sends plain-text email through Resend (https://resend.com).
 *   wrangler secret put RESEND_API_KEY
 *   EMAIL_FROM  e.g. "Build OS <no-reply@yourdomain.com>"  (the domain must be verified in Resend)
 *
 * Sending never throws: a mail problem must not break the request that triggered it. It is logged instead.
 * ========================================================================== */

import type { Env } from './lib'

export interface EmailMessage {
  to: string
  subject: string
  text: string
}

export interface EmailResult {
  ok: boolean
  /** Resend's HTTP status, when it answered. */
  status?: number
  /** What went wrong, in Resend's own words when it gave any. */
  error?: string
  /** True when the email was only written to the Worker log, not sent (testing without a working email service). */
  simulated?: boolean
}

/** Sends one email and reports exactly what happened. The API key is never logged or returned. */
export async function sendEmailDetailed(env: Env, message: EmailMessage): Promise<EmailResult> {
  // Testing aid: write the email (with its links) to the Worker log instead of sending it. Refused in production,
  // because a log of reset links is something only a private test setup should ever have.
  if (env.EMAIL_LOG_ONLY === 'true' && env.ENVIRONMENT !== 'production') {
    console.log('EMAIL NOT SENT (log-only test mode)', JSON.stringify({ to: message.to, subject: message.subject, text: message.text }))
    return { ok: true, status: 200, simulated: true }
  }
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) {
    console.warn('Email not sent: RESEND_API_KEY or EMAIL_FROM is not set.', { subject: message.subject })
    return { ok: false, error: 'RESEND_API_KEY or EMAIL_FROM is not set.' }
  }
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      // trim(): a secret saved with a stray newline would otherwise make the request header invalid.
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY.trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.EMAIL_FROM.trim(), to: [message.to], subject: message.subject, text: message.text }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { message?: string; error?: string } | null
      const error = String(body?.message ?? body?.error ?? `Resend answered with status ${response.status}.`).slice(0, 300)
      console.error('Email provider refused the message', { status: response.status, subject: message.subject, error })
      return { ok: false, status: response.status, error }
    }
    return { ok: true, status: response.status }
  } catch (error) {
    console.error('Email could not be sent', String(error))
    return { ok: false, error: 'Resend could not be reached.' }
  }
}

/** Same as above for callers that only care whether it worked. Never throws. */
export async function sendEmail(env: Env, message: EmailMessage): Promise<boolean> {
  return (await sendEmailDetailed(env, message)).ok
}
