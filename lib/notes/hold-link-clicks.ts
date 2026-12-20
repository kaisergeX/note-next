export type LinkTarget = {
  link: HTMLAnchorElement
  href: string
  inApp: boolean
}

export const MAX_GUARDED_SAVE_ATTEMPTS = 5

export function isInAppLink(link: HTMLAnchorElement) {
  return (
    link.origin === window.location.origin &&
    (!link.target || link.target === '_self') &&
    !link.hasAttribute('download')
  )
}

function isVisibleAnchor(link: HTMLAnchorElement) {
  // Next.js keeps visited routes mounted but hidden; only retarget to a
  // link the user could actually interact with.
  return typeof link.checkVisibility === 'function'
    ? link.checkVisibility({checkVisibilityCSS: true})
    : link.getClientRects().length > 0
}

/**
 * Returns the original anchor when it is still the same connected link, or a
 * visible connected in-app anchor pointing to the same URL. Returning
 * undefined drops the click instead of acting on a detached or hidden node,
 * which can skip React/Next.js handlers and trigger a full page load.
 */
export function resolveLinkTarget({
  link,
  href,
  inApp,
}: LinkTarget): HTMLAnchorElement | undefined {
  if (
    link.isConnected &&
    link.href === href &&
    (inApp
      ? isInAppLink(link)
      : link.target !== '_blank' && !link.hasAttribute('download'))
  )
    return link
  if (!inApp) return undefined
  for (const candidate of document.querySelectorAll<HTMLAnchorElement>(
    'a[href]',
  )) {
    if (
      candidate.isConnected &&
      candidate.href === href &&
      isInAppLink(candidate) &&
      isVisibleAnchor(candidate)
    )
      return candidate
  }
  return undefined
}

/**
 * Holds in-app link clicks until the returned release is called, then repeats
 * the last one. For a view about to navigate away: a navigation started now
 * would be undone by that one, or committed together with it, so the leaving
 * route is never hidden and keeps its finished state.
 */
export function holdLinkClicks() {
  let held: (LinkTarget & {detail: number}) | undefined
  const hold = (event: MouseEvent) => {
    const link =
      event.target instanceof Element &&
      event.target.closest<HTMLAnchorElement>('a[href]')
    // A click that opens elsewhere leaves this page's navigation alone.
    if (
      !link ||
      !isInAppLink(link) ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return
    event.preventDefault()
    event.stopPropagation()
    // detail tells a keyboard click (0) from a pointer click.
    held = {link, href: link.href, inApp: true, detail: event.detail}
  }
  window.addEventListener('click', hold, true)
  return () => {
    window.removeEventListener('click', hold, true)
    if (!held) return
    const {detail, ...target} = held
    // The unmount cleanup and the fallback timer can both release; only the
    // first one may repeat the click.
    held = undefined
    // Release runs while React is still committing the new route.
    setTimeout(() => {
      const resolved = resolveLinkTarget(target)
      if (!resolved) return
      resolved.dispatchEvent(
        new MouseEvent('click', {bubbles: true, cancelable: true, detail}),
      )
    })
  }
}

export type GuardedNavigatorOptions = {
  hasUnsafeDraft: () => boolean
  hasMountedVaultEdits: () => boolean
  persistDraft: () => Promise<boolean>
  flushVault: () => Promise<boolean>
  onDraftUnsafe: () => void
  maxAttempts?: number
}

/**
 * Delays link navigation until unsaved drafts and mounted encrypted edits are
 * flushed, re-checking edits typed while a save is running (bounded so
 * continuous typing cannot spin forever). When another link is clicked while
 * saving, only the latest link is replayed.
 */
export function createGuardedNavigator({
  hasUnsafeDraft,
  hasMountedVaultEdits,
  persistDraft,
  flushVault,
  onDraftUnsafe,
  maxAttempts = MAX_GUARDED_SAVE_ATTEMPTS,
}: GuardedNavigatorOptions) {
  let replaying = false
  let saving = false
  let disposed = false
  let pending: LinkTarget | null = null

  const run = async () => {
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const [safe, flushed] = await Promise.all([
          persistDraft(),
          flushVault(),
        ])
        if (disposed) return
        if (!safe || hasUnsafeDraft()) {
          onDraftUnsafe()
          return
        }
        // The encrypted editor reports its own failure; stay on it.
        if (!flushed) return
        if (!hasMountedVaultEdits()) {
          const target = pending
          pending = null
          if (!target) return
          const resolved = resolveLinkTarget(target)
          if (!resolved) return
          replaying = true
          try {
            resolved.click()
          } finally {
            replaying = false
          }
          return
        }
      }
    } finally {
      pending = null
      saving = false
    }
  }

  const handleClick = (event: MouseEvent) => {
    if (
      replaying ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      !(event.target instanceof Element)
    )
      return
    const anchor = event.target.closest<HTMLAnchorElement>('a[href]')
    if (
      !anchor ||
      anchor.target === '_blank' ||
      anchor.hasAttribute('download')
    )
      return
    // Keep capturing clicks while a save is in flight so a later click wins
    // even if the editor finishes flushing right before the promise settles.
    if (!saving && !hasUnsafeDraft() && !hasMountedVaultEdits()) return
    event.preventDefault()
    pending = {link: anchor, href: anchor.href, inApp: isInAppLink(anchor)}
    if (saving) return
    saving = true
    void run()
  }

  return {
    handleClick,
    dispose() {
      disposed = true
      pending = null
    },
  }
}
