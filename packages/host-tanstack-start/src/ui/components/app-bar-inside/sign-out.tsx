import { useActionState } from 'react'

import { Button } from '@infonomic/uikit/react'

import { signOut } from '@/framework'
import { useTranslations } from '@/i18n/client'

const initialState = ''

export function SignOut({ lng }: { lng: string }) {
  const { t } = useTranslations('auth')
  const [_formState, formAction, isPending] = useActionState(signOut, initialState)
  return (
    // Sign-out waits for the server, which can take a while when the session
    // store is slow or down: the button says so and can't be pressed again.
    <form action={formAction} noValidate aria-busy={isPending}>
      <Button
        type="submit"
        variant="outlined"
        size="sm"
        className="px-2 sm:px-3 min-w-[60px]"
        disabled={isPending}
      >
        {isPending ? t('signingOut') : t('Sign Out')}
      </Button>
    </form>
  )
}
