/**
 * Decides whether a request to the auth route came from this app itself. A
 * cross-site form POST must not destroy a pending verification, so anything
 * that is not provably same-origin is treated as foreign and changes nothing.
 */
export function isSameOriginRequest({
  site,
  origin,
  requestOrigin,
  authUrl,
}: {
  site: string | null
  origin: string | null
  requestOrigin: string
  authUrl?: string | null
}) {
  if (site === 'same-origin') return true
  if (!origin) return false
  if (origin === requestOrigin) return true
  if (!authUrl) return false
  try {
    return origin === new URL(authUrl).origin
  } catch {
    return false
  }
}
