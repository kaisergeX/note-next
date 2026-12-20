'use client'

import {forwardRef, type KeyboardEvent} from 'react'
import {IconEye, IconEyeOff} from '@tabler/icons-react'
import {cn} from 'cn'
import Button from '~/components/ui/button'
import {Input} from '~/components/ui/input'

// Secret fields pair the input with an inline eye toggle. Focus visuals live
// on the wrapper, so the focus ring wraps both instead of crossing the button.
export const secretFieldClass =
  'relative rounded-md border border-control-border bg-paper-raised text-ink transition-colors focus-within:border-accent focus-within:ring-2 focus-within:ring-accent'
export const secretInputClass =
  'rounded-md border-0 bg-transparent focus:outline-none focus:ring-0!'

// Enter in a field presses that field's one button, which ignores the click
// while disabled or busy. Not a <form>: submitting one invites password managers
// to save the secret, and would navigate if it happened before hydration.
export function pressOnEnter(
  event: KeyboardEvent<HTMLInputElement>,
  button: HTMLButtonElement | null,
) {
  if (
    event.key !== 'Enter' ||
    event.repeat ||
    event.nativeEvent.isComposing ||
    // Safari marks the Enter that ends a composition only with this code.
    event.keyCode === 229
  )
    return
  event.preventDefault()
  button?.click()
}

// For a button that takes focus by itself, where an Enter still held from the
// previous control would go on to press it.
export function ignoreHeldEnter(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === 'Enter' && event.repeat) event.preventDefault()
}

type SecretFieldProps = {
  value: string
  onChange: (value: string) => void
  revealed: boolean
  onToggleReveal: () => void
  ariaLabel: string
  toggleLabel: string
  onEnter?: (event: KeyboardEvent<HTMLInputElement>) => void
}

export const SecretField = forwardRef<HTMLInputElement, SecretFieldProps>(
  function SecretField(
    {
      value,
      onChange,
      revealed,
      onToggleReveal,
      ariaLabel,
      toggleLabel,
      onEnter,
    },
    ref,
  ) {
    return (
      <div className={secretFieldClass}>
        <Input
          ref={ref}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          type={revealed ? 'text' : 'password'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onEnter}
          aria-label={ariaLabel}
          className={cn('pr-11', secretInputClass)}
        />
        <Button
          variant="ghost"
          iconOnly
          size="sm"
          pressMotion={false}
          aria-label={toggleLabel}
          title={toggleLabel}
          className="absolute top-1/2 right-1 -translate-y-1/2"
          onClick={onToggleReveal}
        >
          {revealed ? (
            <IconEyeOff size={18} aria-hidden />
          ) : (
            <IconEye size={18} aria-hidden />
          )}
        </Button>
      </div>
    )
  },
)
export default SecretField
