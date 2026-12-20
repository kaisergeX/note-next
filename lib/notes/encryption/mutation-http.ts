import {MalformedBodyError, readEncryptionBody} from './read-body'

const loggedOriginMismatches = new Set<string>()
function warnOriginMismatch(key: string, detail: string) {
  if (loggedOriginMismatches.has(key) || loggedOriginMismatches.size >= 16)
    return
  loggedOriginMismatches.add(key)
  console.warn(`[note-origin] Rejected mutation: ${detail}`)
}

export function hasValidOrigin(
  request: {headers: Pick<Headers, 'get'>; nextUrl: {origin: string}},
  authUrl = process.env.AUTH_URL,
) {
  const origin = request.headers.get('origin')
  if (!origin) return false
  const configured = authUrl?.trim()
  if (configured) {
    try {
      const parsed = new URL(configured)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        warnOriginMismatch(
          `scheme:${parsed.protocol}`,
          `AUTH_URL uses unsupported protocol (${parsed.protocol})`,
        )
        return false
      }
      if (origin !== parsed.origin) {
        const safeOrigin = JSON.stringify(origin).slice(0, 200)
        warnOriginMismatch(
          `mismatch:${parsed.origin}`,
          `Origin ${safeOrigin} does not match configured AUTH_URL origin ${parsed.origin}`,
        )
        return false
      }
      return true
    } catch {
      warnOriginMismatch('invalid-auth-url', 'AUTH_URL is not a valid URL')
      return false
    }
  }
  return origin === request.nextUrl.origin
}

/**
 * Ordinary saves also accept the request's own origin, so a deployment reachable
 * on more addresses than `AUTH_URL` keeps saving on all of them. Vault and
 * encrypted-note routes stay on `hasValidOrigin`.
 */
export function hasValidSaveOrigin(
  request: {headers: Pick<Headers, 'get'>; nextUrl: {origin: string}},
  authUrl = process.env.AUTH_URL,
) {
  return (
    request.headers.get('origin') === request.nextUrl.origin ||
    hasValidOrigin(request, authUrl)
  )
}

export function extractErrorCode(error: unknown): string | undefined {
  let current: unknown = error
  for (
    let depth = 0;
    depth < 4 && current && typeof current === 'object';
    depth++
  ) {
    const candidate = (current as {code?: unknown}).code
    if (typeof candidate === 'string' && candidate) return candidate
    current = (current as {cause?: unknown}).cause
  }
  return undefined
}

export function formatEncryptionError(error: unknown): {
  code?: string
  message: string
} {
  const code = extractErrorCode(error)
  const rawMessage =
    error instanceof Error
      ? error.message
      : error &&
          typeof error === 'object' &&
          typeof (error as {message?: unknown}).message === 'string'
        ? (error as {message: string}).message
        : String(error)
  let safeMessage = rawMessage
  if (safeMessage.startsWith('Failed query:')) {
    const cause =
      error && typeof error === 'object'
        ? (error as {cause?: unknown}).cause
        : undefined
    const causeMessage =
      cause instanceof Error
        ? cause.message
        : cause &&
            typeof cause === 'object' &&
            typeof (cause as {message?: unknown}).message === 'string'
          ? (cause as {message: string}).message
          : ''
    safeMessage =
      causeMessage && !causeMessage.startsWith('Failed query:')
        ? causeMessage
        : 'Database query failed'
  }
  const message = safeMessage.replace(/\s+/g, ' ').trim().slice(0, 200)
  return code ? {code, message} : {message}
}

export function logEncryptionError(route: string, error: unknown) {
  console.error('[note-encryption] ' + route, formatEncryptionError(error))
}

export async function handleEncryptedMutation<TResponse>(
  request: Pick<Request, 'body' | 'headers'>,
  route: string,
  authorize: () => Promise<
    | {ownerId: string; vaultSetupVerifiedAt?: number; error?: undefined}
    | {error: TResponse; ownerId?: undefined; vaultSetupVerifiedAt?: undefined}
  >,
  run: (
    ownerId: string,
    input: unknown,
    vaultSetupVerifiedAt?: number,
  ) => Promise<unknown>,
  reply: (value: unknown, status?: number) => TResponse,
  limit?: number,
): Promise<TResponse> {
  const access = await authorize()
  if (access.error) return access.error
  let input: unknown
  try {
    input = await readEncryptionBody(request, limit)
  } catch (error) {
    const tooLarge = error instanceof RangeError
    const malformed =
      error instanceof SyntaxError || error instanceof MalformedBodyError
    if (!tooLarge && !malformed) logEncryptionError(route, error)
    return reply(
      {status: tooLarge || malformed ? 'invalid_input' : 'retryable_error'},
      tooLarge ? 413 : malformed ? 400 : 503,
    )
  }
  try {
    return reply(await run(access.ownerId!, input, access.vaultSetupVerifiedAt))
  } catch (error) {
    logEncryptionError(route, error)
    return reply({status: 'retryable_error'}, 503)
  }
}
