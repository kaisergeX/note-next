export const DELETE_VERIFICATION_SECONDS = 5 * 60
export const VAULT_SETUP_VERIFICATION_SECONDS = 15 * 60

function remainingMs(verifiedAt: unknown, seconds: number, now: number) {
  if (
    typeof verifiedAt !== 'number' ||
    !Number.isFinite(verifiedAt) ||
    verifiedAt > now
  )
    return 0
  return Math.max(0, verifiedAt + seconds * 1000 - now)
}

export function hasFreshDeleteVerification(
  verifiedAt: unknown,
  now = Date.now(),
) {
  return remainingMs(verifiedAt, DELETE_VERIFICATION_SECONDS, now) > 0
}

export function vaultSetupVerificationRemainingMs(
  verifiedAt: unknown,
  now = Date.now(),
) {
  return remainingMs(verifiedAt, VAULT_SETUP_VERIFICATION_SECONDS, now)
}
