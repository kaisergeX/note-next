'use client'

import {cn} from 'cn'
import CharacterCount from '@tiptap/extension-character-count'
import Highlight from '@tiptap/extension-highlight'
import Placeholder from '@tiptap/extension-placeholder'
import {
  EditorContent,
  Extension,
  useEditor,
  useEditorState,
  type Editor,
  type FocusPosition,
  resolveFocusPosition,
} from '@tiptap/react'
import type {Node} from '@tiptap/pm/model'
import StarterKit from '@tiptap/starter-kit'
import {useEffect, useLayoutEffect, useRef} from 'react'
import {EDITOR_CONTENT_LIMIT} from '~/config/note'
import type {NoteTheme} from '~/db/schema/notes'
import {usePersistStore} from '~/store'
import {useDebounced} from '~/util/hooks'

type NoteEditorOptions = {
  initialValue?: string | null
  onChange: (value: string) => void
  onPressEnter?: () => void
  onFocus: () => void
  editorClassName?: string
  placeholder: string
  ariaLabel: string
  limitCharacter?: number
  autofocus?: FocusPosition
  pending?: boolean
  readOnly?: boolean
  theme?: NoteTheme | null
  editorVersion: number
  spellCheck?: boolean
}

const countCache = new WeakMap<Node, {characters: number; words: number}>()
function documentCounts(editor: Editor | null) {
  if (!editor) return {characters: 0, words: 0}
  const doc = editor.state.doc
  let counts = countCache.get(doc)
  if (!counts) {
    counts = {
      characters: editor.storage.characterCount.characters(),
      words: editor.storage.characterCount.words(),
    }
    countCache.set(doc, counts)
  }
  return counts
}

export function useNoteEditor({
  initialValue = '',
  onChange,
  onPressEnter,
  onFocus,
  editorClassName,
  placeholder,
  ariaLabel,
  limitCharacter,
  autofocus = false,
  pending = false,
  readOnly = false,
  theme,
  editorVersion,
  spellCheck,
}: NoteEditorOptions) {
  const enter = useRef(onPressEnter)
  const initialFocus = useRef(readOnly ? false : autofocus)
  const focusedEditor = useRef<Editor | null>(null)
  const userActed = useRef(false)
  // Watch from mount, while the note may still be loading, for the user choosing
  // a control: a press, an activation, or Tab. Focus that a modal dialog moves
  // on its own as it opens is not a choice. Typing early is not one either.
  useEffect(() => {
    if (initialFocus.current === false) return
    userActed.current = false
    const listeners = new AbortController()
    const options = {capture: true, signal: listeners.signal}
    const act = () => {
      userActed.current = true
    }
    window.addEventListener('pointerdown', act, options)
    window.addEventListener('click', act, options)
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Tab') act()
      },
      options,
    )
    return () => listeners.abort()
  }, [])
  useLayoutEffect(() => {
    enter.current = onPressEnter
  }, [onPressEnter])
  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        link: false,
        listKeymap: false,
        trailingNode: false,
      }),
      CharacterCount.configure({limit: limitCharacter ?? EDITOR_CONTENT_LIMIT}),
      Placeholder.configure({
        placeholder,
        emptyEditorClass:
          'first:before:float-left first:before:content-[attr(data-placeholder)] first:before:pointer-events-none first:before:h-0',
      }),
      Highlight,
      Extension.create({
        name: 'titleEnter',
        addKeyboardShortcuts: () => ({
          Enter: () => {
            if (!enter.current) return false
            enter.current()
            return true
          },
        }),
      }),
    ],
    editorProps: {
      attributes: {
        class: cn(
          'prose max-w-none focus:outline-none',
          theme && theme !== 'encrypted'
            ? `prose-${theme}`
            : 'prose-appearance',
          editorClassName,
        ),
        role: 'textbox',
        'aria-label': ariaLabel,
        'aria-multiline': String(!onPressEnter),
        // A loading editor refuses input too.
        'aria-readonly': String(pending || readOnly),
        ...(spellCheck === undefined ? {} : {spellcheck: String(spellCheck)}),
      },
    },
    content: initialValue || '',
    onUpdate: ({editor}) => onChange(editor.isEmpty ? '' : editor.getHTML()),
    onFocus,
    editable: !pending && !readOnly,
    autofocus: false,
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
  })

  useEffect(() => {
    const position = initialFocus.current
    if (
      !editor ||
      pending ||
      readOnly ||
      position === false ||
      position === null ||
      focusedEditor.current === editor
    )
      return
    let observer: ResizeObserver | undefined
    const focusWhenRendered = () => {
      if (editor.isDestroyed || !editor.isEditable) return
      // A dialog can open after this frame, and nothing inside a closed one can
      // take focus. Wait for the editor to get a box; opening the dialog would
      // otherwise leave focus on its first control.
      if (!editor.view.dom.getClientRects().length) {
        if (!observer) {
          observer = new ResizeObserver(focusWhenRendered)
          observer.observe(editor.view.dom)
        }
        return
      }
      observer?.disconnect()
      focusedEditor.current = editor
      const active = document.activeElement
      // Decide and focus in the same callback. Tiptap's focus command queues
      // another frame, which can take focus back after the user chooses a field.
      // Another field may also hold focus from before this editor mounted.
      if (
        userActed.current ||
        (active !== editor.view.dom &&
          active?.matches('input, textarea, select, [contenteditable="true"]'))
      )
        return
      const selection = resolveFocusPosition(editor.state.doc, position)
      if (selection)
        editor.view.dispatch(
          editor.state.tr.setSelection(selection).scrollIntoView(),
        )
      editor.view.focus()
    }
    const frame = requestAnimationFrame(focusWhenRendered)
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
    }
  }, [editor, pending, readOnly])

  useEffect(() => {
    if (
      editorVersion &&
      editor &&
      editor.getHTML() !== (initialValue || '<p></p>')
    ) {
      editor
        .chain()
        .setMeta('addToHistory', false)
        .setContent(initialValue || '', {emitUpdate: false})
        .run()
    }
    // External updates are recovery/reconciliation, never acknowledgements.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, editorVersion])

  useEffect(() => {
    const editable = !pending && !readOnly
    if (editor && editor.isEditable !== editable) {
      editor.setEditable(editable, false)
    }
  }, [editor, pending, readOnly])

  return editor
}

export default function NoteEditor({
  id,
  editor,
  className,
  showCount,
  countClassName,
  limitCharacter,
  exposeStorage,
}: {
  id: string
  editor: Editor | null
  className?: string
  showCount?: boolean
  countClassName?: string
  limitCharacter?: number
  exposeStorage?: boolean
}) {
  const setEditorCharCount = usePersistStore(
    (state) => state.setEditorCharCount,
  )

  // Cache by immutable document identity: selection-only transactions do not
  // scan the document or serialize HTML.
  const counts = useEditorState({
    editor,
    selector: ({editor}) => (editor ? documentCounts(editor) : null),
  })
  const currentCounts = counts ?? documentCounts(editor)
  const characters = currentCounts.characters
  const words = currentCounts.words
  const [debouncedCharacters] = useDebounced(characters, 400)
  const [debouncedWords] = useDebounced(words, 400)
  useEffect(() => {
    if (exposeStorage)
      setEditorCharCount(id, {
        characters: debouncedCharacters,
        words: debouncedWords,
      })
  }, [
    id,
    exposeStorage,
    setEditorCharCount,
    debouncedCharacters,
    debouncedWords,
  ])

  return (
    <div id={id} className={cn('group/field relative w-full', className)}>
      <EditorContent editor={editor} />
      {showCount && (
        <div
          className={cn(
            'border-hairline invisible absolute right-4 -bottom-4 z-10 text-right text-xs opacity-50 group-focus-within/field:visible',
            countClassName,
          )}
        >
          {characters}
          {limitCharacter ? ` / ${limitCharacter}` : ''}
        </div>
      )}
    </div>
  )
}
