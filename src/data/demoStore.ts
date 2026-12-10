/* =============================================================================
 * src/data/demoStore.ts
 *
 * A tiny shared in-memory list, so something created on one page (a material
 * request, a catalogue item, a purchase order) shows up on the pages that list
 * it, without a backend. State lives for the browser session only.
 *
 *   const orderStore = createListStore<Order>(initialOrders)
 *   const orders = orderStore.useItems()          // in a component
 *   orderStore.add(newOrder)                      // from a form
 *
 * BACKEND LATER: replace `add` with an API call and `useItems` with a query.
 * The pages only touch these two, so nothing else has to change.
 * ========================================================================== */

import { useSyncExternalStore } from 'react'

export function createListStore<T>(initial: T[]) {
  let items = initial
  const listeners = new Set<() => void>()

  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    /** Current items (newest first). Re-renders the component when they change. */
    useItems: () => useSyncExternalStore(subscribe, () => items),
    /** Current items without subscribing (for use in event handlers). */
    get: () => items,
    /** Add one or more items to the top of the list. */
    add: (...added: T[]) => {
      items = [...added, ...items]
      listeners.forEach((listener) => listener())
    },
  }
}
