import {cn} from 'cn'
import type {ReactNode} from 'react'
import type {NoteTheme} from '~/db/schema/notes'
import {sanitizeNoteHtml} from '~/lib/notes/html'

export default function NoteCard({
  theme,
  children,
  className,
}: {
  theme?: NoteTheme | null
  children: ReactNode
  className?: string
}) {
  const cardTheme = theme && theme !== 'encrypted' ? theme : null
  return (
    <div
      className={cn(
        'group relative rounded-lg transition-shadow',
        cardTheme
          ? `dialog-${cardTheme} shadow-theme-${cardTheme}`
          : 'bg-paper-raised border-hairline hover:shadow-sheet focus-within:shadow-sheet border',
        className,
      )}
    >
      {children}
    </div>
  )
}

export const noteCardTriggerClass =
  'block h-auto w-full flex-1 p-4 text-left font-normal whitespace-normal'

export const noteTitleClass =
  'prose sm:prose-lg line-clamp-3 font-semibold wrap-anywhere sm:leading-normal'

export function NoteCardFooter({
  children,
  actions,
}: {
  children?: ReactNode
  actions?: ReactNode
}) {
  return (
    <footer className="flex items-center justify-between gap-2 px-3 pt-1 pb-2">
      <div className="text-ink-muted min-w-0 text-xs">{children}</div>
      <div className="shrink-0">{actions}</div>
    </footer>
  )
}

export function NoteCardEmpty({label}: {label: string}) {
  return <p className="text-ink-muted font-serif text-base italic">{label}</p>
}

export function NoteEmptyState({
  title,
  body,
  status = false,
}: {
  title: string
  body: string
  status?: boolean
}) {
  return (
    <section
      {...(status ? {role: 'status'} : undefined)}
      className="bg-dotgrid border-hairline rounded-xl border px-4 py-16 text-center"
    >
      <h2 className="font-serif text-xl">{title}</h2>
      <p className="text-ink-muted mt-2 text-sm">{body}</p>
    </section>
  )
}

export function NoteCardSummary({
  title,
  content,
  theme,
  plainText = false,
  compact = false,
  bodyText,
}: {
  title: string | null
  content: string | null
  theme?: NoteTheme | null
  plainText?: boolean
  compact?: boolean
  bodyText?: string
}) {
  const prose =
    theme && theme !== 'encrypted' ? `prose-${theme}` : 'prose-appearance'
  return (
    <>
      {title && (
        <article
          className={cn(noteTitleClass, prose)}
          {...(plainText
            ? {children: title}
            : {dangerouslySetInnerHTML: {__html: sanitizeNoteHtml(title)}})}
        />
      )}
      {(bodyText ?? content) ? (
        <article
          className={cn(
            'prose wrap-anywhere',
            title && 'pt-3',
            compact ? 'line-clamp-2' : 'line-clamp-10',
            prose,
          )}
          {...(bodyText !== undefined || plainText
            ? {children: bodyText ?? content}
            : {dangerouslySetInnerHTML: {__html: sanitizeNoteHtml(content)}})}
        />
      ) : null}
    </>
  )
}
