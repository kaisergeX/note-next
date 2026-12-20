'use client'

import {SessionProvider} from 'next-auth/react'
import type {ReactNode} from 'react'
import {SerwistProvider} from '~/app/serwist'
import AppearanceSync from './appearance-sync'
import AccountDataSync from './account-data-sync'

export default function ProviderWrapper({children}: {children: ReactNode}) {
  return (
    <SerwistProvider
      swUrl="/sw.js"
      disable={process.env.NODE_ENV === 'development'}
      // Keep false app-wide: Serwist's default online reload tears down an
      // unlocked encrypted vault session before pending autosave/checkpoints
      // can flush; reconnect handlers resume sync in place.
      reloadOnOnline={false}
    >
      <SessionProvider>
        <AppearanceSync />
        <AccountDataSync />
        {children}
      </SessionProvider>
    </SerwistProvider>
  )
}
