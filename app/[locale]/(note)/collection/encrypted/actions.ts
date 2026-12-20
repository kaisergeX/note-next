'use server'

import {requireAuth} from '~/server-utils'
import {startReauthentication} from '~/lib/account/start-reauth'

export async function beginVaultSetupVerificationAction(
  locale: string,
  expectedOwnerId: string,
) {
  const {userInfo} = await requireAuth()
  if (userInfo.id !== expectedOwnerId)
    return {status: 'account_changed' as const}
  await startReauthentication('vaultSetup', userInfo, locale)
}
