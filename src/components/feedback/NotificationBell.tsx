import { Bell } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'

import { roleHomePath } from '@/config/roleUi'
import { useAuth } from '@/context/AuthContext'
import { apiClient, isLive } from '@/lib/api'

/** Other screens fire this after reading or clearing notifications, so the bell updates at once. */
export const NOTIFICATIONS_CHANGED = 'buildos:notifications-changed'

/**
 * Live mode only: the bell in the top bar. Shows how many notifications are unread and opens the notifications page.
 * It checks every minute, when the window is focused again, and whenever the notifications page changes something.
 */
export function NotificationBell() {
  const { role, isAuthenticated } = useAuth()
  const [count, setCount] = useState(0)

  useEffect(() => {
    if (!isLive || !isAuthenticated) return
    let stopped = false
    const load = () => {
      if (document.visibilityState === 'hidden') return
      apiClient
        .get<{ count: number }>('/notifications/unread-count')
        .then((result) => !stopped && setCount(result.count))
        .catch(() => undefined) // a missed check is fine; the next one will catch up
    }
    load()
    const timer = window.setInterval(load, 60_000)
    window.addEventListener('focus', load)
    window.addEventListener(NOTIFICATIONS_CHANGED, load)
    return () => {
      stopped = true
      window.clearInterval(timer)
      window.removeEventListener('focus', load)
      window.removeEventListener(NOTIFICATIONS_CHANGED, load)
    }
  }, [isAuthenticated])

  if (!isLive || !isAuthenticated) return null

  return (
    <Link
      to={`${roleHomePath[role]}/updates/notifications`}
      aria-label={count > 0 ? `Notifications, ${count} unread` : 'Notifications'}
      className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-line bg-white text-ink/55 shadow-sm transition-all hover:border-ink/15 hover:text-ink hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-amber/70"
    >
      <Bell size={18} strokeWidth={1.75} aria-hidden="true" />
      {count > 0 && (
        <span className="absolute -right-1 -top-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-brick px-1 text-[10px] font-semibold leading-none text-white">
          {count > 99 ? '99+' : count}
        </span>
      )}
    </Link>
  )
}
