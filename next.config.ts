import type {NextConfig} from 'next'
import createNextIntlPlugin from 'next-intl/plugin'

const nextConfig: NextConfig = {
  transpilePackages: ['@kaiverse/k'],
  cacheComponents: true,
  partialPrefetching: true,
  cacheLife: {
    neverRevalidate: {
      revalidate: 2592000, // 30 days in seconds
    },
  },
  experimental: {
    globalNotFound: true,
    optimizePackageImports: ['@kaiverse/k'],
    instantInsights: {
      validationLevel: 'manual-warning',
    },
  },
  // There is deliberately no script policy: see
  // docs/note-encryption/release-readiness.md.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
          },
          {key: 'X-Content-Type-Options', value: 'nosniff'},
        ],
      },
    ]
  },
  images: {
    formats: ['image/avif', 'image/webp'],
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'ui-avatars.com',
      },
      {
        protocol: 'https',
        hostname: '*.googleusercontent.com',
      },
    ],
  },
}

const withNextIntl = createNextIntlPlugin()

export default withNextIntl(nextConfig)
