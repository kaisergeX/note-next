import {test} from 'node:test'
import assert from 'node:assert/strict'
import {
  assertPasskey,
  enrollPasskey,
  PasskeyUnavailable,
  VaultAuthenticationRequired,
  VaultVerificationRequired,
  type UnusedPasskey,
} from '../lib/notes/encryption/passkey'
import {encodeBase64url} from '../lib/notes/encryption/protocol'
import {startVaultTask} from '../lib/notes/encryption/runtime'
import {
  ENCRYPTED_OWNER_HEADER,
  EncryptedAccountChangedError,
} from '../lib/notes/encryption/sync'

const id = (n: number) =>
  `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const vaultId = id(1)
const ownerId = id(2)
const credentialBytes = new Uint8Array(16).fill(7)
const credentialId = encodeBase64url(credentialBytes)
const prfInput = encodeBase64url(new Uint8Array(32).fill(3))
const binding: [string, string, string] = ['localhost', credentialId, prfInput]

function mockBrowser(prfOutput: Uint8Array) {
  const noop = () => {}
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    value: {hidden: false, addEventListener: noop, removeEventListener: noop},
    configurable: true,
  })
  Object.defineProperty(globalThis, 'window', {
    value: {
      PublicKeyCredential: function () {},
      addEventListener: noop,
      removeEventListener: noop,
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      credentials: {
        create: async () => ({
          id: credentialId,
          rawId: credentialBytes.buffer.slice(0),
          type: 'public-key',
          authenticatorAttachment: 'platform',
          getClientExtensionResults: () => ({}),
          response: {
            clientDataJSON: new Uint8Array([1]).buffer,
            attestationObject: new Uint8Array([2]).buffer,
            getTransports: () => ['internal'],
          },
        }),
        get: async () => ({
          id: credentialId,
          rawId: credentialBytes.buffer.slice(0),
          type: 'public-key',
          authenticatorAttachment: 'platform',
          getClientExtensionResults: () => ({
            prf: {results: {first: prfOutput.buffer}},
          }),
          response: {
            clientDataJSON: new Uint8Array([1]).buffer,
            authenticatorData: new Uint8Array([2]).buffer,
            signature: new Uint8Array([3]).buffer,
            userHandle: new Uint8Array([4]).buffer,
          },
        }),
      },
    },
    configurable: true,
  })
  return () => {
    for (const [key, desc] of [
      ['window', prevWindow],
      ['navigator', prevNavigator],
      ['document', prevDocument],
    ] as const) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}

async function withFetch(
  handler: (operation: string, headers: Headers) => Response,
  run: () => Promise<void>,
) {
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {operation: string}
    return handler(body.operation, new Headers(init?.headers))
  }) as typeof fetch
  try {
    await run()
  } finally {
    globalThis.fetch = prevFetch
  }
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: {'Content-Type': 'application/json'},
  })

const okOptions = (operation: string) =>
  json({
    status: 'success',
    ceremonyId: id(10),
    options:
      operation === 'register-options'
        ? {
            rp: {id: 'localhost', name: 'Eton'},
            user: {
              id: encodeBase64url(new Uint8Array([1, 2])),
              name: 'u@test.invalid',
              displayName: 'User',
            },
            challenge: encodeBase64url(new Uint8Array(16).fill(5)),
            pubKeyCredParams: [{type: 'public-key', alg: -7}],
            authenticatorSelection: {userVerification: 'required'},
          }
        : {
            rpId: 'localhost',
            challenge: encodeBase64url(new Uint8Array(16).fill(6)),
            allowCredentials: [{id: credentialId, type: 'public-key'}],
          },
  })

test('ceremony maps 401 and unauthenticated responses to VaultAuthenticationRequired', async () => {
  const prf = new Uint8Array(32).fill(9)
  const restore = mockBrowser(prf)
  try {
    for (const [label, failingOp, responseFactory] of [
      [
        'register-options 401 json',
        'register-options',
        () => json({status: 'unauthenticated'}, 401),
      ],
      [
        'register-verify 401 json',
        'register-verify',
        () => json({status: 'unauthenticated'}, 401),
      ],
      [
        'register-options 401 non-json',
        'register-options',
        () => new Response('Unauthorized', {status: 401}),
      ],
      [
        'register-options 200 unauthenticated',
        'register-options',
        () => json({status: 'unauthenticated'}, 200),
      ],
    ] as const) {
      await withFetch(
        (op) => (op === failingOp ? responseFactory() : okOptions(op)),
        async () => {
          const task = startVaultTask(ownerId)
          try {
            await assert.rejects(
              enrollPasskey(vaultId, task),
              VaultAuthenticationRequired,
              label,
            )
          } finally {
            task.end()
          }
        },
      )
    }

    for (const [label, failingOp, responseFactory] of [
      [
        'assertion-options 401 json',
        'assertion-options',
        () => json({status: 'unauthenticated'}, 401),
      ],
      [
        'assertion-options 401 non-json',
        'assertion-options',
        () => new Response('Unauthorized', {status: 401}),
      ],
      [
        'assertion-verify 401 json',
        'assertion-verify',
        () => json({status: 'unauthenticated'}, 401),
      ],
    ] as const) {
      prf.fill(9)
      await withFetch(
        (op) => (op === failingOp ? responseFactory() : okOptions(op)),
        async () => {
          const task = startVaultTask(ownerId)
          try {
            await assert.rejects(
              assertPasskey(vaultId, binding, task),
              VaultAuthenticationRequired,
              label,
            )
          } finally {
            task.end()
          }
        },
      )
      if (failingOp === 'assertion-verify') {
        assert.ok(
          prf.every((byte) => byte === 0),
          'PRF output must be zeroed on assertion-verify 401',
        )
      }
    }
  } finally {
    restore()
  }
})

test('ceremony preserves VaultVerificationRequired and PasskeyUnavailable', async () => {
  const restore = mockBrowser(new Uint8Array(32).fill(9))
  try {
    await withFetch(
      () => json({status: 'verification_required'}),
      async () => {
        const task = startVaultTask(ownerId)
        try {
          await assert.rejects(
            enrollPasskey(vaultId, task),
            VaultVerificationRequired,
          )
        } finally {
          task.end()
        }
      },
    )
    await withFetch(
      () => json({status: 'passkey_unavailable'}),
      async () => {
        const task = startVaultTask(ownerId)
        try {
          await assert.rejects(
            assertPasskey(vaultId, binding, task),
            PasskeyUnavailable,
          )
        } finally {
          task.end()
        }
      },
    )
  } finally {
    restore()
  }
})

test('enrollPasskey keeps a registered passkey when assertion-options returns 401', async () => {
  const restore = mockBrowser(new Uint8Array(32).fill(9))
  const unused: UnusedPasskey = {current: null}
  try {
    await withFetch(
      (op) => {
        if (op === 'register-options') return okOptions(op)
        if (op === 'register-verify')
          return json({status: 'success', credentialId})
        return json({status: 'unauthenticated'}, 401)
      },
      async () => {
        const task = startVaultTask(ownerId)
        try {
          await assert.rejects(
            enrollPasskey(vaultId, task, unused),
            VaultAuthenticationRequired,
          )
        } finally {
          task.end()
        }
      },
    )
    assert.equal(unused.current?.vaultId, vaultId)
    assert.equal(unused.current?.binding[1], credentialId)
  } finally {
    restore()
  }
})

test('ceremony sends expected owner header and maps 409/account_changed to EncryptedAccountChangedError', async () => {
  const prf = new Uint8Array(32).fill(9)
  const restore = mockBrowser(prf)
  try {
    const seenOwners: (string | null)[] = []
    await withFetch(
      (op, headers) => {
        seenOwners.push(headers.get(ENCRYPTED_OWNER_HEADER))
        if (op === 'register-options')
          return json({status: 'account_changed'}, 409)
        return okOptions(op)
      },
      async () => {
        const task = startVaultTask(ownerId)
        try {
          await assert.rejects(
            enrollPasskey(vaultId, task),
            EncryptedAccountChangedError,
          )
        } finally {
          task.end()
        }
      },
    )
    assert.deepEqual(seenOwners, [ownerId])

    prf.fill(9)
    await withFetch(
      (op, headers) => {
        assert.equal(headers.get(ENCRYPTED_OWNER_HEADER), ownerId)
        if (op === 'assertion-verify')
          return json({status: 'account_changed'}, 409)
        return okOptions(op)
      },
      async () => {
        const task = startVaultTask(ownerId)
        try {
          await assert.rejects(
            assertPasskey(vaultId, binding, task),
            EncryptedAccountChangedError,
          )
        } finally {
          task.end()
        }
      },
    )
    assert.ok(
      prf.every((byte) => byte === 0),
      'PRF output must be zeroed on assertion-verify 409',
    )
  } finally {
    restore()
  }
})

test('enrollPasskey succeeds when response.getTransports is undefined', async () => {
  const prf = new Uint8Array(32).fill(11)
  const restore = mockBrowser(prf)
  const originalCreate = navigator.credentials.create.bind(
    navigator.credentials,
  )
  navigator.credentials.create = async (options) => {
    const credential = (await originalCreate(options)) as unknown as {
      response: Record<string, unknown>
    }
    delete credential.response.getTransports
    return credential as unknown as Credential
  }
  const seenTransports: unknown[] = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      operation: string
      response?: {response?: {transports?: unknown}}
    }
    if (body.operation === 'register-verify') {
      seenTransports.push(body.response?.response?.transports)
      return json({status: 'success', credentialId})
    }
    if (body.operation === 'assertion-verify') {
      return json({status: 'success'})
    }
    return okOptions(body.operation)
  }) as typeof fetch
  try {
    const task = startVaultTask(ownerId)
    try {
      const result = await enrollPasskey(vaultId, task)
      try {
        assert.equal(result.binding[1], credentialId)
        assert.deepEqual(seenTransports, [[]])
      } finally {
        result.output.fill(0)
      }
    } finally {
      prf.fill(0)
      task.end()
    }
  } finally {
    globalThis.fetch = prevFetch
    restore()
  }
})
