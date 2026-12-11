import { MailCheck, X } from 'lucide-react'
import { useEffect, useState } from 'react'

import { useAuth } from '@/context/AuthContext'
import { toast } from '@/context/ToastContext'
import { authApi, errorMessage, isLive } from '@/lib/api'

const COOLDOWN_SECONDS = 60

/**
 * Live mode only: reminds a signed-in person to confirm their email address, and lets them ask for a new link.
 * Shown above every dashboard page until the address is confirmed (or they dismiss it for this visit).
 */
export function EmailConfirmBanner() {
  const { user, isAuthenticated } = useAuth()
  const [dismissed, setDismissed] = useState(false)
  const [sending, setSending] = useState(false)
  const [secondsLeft, setSecondsLeft] = useState(0)

  useEffect(() => {
    if (secondsLeft <= 0) return
    const timer = window.setTimeout(() => setSecondsLeft((s) => s - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [secondsLeft])

  if (!isLive || !isAuthenticated || user.emailVerified !== false || dismissed) return null

  async function resend() {
    setSending(true)
    try {
      await authApi.resendVerification()
      setSecondsLeft(COOLDOWN_SECONDS)
      toast.success('Email sent', `Check ${user.email} for the confirmation link.`)
    } catch (error) {
      toast.error('Could not send the email', errorMessage(error))
    } finally {
      setSending(false)
    }
  }

  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-3 border-b border-amber/30 bg-amber/10 px-4 py-2.5 text-sm text-ink sm:px-6 lg:px-10">
      <span className="flex items-center gap-2">
        <MailCheck className="h-4 w-4 shrink-0 text-amber" aria-hidden />
        Please confirm your email address. Some actions, like withdrawing money, need it.
      </span>
      <span className="flex items-center gap-3">
        <button
          type="button"
          onClick={resend}
          disabled={sending || secondsLeft > 0}
          className="text-sm font-semibold text-ink underline underline-offset-2 disabled:opacity-50 disabled:no-underline"
        >
          {secondsLeft > 0 ? `Send again in ${secondsLeft}s` : sending ? 'Sending…' : 'Send me the link'}
        </button>
        <button type="button" onClick={() => setDismissed(true)} aria-label="Dismiss" className="text-ink/50 hover:text-ink">
          <X className="h-4 w-4" />
        </button>
      </span>
    </div>
  )
}
