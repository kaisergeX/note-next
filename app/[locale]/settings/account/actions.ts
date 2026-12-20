'use server'

import {revalidatePath, updateTag} from 'next/cache'
import {accountRepository} from '~/db/helper/account'
import {getNoteListCacheKey, getNoteTrashCacheKey} from '~/db/helper'
import {requireAuth} from '~/server-utils'
import {startReauthentication} from '~/lib/account/start-reauth'

export async function getBulkTrashCountAction(expectedOwnerId: string) {
  const {userInfo} = await requireAuth()
  if (userInfo.id !== expectedOwnerId)
    return {status: 'account_changed' as const}
  try {
    return {
      status: 'success' as const,
      count: await accountRepository.activeNoteCount(userInfo.id),
    }
  } catch {
    return {status: 'retryable_error' as const}
  }
}

export async function moveAllNotesToTrashAction(expectedOwnerId: string) {
  const {userInfo} = await requireAuth()
  if (userInfo.id !== expectedOwnerId)
    return {status: 'account_changed' as const}
  let result
  try {
    result = await accountRepository.moveAllNotesToTrash(userInfo.id)
    if (!result) return {status: 'unavailable' as const}
  } catch {
    console.error('Bulk note trash failed')
    return {status: 'retryable_error' as const}
  }
  try {
    updateTag(getNoteListCacheKey(userInfo.id))
    updateTag(getNoteTrashCacheKey(userInfo.id))
    revalidatePath('/[locale]/(note)', 'layout')
    revalidatePath('/[locale]/settings/account', 'page')
  } catch {
    console.error('Bulk note cache invalidation failed')
  }
  return {status: 'success' as const, count: result.count}
}

export async function beginAccountDeletionAction(
  locale: string,
  expectedOwnerId: string,
) {
  const {userInfo} = await requireAuth()
  if (userInfo.id !== expectedOwnerId)
    return {status: 'account_changed' as const}
  await startReauthentication('accountDeletion', userInfo, locale)
}
