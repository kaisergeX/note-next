'use client'

import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {useTranslations} from 'next-intl'
import {openNoteTitle} from '~/lib/notes/encryption/crypto'
import type {EncryptedNotesChangedDetail} from '~/lib/notes/encryption/editor-session'
import type {SealedEnvelope} from '~/lib/notes/encryption/protocol'
import {getVaultRoot} from '~/lib/notes/encryption/runtime'
import {encryptedFetch} from '~/lib/notes/encryption/vault-client'
import {sanitizeNoteHtml} from '~/lib/notes/html'
import {noteText} from '~/lib/notes/text'

type EncryptedTitleHeader = {
  id: string
  vaultId: string
  contentId: string
  title: SealedEnvelope
  createdAt?: string | number
}

export function useEncryptedTitles({
  ownerId,
  activeVaultId,
  vaultUnlocked,
  encryptedIdsKey,
  browserWorkOnly,
}: {
  ownerId: string
  activeVaultId: string | null
  vaultUnlocked: boolean
  encryptedIdsKey: string
  browserWorkOnly: boolean
}) {
  const encryptionText = useTranslations('note.encryption')
  const [decrypted, setDecrypted] = useState<{
    ownerId: string
    vaultId: string
    titles: Record<string, string>
  } | null>(null)
  const [titleRefresh, setTitleRefresh] = useState(0)
  const hides = useRef(0)
  const titleScanCache = useRef<{
    ownerId: string
    vaultId: string
    refresh: number
    hideToken: number
    before: string | null
    complete: boolean
    titles: Record<string, string>
  } | null>(null)

  useEffect(() => {
    const clear = () => {
      titleScanCache.current = null
      setDecrypted(null)
    }
    window.addEventListener('eton-vault-invalidated', clear)
    window.addEventListener('eton-vault-revoked', clear)
    return () => {
      window.removeEventListener('eton-vault-invalidated', clear)
      window.removeEventListener('eton-vault-revoked', clear)
    }
  }, [])

  // A cached hidden route receives no lock events, so it must not keep
  // decrypted titles. The title effect reads them again when it is shown.
  useLayoutEffect(
    () => () => {
      hides.current++
      titleScanCache.current = null
      setDecrypted(null)
    },
    [],
  )

  useEffect(() => {
    if (browserWorkOnly) return
    const refreshTitles = (event: Event) => {
      const detail = (
        event as CustomEvent<Partial<EncryptedNotesChangedDetail> | undefined>
      ).detail
      if (
        typeof detail?.noteId === 'string' &&
        detail.noteId &&
        typeof detail.vaultId === 'string' &&
        detail.vaultId === activeVaultId &&
        (detail.title === null || typeof detail.title === 'string') &&
        vaultUnlocked &&
        getVaultRoot(ownerId, activeVaultId)
      ) {
        const cache = titleScanCache.current
        if (
          cache &&
          cache.ownerId === ownerId &&
          cache.vaultId === activeVaultId &&
          cache.hideToken === hides.current
        ) {
          const sanitized =
            typeof detail.title === 'string' && noteText(detail.title)
              ? sanitizeNoteHtml(detail.title)
              : encryptionText('untitled')
          cache.titles[detail.noteId] = sanitized
          setDecrypted((previous) =>
            previous &&
            previous.ownerId === ownerId &&
            previous.vaultId === activeVaultId
              ? {
                  ownerId,
                  vaultId: activeVaultId,
                  titles: {...previous.titles, [detail.noteId!]: sanitized},
                }
              : {
                  ownerId,
                  vaultId: activeVaultId,
                  titles: {[detail.noteId!]: sanitized},
                },
          )
          return
        }
      }
      setTitleRefresh((value) => value + 1)
    }
    window.addEventListener('encrypted-notes-changed', refreshTitles)
    return () => {
      window.removeEventListener('encrypted-notes-changed', refreshTitles)
    }
  }, [activeVaultId, browserWorkOnly, encryptionText, ownerId, vaultUnlocked])

  useEffect(() => {
    if (browserWorkOnly || !vaultUnlocked || !activeVaultId) {
      titleScanCache.current = null
      return
    }
    const root = getVaultRoot(ownerId, activeVaultId)
    if (!root) {
      titleScanCache.current = null
      return
    }
    const targetTimes = new Map<string, number | null>()
    if (encryptedIdsKey)
      for (const entry of encryptedIdsKey.split('|')) {
        const separator = entry.lastIndexOf('=')
        const id = entry.slice(0, separator)
        const raw = entry.slice(separator + 1)
        targetTimes.set(id, raw === '' ? null : Number(raw))
      }
    const targetIds = new Set(targetTimes.keys())
    const controller = new AbortController()
    let active = true
    const shown = hides.current
    let cache = titleScanCache.current
    if (
      !cache ||
      cache.ownerId !== ownerId ||
      cache.vaultId !== activeVaultId ||
      cache.refresh !== titleRefresh ||
      cache.hideToken !== shown
    ) {
      cache = {
        ownerId,
        vaultId: activeVaultId,
        refresh: titleRefresh,
        hideToken: shown,
        before: null,
        complete: false,
        titles: {},
      }
      titleScanCache.current = cache
    }
    const currentCache = cache
    void (async () => {
      if (!targetIds.size) {
        await Promise.resolve()
        if (
          !active ||
          shown !== hides.current ||
          titleScanCache.current !== currentCache
        )
          return
        if (getVaultRoot(ownerId, activeVaultId) !== root) return
        setDecrypted((previous) =>
          previous &&
          previous.ownerId === ownerId &&
          previous.vaultId === activeVaultId &&
          Object.keys(previous.titles).length
            ? {ownerId, vaultId: activeVaultId, titles: {}}
            : previous,
        )
        return
      }
      const titles: Record<string, string> = {}
      for (const id of targetIds) {
        if (currentCache.titles[id] !== undefined)
          titles[id] = currentCache.titles[id]
      }
      const publish = (replace = false, patch?: Record<string, string>) => {
        // Hiding runs before this effect's cleanup can clear `active`.
        if (
          !active ||
          shown !== hides.current ||
          titleScanCache.current !== currentCache
        )
          return
        if (getVaultRoot(ownerId, activeVaultId) !== root) return
        const next = patch ? {...patch} : {...titles}
        if (!patch) {
          for (const id of targetIds) {
            if (currentCache.titles[id] !== undefined)
              next[id] = currentCache.titles[id]
          }
        }
        setDecrypted((previous) => {
          if (
            !replace &&
            previous &&
            previous.ownerId === ownerId &&
            previous.vaultId === activeVaultId
          )
            return {
              ownerId,
              vaultId: activeVaultId,
              titles: {...previous.titles, ...next},
            }
          return {ownerId, vaultId: activeVaultId, titles: next}
        })
      }
      const initialMissing = [...targetIds].filter(
        (id) => currentCache.titles[id] === undefined,
      )
      if (!initialMissing.length) {
        await Promise.resolve()
        publish(true)
        return
      }
      if (currentCache.complete) {
        await Promise.resolve()
        for (const id of initialMissing) titles[id] = encryptionText('untitled')
        publish(true)
        return
      }
      if (Object.keys(titles).length) publish(true)
      let before = currentCache.before
      let complete = false
      let stoppedEarly = false
      const seen = new Set<string>()
      if (before) seen.add(before)
      for (;;) {
        const response = await encryptedFetch(
          ownerId,
          '/api/note-encryption' +
            (before ? '?before=' + encodeURIComponent(before) : ''),
          {signal: controller.signal},
        )
        if (!response.ok) throw new Error('Encrypted titles unavailable')
        const result = (await response.json()) as {
          notes?: EncryptedTitleHeader[]
          nextCursor?: string | null
        }
        if (!Array.isArray(result.notes))
          throw new Error('Invalid encrypted headers')
        const openedRows: Record<string, string> = {}
        await Promise.all(
          result.notes.map(async (row) => {
            if (
              row.vaultId !== activeVaultId ||
              currentCache.titles[row.id] !== undefined
            )
              return
            try {
              const opened = await openNoteTitle(
                root,
                ownerId,
                {...row, noteId: row.id},
                {vaultId: activeVaultId, noteId: row.id},
              )
              openedRows[row.id] = noteText(opened)
                ? sanitizeNoteHtml(opened)
                : encryptionText('untitled')
            } catch {
              openedRows[row.id] = encryptionText('damagedTitle')
            }
          }),
        )
        if (
          !active ||
          shown !== hides.current ||
          titleScanCache.current !== currentCache ||
          getVaultRoot(ownerId, activeVaultId) !== root
        )
          return
        const pageTitles: Record<string, string> = {}
        for (const [id, title] of Object.entries(openedRows)) {
          if (currentCache.titles[id] === undefined) {
            currentCache.titles[id] = title
            if (targetIds.has(id)) {
              titles[id] = title
              pageTitles[id] = title
            }
          }
        }
        // One unreachable target id must not conceal every card for the whole
        // scan, so show the titles this page already opened.
        if (Object.keys(pageTitles).length) publish(false, pageTitles)
        const next =
          typeof result.nextCursor === 'string' ? result.nextCursor : null
        if (!next) {
          currentCache.before = null
          currentCache.complete = true
          complete = true
          break
        }
        currentCache.before = next
        const missing = [...targetIds].filter(
          (id) => currentCache.titles[id] === undefined,
        )
        if (!missing.length) {
          complete = true
          break
        }
        // The header list is newest first. Once its last row is strictly older
        // than the oldest missing wanted note, no later page can contain one.
        const missingTimes = missing.map((id) => targetTimes.get(id) ?? null)
        if (missingTimes.every((time): time is number => time !== null)) {
          const last = result.notes.at(-1)
          const lastTime =
            last?.createdAt === undefined
              ? NaN
              : new Date(last.createdAt).getTime()
          if (
            Number.isFinite(lastTime) &&
            lastTime < Math.min(...missingTimes)
          ) {
            stoppedEarly = true
            break
          }
        }
        // A cursor that does not advance would never end the scan.
        if (seen.has(next)) break
        seen.add(next)
        before = next
      }
      // Only a complete scan (or newest-first cutoff) proves a loaded encrypted
      // note has no readable header. Do not store those fallbacks in the cache
      // unless the server scan reached the end.
      if (complete || stoppedEarly) {
        for (const id of targetIds)
          titles[id] ??= currentCache.titles[id] ?? encryptionText('untitled')
        publish(true)
      } else publish()
    })().catch(() => {
      // Keep concealed cards until the next unlock or list refresh.
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [
    activeVaultId,
    browserWorkOnly,
    encryptedIdsKey,
    encryptionText,
    ownerId,
    titleRefresh,
    vaultUnlocked,
  ])

  return decrypted
}
