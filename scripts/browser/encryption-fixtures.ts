import type {Page} from '@playwright/test'

/**
 * Clamps `AbortSignal.timeout(ms)` for future navigations in this page so tests
 * that exercise request-timeout expiry do not wait out the full production
 * `ENCRYPTED_TIMEOUT_MS` (15 s, asserted in `note-encryption-storage.test.ts`).
 */
export async function clampAbortTimeouts(page: Page, maxMs = 1500) {
  await page.addInitScript((limit: number) => {
    const original = AbortSignal.timeout.bind(AbortSignal)
    Object.defineProperty(AbortSignal, 'timeout', {
      configurable: true,
      writable: true,
      value: (ms: number) => original(Math.min(ms, limit)),
    })
  }, maxMs)
}
