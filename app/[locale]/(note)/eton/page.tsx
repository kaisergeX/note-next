import {NextIntlClientProvider} from 'next-intl'
import {getMessages} from 'next-intl/server'
import NotesCollection from '~/components/note/notes-collection'
import {getNotePage} from '~/db/helper/notes'
import {isEncryptionVisible} from '~/lib/notes/encryption/server-http'
import {requireAuth} from '~/server-utils'
import type {PropsWithLocale} from '~/types'
import {redirect} from '~/i18n/navigation'

export default async function Notes({
  params,
  searchParams,
}: PropsWithLocale<PageProps<'/[locale]/eton'>>) {
  const {userInfo} = await requireAuth()
  const locale = (await params).locale
  if ((await searchParams).work === 'browser')
    redirect({href: '/collection/browser-work', locale})
  const [initialPage, encryptionVisible, messages] = await Promise.all([
    getNotePage(userInfo.id),
    isEncryptionVisible(userInfo.id),
    getMessages({locale}),
  ])
  const noteMsgs = messages.note
  return (
    <main className="body-h-auto">
      <NextIntlClientProvider messages={{note: noteMsgs}}>
        <NotesCollection
          ownerId={userInfo.id}
          initialPage={initialPage}
          encryptionVisible={encryptionVisible}
        />
      </NextIntlClientProvider>
    </main>
  )
}
