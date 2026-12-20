import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readEncryptionBody} from '../lib/notes/encryption/read-body'
import {
  formatEncryptionError,
  handleEncryptedMutation,
  hasValidOrigin,
  hasValidSaveOrigin,
} from '../lib/notes/encryption/mutation-http'
const bytes = (value: string) => new TextEncoder().encode(value)
test('bounds actual streamed bytes with no content length before JSON buffering', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(bytes('{"a":"'))
      controller.enqueue(bytes('x'.repeat(100)))
    },
    cancel() {
      cancelled = true
    },
  })
  await assert.rejects(
    readEncryptionBody({body, headers: new Headers()}, 16),
    RangeError,
  )
  assert.equal(cancelled, true)
})
test('checks declared size, UTF-8 bytes, malformed UTF-8 and strict JSON', async () => {
  await assert.rejects(
    readEncryptionBody(
      {body: null, headers: new Headers({'content-length': '100'})},
      10,
    ),
    RangeError,
  )
  const stream = (value: Uint8Array<ArrayBuffer>) =>
    new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(c) {
        c.enqueue(value)
        c.close()
      },
    })
  await assert.rejects(
    readEncryptionBody(
      {body: stream(bytes('"世界"')), headers: new Headers()},
      5,
    ),
    RangeError,
  )
  await assert.rejects(
    readEncryptionBody({
      body: stream(new Uint8Array([255])),
      headers: new Headers(),
    }),
    TypeError,
  )
  await assert.rejects(
    readEncryptionBody({body: stream(bytes('{')), headers: new Headers()}),
    SyntaxError,
  )
  assert.deepEqual(
    await readEncryptionBody({
      body: stream(bytes('{"ok":true}')),
      headers: new Headers(),
    }),
    {ok: true},
  )
})

test('hasValidOrigin honors AUTH_URL, fails closed when malformed, and falls back when unset', () => {
  const request = (
    origin: string | null,
    nextOrigin = 'http://localhost:3000',
  ) => ({
    headers: new Headers(origin === null ? {} : {origin}),
    nextUrl: {origin: nextOrigin},
  })
  assert.equal(hasValidOrigin(request(null), 'https://notes.example'), false)
  assert.equal(
    hasValidOrigin(
      request('https://notes.example', 'http://127.0.0.1:3000'),
      'https://notes.example/callback',
    ),
    true,
  )
  assert.equal(
    hasValidOrigin(
      request('http://127.0.0.1:3000', 'http://127.0.0.1:3000'),
      'https://notes.example',
    ),
    false,
  )
  assert.equal(
    hasValidOrigin(request('http://localhost:3000'), 'not-a-valid-url'),
    false,
  )
  assert.equal(hasValidOrigin(request('null'), 'file:///etc/passwd'), false)
  assert.equal(hasValidOrigin(request('http://localhost:3000'), ''), true)
  assert.equal(hasValidOrigin(request('http://evil.invalid'), undefined), false)
})

test('handleEncryptedMutation isolates body parsing from operation errors and sanitizes error logs', async () => {
  const stream = (value: Uint8Array<ArrayBuffer>) =>
    new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(c) {
        c.enqueue(value)
        c.close()
      },
    })
  const reply = (body: unknown, status = 200) => ({body, status})
  const authorize = async () => ({ownerId: 'owner-1'})
  const tooLarge = await handleEncryptedMutation(
    {body: null, headers: new Headers({'content-length': '100'})},
    'PUT /test',
    authorize,
    async () => ({status: 'success'}),
    reply,
    10,
  )
  assert.deepEqual(tooLarge, {status: 413, body: {status: 'invalid_input'}})
  const badJson = await handleEncryptedMutation(
    {body: stream(bytes('{')), headers: new Headers()},
    'PUT /test',
    authorize,
    async () => ({status: 'success'}),
    reply,
  )
  assert.deepEqual(badJson, {status: 400, body: {status: 'invalid_input'}})
  const badUtf8 = await handleEncryptedMutation(
    {body: stream(new Uint8Array([255])), headers: new Headers()},
    'PUT /test',
    authorize,
    async () => ({status: 'success'}),
    reply,
  )
  assert.deepEqual(badUtf8, {status: 400, body: {status: 'invalid_input'}})

  const prevError = console.error
  const logged: unknown[][] = []
  console.error = (...args: unknown[]) => logged.push(args)
  try {
    const streamAbort = await handleEncryptedMutation(
      {
        body: new ReadableStream<Uint8Array<ArrayBuffer>>({
          pull() {
            throw new TypeError('terminated')
          },
        }),
        headers: new Headers(),
      },
      'PUT /test',
      authorize,
      async () => ({status: 'success'}),
      reply,
    )
    assert.deepEqual(streamAbort, {
      status: 503,
      body: {status: 'retryable_error'},
    })
    const opTypeError = await handleEncryptedMutation(
      {body: stream(bytes('{"ok":true}')), headers: new Headers()},
      'PUT /test',
      authorize,
      async () => {
        throw new TypeError('internal bug')
      },
      reply,
    )
    assert.deepEqual(opTypeError, {
      status: 503,
      body: {status: 'retryable_error'},
    })
    assert.equal(logged.length, 2)
  } finally {
    console.error = prevError
  }

  const drizzleErr = Object.assign(
    new Error(
      'Failed query: insert into "notes" values ($1)\nparams: SECRET_PLAINTEXT',
    ),
    {cause: Object.assign(new Error('duplicate key value'), {code: '23505'})},
  )
  assert.deepEqual(formatEncryptionError(drizzleErr), {
    code: '23505',
    message: 'duplicate key value',
  })
  assert.deepEqual(
    formatEncryptionError(
      new Error('Failed query: select * from notes\nparams: SECRET'),
    ),
    {message: 'Database query failed'},
  )
})

test('ordinary saves accept AUTH_URL or their own origin, and nothing else', () => {
  const request = (origin: string | null) => ({
    headers: new Headers(origin === null ? {} : {origin}),
    nextUrl: {origin: 'https://preview.example'},
  })
  const authUrl = 'https://notes.example'
  for (const origin of [authUrl, 'https://preview.example']) {
    assert.equal(hasValidSaveOrigin(request(origin), authUrl), true)
    assert.equal(hasValidSaveOrigin(request(origin), ''), origin !== authUrl)
  }
  for (const origin of [null, 'null', 'https://evil.invalid'])
    assert.equal(hasValidSaveOrigin(request(origin), authUrl), false)
  // Vault and encrypted-note routes keep the single trusted origin.
  assert.equal(
    hasValidOrigin(request('https://preview.example'), authUrl),
    false,
  )
})
