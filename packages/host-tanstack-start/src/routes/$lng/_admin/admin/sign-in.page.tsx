import { useParams } from '@tanstack/react-router'

import { Alert, Container, ScrollToTop, Section } from '@infonomic/uikit/react'

import { Image, useSearchParams } from '@/framework/index'
import {
  ENDED_BY_PASSWORD,
  PASSWORD_CHANGED_MESSAGE,
  RECOVERY_MESSAGES,
} from '@/lib/session/recovery'
import { SignedOutNotice } from '@/lib/session/signed-out-notice'
import { SignInForm } from '@/modules/admin/session/components/sign-in-form'
import { AdminAppBarPublic } from '@/ui/components/admin/admin-app-bar-public'
import { AdminFooter } from '@/ui/components/admin/admin-footer'
import logoBlack from '../../../../images/logo/modulus-logo-symbol-black.svg'
import logoWhite from '../../../../images/logo/modulus-logo-symbol-white.svg'

/**
 * Admin sign-in. `?ended=replay` (plan Decision 11) explains that the session
 * was ended for security reasons: a refresh token was presented twice.
 * `?ended=password` follows the admin's own password change.
 * `?signed_out=unconfirmed` shows the unconfirmed sign-out notice: an
 * admin-only instance sends its apex here with the query kept (Finding 24).
 */
export const Page = function AdminSignInPage() {
  const { lng } = useParams({ strict: false })
  const ended = useSearchParams().get('ended')
  const endedByReplay = ended === 'replay'
  return (
    <div className="layout-container root flex min-h-screen flex-col">
      <AdminAppBarPublic lng={lng} />
      <main id="main-content" className="flex flex-1 flex-col">
        <Section>
          <Container>
            <div className="flex flex-col items-center justify-center mb-8 mt-4 sm:mt-[4vh]">
              <div className="flex w-[70px] h-[70px] items-center justify-center mb-6">
                <Image
                  className="hidden dark:block m-0 p-0"
                  src={logoWhite}
                  width={70}
                  alt="Modulus"
                />
                <Image
                  className="block dark:hidden m-0 p-0"
                  src={logoBlack}
                  width={70}
                  alt="Modulus"
                />
              </div>
              <SignedOutNotice className="mb-4 sm:max-w-[400px]" />
              {ended === ENDED_BY_PASSWORD && (
                <Alert intent="info" className="mb-4 sm:max-w-[400px]">
                  {PASSWORD_CHANGED_MESSAGE}
                </Alert>
              )}
              {endedByReplay && (
                <Alert intent="warning" className="mb-4 sm:max-w-[400px]">
                  {RECOVERY_MESSAGES['sign-in-after-replay']}
                </Alert>
              )}
              <SignInForm />
            </div>
          </Container>
        </Section>
      </main>
      <AdminFooter />
      <ScrollToTop />
    </div>
  )
}
