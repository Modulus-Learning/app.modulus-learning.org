import { useEffect, useState } from 'react'
import { useLoaderData, useParams } from '@tanstack/react-router'

import { Alert, Container, Section } from '@infonomic/uikit/react'

import { Image, useSearchParams } from '@/framework/index'
import { i18nConfig } from '@/i18n/i18n-config'
import {
  ENDED_BY_PASSWORD,
  isFramed,
  PASSWORD_CHANGED_MESSAGE,
  RECOVERY_MESSAGES,
  signInPageRecovery,
} from '@/lib/session/recovery'
import { RelaunchView } from '@/lib/session/relaunch-view'
import { SignIn } from '@/modules/app/session/components/sign-in'
import logoBlack from '../../../images/logo/modulus-logo-symbol-black.svg'
import logoWhite from '../../../images/logo/modulus-logo-symbol-white.svg'
import type { SignInLoaderData } from './sign-in.route'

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
 * missed still ends in the right place. The first render takes the route
 * loader's framing (`signInFraming`): the server's `Sec-Fetch-Dest` on a server
 * render, the browser check on client navigation. The effect is the backstop
 * for a server render whose request sent no `Sec-Fetch-Dest`.
 */
export const Page = function SignInPage() {
  const { lng } = useParams({ strict: false })
  const search = useSearchParams()
  const ended = search.get('ended')
  // The loader's framing first (the server's `Sec-Fetch-Dest`, or the browser
  // check on client navigation), so a framed request never renders the form.
  const loaded = useLoaderData({ strict: false }) as Partial<SignInLoaderData> | undefined
  const [framed, setFramed] = useState(loaded?.framed === true)
  useEffect(() => {
    if (isFramed()) setFramed(true)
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
          {recovery === 'sign-in' && ended === ENDED_BY_PASSWORD && (
            <Alert intent="info" className="mb-4 sm:max-w-[400px]">
              {PASSWORD_CHANGED_MESSAGE}
            </Alert>
          )}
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
