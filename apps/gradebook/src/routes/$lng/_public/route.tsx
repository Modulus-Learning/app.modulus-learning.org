import { createFileRoute, type ErrorComponentProps, Outlet } from '@tanstack/react-router'

import { ScrollToTop } from '@infonomic/uikit/react'
import { pageHead } from '@modulus-learning/host-tanstack-start/lib/head'
import { requireAvailable } from '@modulus-learning/host-tanstack-start/lib/session/route-guard'
import { SessionIdentity } from '@modulus-learning/host-tanstack-start/lib/session/session-identity'
import { SessionRecovery } from '@modulus-learning/host-tanstack-start/lib/session/session-recovery'
import { SessionGuardError } from '@modulus-learning/host-tanstack-start/lib/session/session-retry'
import { SignedOutNotice } from '@modulus-learning/host-tanstack-start/lib/session/signed-out-notice'
import { UserSessionProvider } from '@modulus-learning/host-tanstack-start/modules/app/session/provider'
import { getUserSessionFn } from '@modulus-learning/host-tanstack-start/modules/app/session/session-state'
import { AppBarFront } from '@modulus-learning/host-tanstack-start/ui/components/app-bar-front/index'
import { NotFoundView } from '@modulus-learning/host-tanstack-start/ui/components/not-found-view'
import { SiteFooter } from '@modulus-learning/host-tanstack-start/ui/components/site-footer'

/**
 * Public layout (`/`, `/about`, `/accessibility`). Verification-only session for the
 * app bar; `SessionRecovery` renews in the browser when the access token has
 * just expired, then re-runs the loaders (spec: Authentication And Sessions).
 */
export const Route = createFileRoute('/$lng/_public')({
  staticData: { themeContext: 'public' },
  // An outage shows the retry view, never signed-out identity.
  loader: async () => requireAvailable(await getUserSessionFn()),
  errorComponent: PublicError,
  head: ({ matches }) => pageHead({}, matches),
  component: PublicLayout,
  notFoundComponent: () => (
    <PublicChrome>
      <NotFoundView />
    </PublicChrome>
  ),
})

function PublicChrome({ children }: { children: React.ReactNode }) {
  const { lng } = Route.useParams()
  return (
    <div className="layout-container root flex min-h-screen flex-col">
      <AppBarFront lng={lng} />
      <main className="flex flex-1 flex-col">{children}</main>
      <SiteFooter lng={lng} />
      <ScrollToTop />
    </div>
  )
}

/**
 * The retry view, with the unconfirmed sign-out notice above it. An admin who
 * signs out during an outage lands here; a separate learner cookie can make
 * this layout's own lookup fail too, and the notice must not be lost with it.
 */
function PublicError(props: ErrorComponentProps) {
  return (
    <>
      <SignedOutNotice className="mx-auto mt-4 w-full max-w-3xl" />
      <SessionGuardError {...props} />
    </>
  )
}

function PublicLayout() {
  const { session, renewable } = Route.useLoaderData()
  return (
    <UserSessionProvider session={session}>
      <SessionIdentity domain="user" userId={session?.user.id ?? null} />
      <SessionRecovery domain="user" renewable={renewable} />
      <PublicChrome>
        {/* An unconfirmed sign-out lands on the learner home (`/?signed_out=unconfirmed`). */}
        <SignedOutNotice className="mx-auto mt-4 w-full max-w-3xl" />
        <Outlet />
      </PublicChrome>
    </UserSessionProvider>
  )
}
