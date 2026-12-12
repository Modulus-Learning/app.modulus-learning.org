import { createContext, type ReactNode, useContext } from 'react'

import type { BrowserSession } from '@/lib/session/state'
import type { UserSession } from './@types'

/**
 * The learner session as the browser holds it: the layouts' snapshot, whose
 * sign-in origin is projected to `lti` or `other` (see `toBrowserSession`).
 */
export type BrowserUserSession = BrowserSession<UserSession>

export const UserSessionContext = createContext<BrowserUserSession | null>(null)

export const UserSessionProvider = ({
  session,
  children,
}: {
  session: BrowserUserSession | null
  children: ReactNode
}) => {
  return <UserSessionContext.Provider value={session}>{children}</UserSessionContext.Provider>
}

export const useUserSession = () => {
  // NOTE:  We don't assert that this is called within the
  // UserSessionProvider, as undefined means that the session is not available
  return useContext(UserSessionContext)
}
