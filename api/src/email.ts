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

export async function sendEmail(env: Env, message: EmailMessage): Promise<boolean> {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) {
    console.warn('Email not sent: RESEND_API_KEY or EMAIL_FROM is not set.', { subject: message.subject })
    return false
  }
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [message.to], subject: message.subject, text: message.text }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      console.error('Email provider refused the message', { status: response.status, subject: message.subject })
      return false
    }
    return true
  } catch (error) {
    console.error('Email could not be sent', String(error))
    return false
  }
}
