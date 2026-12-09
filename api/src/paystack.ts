/* =============================================================================
 * api/src/paystack.ts
 *
 * Paystack (https://paystack.com) as the payment provider for money coming in.
 *
 *   start a payment   POST /transaction/initialize   -> a checkout page for the customer
 *   confirm a payment GET  /transaction/verify/:ref  -> what Paystack itself says happened
 *   webhooks          header x-paystack-signature = HMAC-SHA512 of the raw body, keyed with the secret key
 *
 * Rule that keeps this safe: a payment is credited only after asking Paystack directly
 * (verify) and finding the right amount in naira. A webhook on its own is never enough.
 *
 * Secrets live in Cloudflare, never in code:  wrangler secret put PAYSTACK_SECRET_KEY
 * ========================================================================== */

import { ApiError, hexEqual } from './lib'

const API = 'https://api.paystack.co'
const encoder = new TextEncoder()

/** HMAC-SHA512 as lower-case hex (what Paystack uses to sign webhooks). */
export async function hmacSha512Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message))
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** True only when the signature header matches the raw body, compared in constant time. */
export async function verifyPaystackSignature(secretKey: string | undefined, rawBody: string, signature: string | undefined): Promise<boolean> {
  if (!secretKey || !signature) return false
  return hexEqual(await hmacSha512Hex(secretKey, rawBody), signature.trim().toLowerCase())
}

export interface PaystackVerification {
  status: 'success' | 'failed' | 'pending'
  amountKobo: number
  currency: string
}

async function paystackRequest(secretKey: string, path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(`${API}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    console.error('Paystack unreachable', String(error))
    throw new ApiError(502, 'provider_unreachable', 'The payment provider could not be reached. Please try again.')
  }
  const json = (await response.json().catch(() => null)) as { status?: boolean; message?: string; data?: Record<string, unknown> } | null
  if (!response.ok || !json?.status || !json.data) {
    console.error('Paystack refused the request', { path, httpStatus: response.status, message: json?.message })
    throw new ApiError(502, 'provider_error', 'The payment provider could not complete that request. Please try again.')
  }
  return json.data
}

export function createPaystackProvider(secretKey: string, callbackUrl?: string) {
  return {
    name: 'paystack',

    async createCharge(input: { paymentId: string; amountKobo: number; email: string }) {
      // Paystack accepts only letters, digits, "-", "." and "=" in a reference. A UUID fits.
      const reference = `bos-${input.paymentId}`
      const data = await paystackRequest(secretKey, '/transaction/initialize', {
        method: 'POST',
        body: JSON.stringify({
          email: input.email,
          amount: input.amountKobo, // Paystack counts in kobo, like we do
          currency: 'NGN',
          reference,
          ...(callbackUrl ? { callback_url: callbackUrl } : {}),
        }),
      })
      const checkoutUrl = String(data.authorization_url ?? '')
      if (!checkoutUrl.startsWith('https://')) throw new ApiError(502, 'provider_error', 'The payment provider did not return a checkout page.')
      return { reference, checkoutUrl }
    },

    async verify(reference: string): Promise<PaystackVerification> {
      const data = await paystackRequest(secretKey, `/transaction/verify/${encodeURIComponent(reference)}`)
      const raw = String(data.status ?? '')
      return {
        status: raw === 'success' ? 'success' : raw === 'failed' || raw === 'reversed' ? 'failed' : 'pending',
        amountKobo: Number(data.amount),
        currency: String(data.currency ?? ''),
      }
    },
  }
}
