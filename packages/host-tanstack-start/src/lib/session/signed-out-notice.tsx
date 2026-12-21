import { Alert } from '@infonomic/uikit/react'

import { useSearchParams } from '@/framework/index'
import {
  SIGNED_OUT_PARAM,
  SIGNED_OUT_UNCONFIRMED_MESSAGE,
  SIGNED_OUT_UNCONFIRMED_VALUE,
} from './signed-out'

/**
 * The unconfirmed sign-out notice (revocable-sessions spec: Sign-Out). The
 * page that signed out navigates away at once, so the destination shows it
 * when `?signed_out=unconfirmed` is in its URL. A query parameter, not a flash
 * cookie, because it works inside a cross-site frame too.
 *
 * Exported for installations: the learner home (`/`) belongs to the host, so
 * the host's own public layout renders this. The packaged admin sign-in page
 * renders it for admin-only instances.
 */
export function SignedOutNotice({ className }: { className?: string }) {
  const search = useSearchParams()
  if (search.get(SIGNED_OUT_PARAM) !== SIGNED_OUT_UNCONFIRMED_VALUE) return null
  return (
    <Alert intent="warning" className={className}>
      {SIGNED_OUT_UNCONFIRMED_MESSAGE}
    </Alert>
  )
}
