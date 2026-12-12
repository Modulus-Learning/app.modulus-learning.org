import { useEffect, useState } from 'react'
import { useParams } from '@tanstack/react-router'

import { Alert, Container, Section } from '@infonomic/uikit/react'

import { Image, useSearchParams } from '@/framework/index'
import { i18nConfig } from '@/i18n/i18n-config'
import { isFramed, RECOVERY_MESSAGES, signInPageRecovery } from '@/lib/session/recovery'
import { RelaunchView } from '@/lib/session/relaunch-view'
import { SignIn } from '@/modules/app/session/components/sign-in'
import logoBlack from '../../../images/logo/modulus-logo-symbol-black.svg'
import logoWhite from '../../../images/logo/modulus-logo-symbol-white.svg'

/** The same sign-in page without `?ended=`: the form itself, keeping the callback. */
const plainSignInHref = (lng: string | undefined, search: URLSearchParams) => {
  const prefix = lng == null || lng === i18nConfig.defaultLocale ? '' : `/${lng}`
  const params = new URLSearchParams(search)
  params.delete('ended')
  const query = params.toString()
  return query ? `${prefix}/sign-in?${query}` : `${prefix}/sign-in`
}

/**
 * Learner sign-in, and the backstop of the recovery decision
 * (revocable-sessions spec: The Recovery Decision). On load it runs
 * `signInPageRecovery` with `isFramed()` and `?ended=`: a framed visitor sees
 * the relaunch view instead of the form, so any path to sign-in the layouts
 * missed still ends in the right place. Framing is known only in the browser,
 * so the server render assumes top level and the effect corrects it.
 */
export const Page = function SignInPage() {
  const { lng } = useParams({ strict: false })
  const search = useSearchParams()
  const ended = search.get('ended')
  const [framed, setFramed] = useState(false)
  useEffect(() => {
    setFramed(isFramed())
  }, [])
  const recovery = signInPageRecovery({ framed, ended })

  if (recovery === 'relaunch') return <RelaunchView />
  if (recovery === 'relaunch-or-sign-in') {
    return <RelaunchView signInHref={plainSignInHref(lng, search)} />
  }

  return (
    <Section>
      <Container>
        <div className="flex flex-col items-center justify-center mb-8 mt-4 sm:mt-[4vh]">
          <div className="flex w-[70px] h-[70px] items-center justify-center mb-6">
            <Image className="hidden dark:block m-0 p-0" src={logoWhite} width={70} alt="Modulus" />
            <Image className="block dark:hidden m-0 p-0" src={logoBlack} width={70} alt="Modulus" />
          </div>
          {recovery === 'sign-in-with-relaunch-note' && (
            <Alert intent="info" className="mb-4 sm:max-w-[400px]">
              {RECOVERY_MESSAGES[recovery]}
            </Alert>
          )}
          <SignIn style="default" lng={lng} source="/sign-in" callBackUrl="/" />
        </div>
      </Container>
    </Section>
  )
}
