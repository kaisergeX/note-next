// TEST ONLY. Preload into a local test server to answer Google's OpenID
// endpoints, so the real sign-in callbacks can run without Google:
//   node --import ./scripts/fake-google.mjs node_modules/next/dist/bin/next start
// The "authorization code" is the base64url JSON profile to sign in as.
const issuer = 'https://accounts.google.com'
const tokenEndpoint = 'https://oauth2.googleapis.com/token'
const realFetch = globalThis.fetch

const encode = (value) =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url === `${issuer}/.well-known/openid-configuration`)
    return Response.json({
      issuer,
      authorization_endpoint: `${issuer}/o/oauth2/v2/auth`,
      token_endpoint: tokenEndpoint,
      userinfo_endpoint: 'https://openidconnect.googleapis.com/v1/userinfo',
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'],
    })
  if (url === tokenEndpoint) {
    const code = new URLSearchParams(init?.body).get('code')
    const profile = JSON.parse(Buffer.from(code, 'base64url').toString())
    const now = Math.floor(Date.now() / 1000)
    const idToken = [
      encode({alg: 'RS256'}),
      encode({
        iss: issuer,
        aud: process.env.GOOGLE_CLIENT_ID,
        sub: profile.email,
        email: profile.email,
        email_verified: true,
        name: 'Fake Google account',
        iat: now,
        exp: now + 300,
      }),
      // Not checked: the token arrives straight from the token endpoint.
      'signature',
    ].join('.')
    return Response.json({
      access_token: 'fake-access-token',
      token_type: 'Bearer',
      expires_in: 300,
      id_token: idToken,
    })
  }
  return realFetch(input, init)
}
