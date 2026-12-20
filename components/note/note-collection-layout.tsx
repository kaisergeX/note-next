'use client'

import {useEffect, useState, useSyncExternalStore, type ReactNode} from 'react'
import {cn} from 'cn'
import {useLocale, useTranslations} from 'next-intl'
import {useRouter, useSelectedLayoutSegments} from 'next/navigation'
import {useConfirmedSessionOwner} from '~/components/layouts/use-confirmed-session-owner'
import {useAccountPageOwner} from '~/components/layouts/account-data-sync'
import {
  IconChevronDown,
  IconHistory,
  IconLock,
  IconNotebook,
} from '@tabler/icons-react'
import {buttonClass} from '~/components/ui/button'
import MenuCustom from '~/components/ui/menu'
import NoteSidebar from './note-sidebar'

const PIN_STORAGE_KEY = 'etoN-sidebar-pinned'
const PIN_EVENT = 'eton-sidebar-preference'

function subscribePin(callback: () => void) {
  window.addEventListener('storage', callback)
  window.addEventListener(PIN_EVENT, callback)
  return () => {
    window.removeEventListener('storage', callback)
    window.removeEventListener(PIN_EVENT, callback)
  }
}

function readPin() {
  try {
    return localStorage.getItem(PIN_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

export default function NoteCollectionLayout({
  children,
  ownerId,
  encryptionVisible = false,
}: {
  children: ReactNode
  creationLabel: string
  ownerId: string
  encryptionVisible?: boolean
}) {
  const t = useTranslations('note')
  const locale = useLocale()
  const router = useRouter()
  const confirmedOwnerId = useConfirmedSessionOwner(ownerId)
  const accountChanged =
    confirmedOwnerId !== undefined && confirmedOwnerId !== ownerId
  useAccountPageOwner(accountChanged ? undefined : ownerId)
  useEffect(() => {
    if (accountChanged) router.refresh()
  }, [accountChanged, router])
  const savedPin = useSyncExternalStore(subscribePin, readPin, () => false)
  const [memoryPin, setMemoryPin] = useState<boolean | null>(null)
  const pinned = memoryPin ?? savedPin

  const togglePin = () => {
    const next = !pinned
    setMemoryPin(next)
    try {
      localStorage.setItem(PIN_STORAGE_KEY, String(next))
      window.dispatchEvent(new Event(PIN_EVENT))
      setMemoryPin(null)
    } catch {
      // Keep the toggle usable when browser storage is unavailable.
    }
  }
  // Follow the children slot so an intercepted editor keeps its list backdrop.
  const segments = useSelectedLayoutSegments()
  // Cached server props can still belong to the previous signed-in account.
  // Hide that entire note view until the refreshed route has the current owner.
  if (accountChanged) return null
  const section = segments[0]
  const isDrafts =
    section === 'collection' &&
    segments.length === 2 &&
    segments[1] === 'drafts'
  const isTrash =
    section === 'collection' && segments.length === 2 && segments[1] === 'trash'
  const isEncrypted =
    section === 'collection' &&
    segments.length === 2 &&
    segments[1] === 'encrypted'
  const isNoteList = section === 'eton' && segments.length === 1
  if (!isDrafts && !isTrash && !isEncrypted && !isNoteList) return children

  const isNotes = section === 'eton' || isDrafts
  const currentLabel = isNotes
    ? t('collections.all')
    : isEncrypted
      ? t('collections.encrypted')
      : t('collections.deleted')
  const currentHref = isNotes
    ? '/eton'
    : isEncrypted
      ? '/collection/encrypted'
      : '/collection/trash'
  const CurrentIcon = isNotes
    ? IconNotebook
    : isEncrypted
      ? IconLock
      : IconHistory
  const collections = [
    {href: '/eton', label: t('collections.all'), Icon: IconNotebook},
    ...(encryptionVisible
      ? [
          {
            href: '/collection/encrypted',
            label: t('collections.encrypted'),
            Icon: IconLock,
          },
        ]
      : []),
    {
      href: '/collection/trash',
      label: t('collections.deleted'),
      Icon: IconHistory,
    },
  ]

  return (
    <NoteSidebar
      currentHref={currentHref}
      expanded={pinned}
      onToggle={togglePin}
      showEncryption={encryptionVisible}
    >
      <div className="flex min-h-0 flex-1 flex-col p-4 lg:p-6">
        {isNoteList && <h1 className="sr-only">{currentLabel}</h1>}
        {(isNoteList || isEncrypted) && (
          <header
            className={cn(
              'mb-2 flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 lg:hidden',
              !isNotes && 'lg:hidden',
            )}
          >
            <div className={cn('min-w-0 lg:hidden', isDrafts && 'hidden')}>
              <MenuCustom
                anchor="bottom-start"
                ariaLabel={`${t('accessibility.collections')}: ${currentLabel}`}
                className={cn(
                  buttonClass({variant: 'ghost', pressMotion: false}),
                  'px-0 text-base',
                )}
                itemsClassName="w-64 p-1"
                items={collections.map(({href, label, Icon}) => ({
                  type: 'link',
                  url: `/${locale}${href}`,
                  ariaCurrent: currentHref === href ? 'page' : undefined,
                  className: cn(
                    'min-h-10',
                    currentHref === href && 'bg-ink-tint',
                  ),
                  label: (
                    <>
                      <Icon size={18} aria-hidden />
                      <span className="flex-1 text-left">{label}</span>
                    </>
                  ),
                }))}
              >
                <CurrentIcon size={18} aria-hidden />
                {currentLabel}
                <IconChevronDown size={16} aria-hidden />
              </MenuCustom>
            </div>
          </header>
        )}
        {children}
      </div>
    </NoteSidebar>
  )
}
