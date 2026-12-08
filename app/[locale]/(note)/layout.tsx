import type {Metadata} from 'next'
import {NextIntlClientProvider} from 'next-intl'
import {getMessages, getTranslations} from 'next-intl/server'
import {ViewTransition} from 'react'
import NoteCollectionLayout from '~/components/note/note-collection-layout'
import {encryptionRepository} from '~/lib/notes/encryption/server-http'
import {requireAuth} from '~/server-utils'
import {genRandom} from '~/util'
import NoteQueryProvider from '~/components/note/note-query-provider'

export const instant = false

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations()
  const appName = process.env.SERVICE_SHORTNAME ?? t('common.app')

  return {
    title: `${t('note.title')} | ${appName}`,
    description: t('common.slogan'),
  }
}

export default async function NoteLayout({children}: LayoutProps<'/[locale]'>) {
  const {userInfo} = await requireAuth()
  const noteMessages = (await getMessages()).note
  const encryptionVisible =
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED === 'true' ||
    Boolean(await encryptionRepository.getVault(userInfo.id))

  return (
    <NextIntlClientProvider messages={{note: noteMessages}}>
      <ViewTransition update="none">
        <NoteQueryProvider key={userInfo.id} ownerId={userInfo.id}>
          <NoteCollectionLayout
            ownerId={userInfo.id}
            encryptionVisible={encryptionVisible}
            creationLabel={genRandom(noteMessages.creation)}
          >
            {children}
          </NoteCollectionLayout>
        </NoteQueryProvider>
      </ViewTransition>
    </NextIntlClientProvider>
  )
}
