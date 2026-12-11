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

async function paystackRequest<T = Record<string, unknown>>(secretKey: string, path: string, init: RequestInit = {}): Promise<T> {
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
  const json = (await response.json().catch(() => null)) as { status?: boolean; message?: string; data?: T } | null
  if (!response.ok || !json?.status || json.data === undefined || json.data === null) {
    console.error('Paystack refused the request', { path, httpStatus: response.status, message: json?.message })
    throw new ApiError(502, 'provider_error', 'The payment provider could not complete that request. Please try again.', { httpStatus: response.status, providerMessage: json?.message })
  }
  return json.data
}

const httpStatusOf = (error: unknown) => ((error as ApiError)?.details as { httpStatus?: number } | undefined)?.httpStatus

export interface PaystackBank {
  name: string
  code: string
}

export interface TransferVerification {
  /** "not_found" means Paystack has no transfer with that reference, so nothing was ever sent. */
  status: 'success' | 'failed' | 'pending' | 'not_found'
  amountKobo: number
}

export type TransferStart =
  | { kind: 'started'; status: string; transferCode: string }
  | { kind: 'refused'; message: string }
  | { kind: 'unknown' }

/** The banks Paystack can pay into, for the withdrawal form. */
export async function listBanks(secretKey: string): Promise<PaystackBank[]> {
  const data = await paystackRequest<{ name: string; code: string; active?: boolean }[]>(secretKey, '/bank?country=nigeria&currency=NGN&perPage=200&use_cursor=false')
  return data.filter((bank) => bank.active !== false).map((bank) => ({ name: bank.name, code: bank.code }))
}

/** Asks the bank who owns an account. Throws a clear 400 when the number does not match the bank. */
export async function resolveAccount(secretKey: string, accountNumber: string, bankCode: string): Promise<string> {
  try {
    const data = await paystackRequest<{ account_name?: string }>(
      secretKey,
      `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
    )
    if (!data.account_name) throw new ApiError(400, 'account_not_found', 'We could not find that bank account. Check the number and the bank.')
    return data.account_name
  } catch (error) {
    const status = httpStatusOf(error)
    if (status !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429) {
      throw new ApiError(400, 'account_not_found', 'We could not find that bank account. Check the number and the bank.')
    }
    throw error
  }
}

/** Turns a bank account into a Paystack recipient code. The account number is not kept by us. */
export async function createRecipient(secretKey: string, input: { name: string; accountNumber: string; bankCode: string }): Promise<string> {
  const data = await paystackRequest<{ recipient_code?: string }>(secretKey, '/transferrecipient', {
    method: 'POST',
    body: JSON.stringify({ type: 'nuban', name: input.name, account_number: input.accountNumber, bank_code: input.bankCode, currency: 'NGN' }),
  })
  if (!data.recipient_code) throw new ApiError(502, 'provider_error', 'The payment provider could not save that bank account. Please try again.')
  return data.recipient_code
}

/**
 * Starts a bank transfer. The answer is one of three, because the difference matters for money:
 *   started: Paystack accepted it.   refused: Paystack said no, so nothing was sent.
 *   unknown: we could not tell (timeout, server error). Never send again blindly; check the reference first.
 */
export async function startTransfer(
  secretKey: string,
  input: { amountKobo: number; recipientCode: string; reference: string; reason: string },
): Promise<TransferStart> {
  let response: Response
  try {
    response = await fetch(`${API}/transfer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'balance', amount: input.amountKobo, recipient: input.recipientCode, reference: input.reference, reason: input.reason, currency: 'NGN' }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    console.error('Paystack transfer: no answer', String(error))
    return { kind: 'unknown' }
  }
  if (response.status >= 500) return { kind: 'unknown' }
  const json = (await response.json().catch(() => null)) as { status?: boolean; message?: string; data?: { status?: string; transfer_code?: string } } | null
  if (response.ok && json?.status && json.data?.transfer_code) {
    return { kind: 'started', status: String(json.data.status ?? 'pending'), transferCode: json.data.transfer_code }
  }
  const message = String(json?.message ?? 'Paystack refused the transfer.')
  // "Reference already used" means a transfer with this reference exists, so it may well have gone out.
  if (/reference/i.test(message) && /(already|duplicate|exist|in use)/i.test(message)) return { kind: 'unknown' }
  console.error('Paystack transfer refused', { httpStatus: response.status, message })
  return { kind: 'refused', message }
}

/** What really happened to a transfer, straight from Paystack. */
export async function verifyTransfer(secretKey: string, reference: string): Promise<TransferVerification> {
  try {
    const data = await paystackRequest<{ status?: string; amount?: number }>(secretKey, `/transfer/verify/${encodeURIComponent(reference)}`)
    const raw = String(data.status ?? '')
    return {
      status: raw === 'success' ? 'success' : raw === 'failed' || raw === 'reversed' ? 'failed' : 'pending',
      amountKobo: Number(data.amount),
    }
  } catch (error) {
    if (httpStatusOf(error) === 404) return { status: 'not_found', amountKobo: 0 }
    throw error
  }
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
