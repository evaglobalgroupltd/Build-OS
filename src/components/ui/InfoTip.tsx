import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Info } from 'lucide-react'

import { HELP, type HelpKey } from '@/config/helpText'

/**
 * A small (i) that opens a short plain-language note. Works with a tap, a click or
 * the keyboard (hover tooltips do not work on phones). The wording lives in
 * src/config/helpText.ts.
 *
 *   <InfoTip id="trustScore" />
 *
 * Closes on Escape, on a tap outside, on scroll and when another note opens.
 */
let closeOthers: (() => void) | null = null

export function InfoTip({ id, className = '' }: { id: HelpKey; className?: string }) {
  const note = HELP[id]
  const uid = useId()
  const [open, setOpen] = useState(false)
  const [box, setBox] = useState({ top: 0, left: 0, width: 288 })
  const button = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)

  const place = () => {
    const anchor = button.current?.getBoundingClientRect()
    if (!anchor) return
    const width = Math.min(320, window.innerWidth - 16)
    const left = Math.max(8, Math.min(anchor.left + anchor.width / 2 - width / 2, window.innerWidth - width - 8))
    const height = popover.current?.offsetHeight ?? 0
    const below = anchor.bottom + 8
    const top = below + height > window.innerHeight - 8 ? Math.max(8, anchor.top - height - 8) : below
    setBox({ top, left, width })
  }

  useLayoutEffect(() => {
    if (open) place()
  }, [open])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (!popover.current?.contains(target) && !button.current?.contains(target)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
        button.current?.focus()
      }
    }
    const close = () => setOpen(false)
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [open])

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={`About: ${note.title}`}
        aria-expanded={open}
        aria-controls={open ? uid : undefined}
        onClick={() => {
          if (!open) {
            closeOthers?.()
            closeOthers = () => setOpen(false)
          }
          setOpen((value) => !value)
        }}
        className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-ink/35 transition hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink/25 ${className}`}
      >
        <Info size={15} strokeWidth={1.8} aria-hidden="true" />
      </button>

      {open &&
        createPortal(
          <div
            ref={popover}
            id={uid}
            role="note"
            style={{ top: box.top, left: box.left, width: box.width }}
            className="fixed z-[60] rounded-xl border border-line bg-white p-4 text-left shadow-xl"
          >
            <p className="text-[12px] font-semibold text-ink">{note.title}</p>
            <p className="mt-1 text-[12px] leading-5 text-ink/65">{note.body}</p>
          </div>,
          document.body,
        )}
    </>
  )
}
