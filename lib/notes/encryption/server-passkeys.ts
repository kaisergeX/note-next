import 'server-only'
import {randomUUID} from 'node:crypto'
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server'
import {and, count, eq, gt, isNotNull, lte, sql} from 'drizzle-orm'
import {z} from 'zod'
import {db} from '~/db'
import {usersTable} from '~/db/schema/users'
import {noteVaultsTable} from '~/db/schema/note-vaults'
import {
  notePasskeysTable as credentials,
  notePasskeyChallengesTable as challenges,
} from '~/db/schema/note-passkeys'
import {
  canonicalIdSchema as id,
  encodeBase64url,
  decodeBase64url,
} from './protocol'
const MAX_OUTSTANDING = 8
const VALID_TRANSPORTS = new Set<string>([
  'ble',
  'cable',
  'hybrid',
  'internal',
  'nfc',
  'smart-card',
  'usb',
])
function sanitizeTransports(
  transports: readonly string[] | null | undefined,
): string[] | undefined {
  if (!transports?.length) return undefined
  const filtered = transports.filter((value) => VALID_TRANSPORTS.has(value))
  return filtered.length ? filtered : undefined
}
const registration = z.strictObject({
  id: z.string().max(2048),
  rawId: z.string().max(2048),
  type: z.literal('public-key'),
  response: z.strictObject({
    clientDataJSON: z.string().max(16384),
    attestationObject: z.string().max(65536),
    transports: z.array(z.string().max(50)).max(10).optional(),
    publicKeyAlgorithm: z.number().optional(),
    publicKey: z.string().max(16384).optional(),
    authenticatorData: z.string().max(16384).optional(),
  }),
  clientExtensionResults: z.strictObject({}).default({}),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
})
const assertion = z.strictObject({
  id: z.string().max(2048),
  rawId: z.string().max(2048),
  type: z.literal('public-key'),
  response: z.strictObject({
    clientDataJSON: z.string().max(16384),
    authenticatorData: z.string().max(16384),
    signature: z.string().max(16384),
    userHandle: z.string().max(2048).optional(),
  }),
  clientExtensionResults: z.strictObject({}).default({}),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
})
const schema = z.discriminatedUnion('operation', [
  z.strictObject({operation: z.literal('register-options'), vaultId: id}),
  z.strictObject({
    operation: z.literal('register-verify'),
    ceremonyId: id,
    response: registration,
  }),
  z.strictObject({
    operation: z.literal('assertion-options'),
    vaultId: id,
    credentialId: z.string().max(2048),
  }),
  z.strictObject({
    operation: z.literal('assertion-verify'),
    ceremonyId: id,
    response: assertion,
  }),
])
type PasskeyDb = Pick<typeof db, 'insert' | 'select'>
export async function persistPasskeyCredential(
  tx: PasskeyDb,
  params: {
    credentialId: string
    ownerId: string
    vaultId: string
    rpId: string
    publicKey: string
    counter: number
    transports: string[]
  },
) {
  const inserted = await tx
    .insert(credentials)
    .values({
      credentialId: params.credentialId,
      ownerId: params.ownerId,
      vaultId: params.vaultId,
      rpId: params.rpId,
      publicKey: params.publicKey,
      counter: params.counter,
      transports: params.transports,
      provisionalExpiresAt: sql`now() + interval '24 hours'`,
    })
    .onConflictDoNothing()
    .returning({credentialId: credentials.credentialId})
  if (inserted.length)
    return {status: 'success' as const, credentialId: params.credentialId}
  const [stored] = await tx
    .select({
      credentialId: credentials.credentialId,
      publicKey: credentials.publicKey,
    })
    .from(credentials)
    .where(
      and(
        eq(credentials.ownerId, params.ownerId),
        eq(credentials.credentialId, params.credentialId),
        eq(credentials.vaultId, params.vaultId),
        eq(credentials.rpId, params.rpId),
      ),
    )
    .limit(1)
  return stored && stored.publicKey === params.publicKey
    ? {status: 'success' as const, credentialId: params.credentialId}
    : {status: 'unavailable' as const}
}
export async function passkeyCeremony(
  ownerId: string,
  origin: string,
  input: unknown,
  database: typeof db = db,
) {
  const parsed = schema.safeParse(input)
  if (!parsed.success) return {status: 'invalid_input'}
  const v = parsed.data
  // Configuration is authoritative; never infer relying-party trust from Host.
  const configured = process.env.AUTH_URL?.trim()
  if (!configured) return {status: 'unavailable'}
  let trusted: URL
  try {
    trusted = new URL(configured)
  } catch {
    return {status: 'unavailable'}
  }
  if (
    (trusted.protocol !== 'http:' && trusted.protocol !== 'https:') ||
    trusted.origin !== origin
  )
    return {status: 'unavailable'}
  const rpID = trusted.hostname
  return database.transaction(async (tx) => {
    const [user] = await tx
      .select({id: usersTable.id})
      .from(usersTable)
      .where(eq(usersTable.id, ownerId))
      .for('update')
    if (!user) return {status: 'unavailable'}
    if (
      v.operation === 'register-options' ||
      v.operation === 'register-verify'
    ) {
      const [vault] = await tx
        .select({
          id: noteVaultsTable.id,
          authorizationVersion: noteVaultsTable.authorizationVersion,
        })
        .from(noteVaultsTable)
        .where(eq(noteVaultsTable.ownerId, ownerId))
        .limit(1)
      if (vault) {
        if (vault.authorizationVersion !== 1) return {status: 'disabled'}
        if (v.operation === 'register-options' && v.vaultId !== vault.id)
          return {status: 'invalid_input'}
      } else if (process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED !== 'true')
        return {status: 'disabled'}
    }
    await tx
      .delete(challenges)
      .where(
        and(
          eq(challenges.ownerId, ownerId),
          lte(challenges.expiresAt, sql`now()`),
        ),
      )
    await tx
      .delete(credentials)
      .where(
        and(
          eq(credentials.ownerId, ownerId),
          lte(credentials.provisionalExpiresAt, sql`now()`),
        ),
      )
    if (
      v.operation === 'register-options' ||
      v.operation === 'assertion-options'
    ) {
      const [outstanding] = await tx
        .select({total: count()})
        .from(challenges)
        .where(
          and(
            eq(challenges.ownerId, ownerId),
            eq(challenges.kind, v.operation),
          ),
        )
      if (outstanding.total >= MAX_OUTSTANDING) return {status: 'unavailable'}
      if (v.operation === 'register-options') {
        const [provisional] = await tx
          .select({total: count()})
          .from(credentials)
          .where(
            and(
              eq(credentials.ownerId, ownerId),
              isNotNull(credentials.provisionalExpiresAt),
            ),
          )
        // A registration reserves a slot until it is consumed or expires.
        if (outstanding.total + provisional.total >= MAX_OUTSTANDING)
          return {status: 'unavailable'}
      }
      let storedTransports: string[] | undefined
      if (v.operation === 'assertion-options') {
        const [credential] = await tx
          .select()
          .from(credentials)
          .where(
            and(
              eq(credentials.ownerId, ownerId),
              eq(credentials.credentialId, v.credentialId),
              eq(credentials.vaultId, v.vaultId),
              eq(credentials.rpId, rpID),
            ),
          )
        if (!credential) return {status: 'unavailable'}
        storedTransports = sanitizeTransports(credential.transports)
      }
      const options =
        v.operation === 'register-options'
          ? await generateRegistrationOptions({
              rpName: 'Eton notes',
              rpID,
              userName: ownerId,
              // The generated per-registration handle lets a resident passkey
              // coexist with the current one on the same authenticator.
              authenticatorSelection: {
                residentKey: 'required',
                userVerification: 'required',
              },
              supportedAlgorithmIDs: [-7, -257],
              attestationType: 'none',
            })
          : await generateAuthenticationOptions({
              rpID,
              allowCredentials: [
                {
                  id: v.credentialId,
                  ...(storedTransports ? {transports: storedTransports} : {}),
                },
              ],
              userVerification: 'required',
            })
      const ceremonyId = randomUUID()
      await tx.insert(challenges).values({
        id: ceremonyId,
        ownerId,
        vaultId: v.vaultId,
        kind: v.operation,
        challenge: options.challenge,
        credentialId:
          v.operation === 'assertion-options' ? v.credentialId : null,
        origin,
        rpId: rpID,
        expiresAt: sql`now() + interval '5 minutes'`,
      })
      return {status: 'success', ceremonyId, options}
    }
    const [challenge] = await tx
      .delete(challenges)
      .where(
        and(
          eq(challenges.id, v.ceremonyId),
          eq(challenges.ownerId, ownerId),
          eq(challenges.origin, origin),
          eq(challenges.rpId, rpID),
          eq(
            challenges.kind,
            v.operation === 'register-verify'
              ? 'register-options'
              : 'assertion-options',
          ),
          gt(challenges.expiresAt, sql`now()`),
        ),
      )
      .returning()
    if (!challenge) return {status: 'invalid_input'}
    if (v.operation === 'register-verify') {
      const [vault] = await tx
        .select({id: noteVaultsTable.id})
        .from(noteVaultsTable)
        .where(eq(noteVaultsTable.ownerId, ownerId))
        .limit(1)
      if (vault && vault.id !== challenge.vaultId)
        return {status: 'invalid_input'}
    }
    if (v.operation === 'register-verify') {
      let verified
      try {
        verified = await verifyRegistrationResponse({
          response: v.response as RegistrationResponseJSON,
          expectedChallenge: challenge.challenge,
          expectedOrigin: origin,
          expectedRPID: rpID,
          requireUserVerification: true,
          supportedAlgorithmIDs: [-7, -257],
        })
      } catch {
        return {status: 'invalid_input'}
      }
      if (!verified.verified || !verified.registrationInfo)
        return {status: 'invalid_input'}
      const c = verified.registrationInfo.credential
      return persistPasskeyCredential(tx, {
        credentialId: c.id,
        ownerId,
        vaultId: challenge.vaultId,
        rpId: rpID,
        publicKey: encodeBase64url(c.publicKey),
        counter: c.counter,
        transports: c.transports ?? [],
      })
    }
    if (challenge.credentialId !== v.response.id)
      return {status: 'invalid_input'}
    const [credential] = await tx
      .select()
      .from(credentials)
      .where(
        and(
          eq(credentials.ownerId, ownerId),
          eq(credentials.credentialId, v.response.id),
          eq(credentials.vaultId, challenge.vaultId),
          eq(credentials.rpId, rpID),
        ),
      )
    if (!credential) return {status: 'invalid_input'}
    let verified
    try {
      verified = await verifyAuthenticationResponse({
        response: v.response as AuthenticationResponseJSON,
        expectedChallenge: challenge.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: credential.credentialId,
          publicKey: decodeBase64url(credential.publicKey),
          counter: credential.counter,
        },
      })
    } catch {
      return {status: 'invalid_input'}
    }
    if (!verified.verified) return {status: 'invalid_input'}
    await tx
      .update(credentials)
      .set({
        counter: verified.authenticationInfo.newCounter,
        verifiedAt: sql`now()`,
      })
      .where(
        and(
          eq(credentials.credentialId, credential.credentialId),
          eq(credentials.ownerId, ownerId),
          eq(credentials.vaultId, challenge.vaultId),
          eq(credentials.rpId, rpID),
        ),
      )
    return {status: 'success', credentialId: credential.credentialId}
  })
}
