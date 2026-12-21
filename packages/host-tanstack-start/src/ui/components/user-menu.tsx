import { startTransition, useActionState, useState } from 'react'

import { DashboardIcon, Dropdown, IconButton, SignOutIcon, UserIcon } from '@infonomic/uikit/react'
import cx from 'clsx'

import { signOut, useLangNavigation } from '@/framework'
import { useTranslations } from '@/i18n/client'
import { useUserSession } from '@/modules/app/session/provider'
import { initialsFromFullName } from '@/ui/components/user-initials'
import type { Locale } from '@/i18n/i18n-config'

type UserMenuIntrinsicProps = React.JSX.IntrinsicElements['div']
interface UserMenuProps extends UserMenuIntrinsicProps {
  className?: string
  shiftMenu?: boolean
  color?: string
  lng: Locale
}

export function UserMenu({ className, lng, shiftMenu = true }: UserMenuProps): React.JSX.Element {
  const { navigate } = useLangNavigation(lng)
  const [userMenuOpen, setUserMenuOpen] = useState(false)
  const [_formState, formAction, isPending] = useActionState(signOut, '')
  const { t } = useTranslations('common')
  const session = useUserSession()
  const canAccessDashboard = session?.abilities.includes('access_dashboard')
  const initials = initialsFromFullName(session?.user?.full_name)

  const handleSignOut = () => {
    startTransition(() => {
      formAction()
    })
  }

  return (
    <div className={className}>
      <Dropdown.Root modal={false} open={userMenuOpen} onOpenChange={setUserMenuOpen}>
        <Dropdown.Trigger
          aria-label={t('Account menu')}
          render={<IconButton size="sm" variant="filled" className="p-0 mt-1 w-[32px] h-[32px]" />}
        >
          {initials ? (
            <span aria-hidden="true" className="text-xs font-semibold leading-none">
              {initials}
            </span>
          ) : (
            <UserIcon width="18px" height="18px" aria-hidden="true" />
          )}
        </Dropdown.Trigger>

        <Dropdown.Portal>
          <Dropdown.Content
            align="end"
            sideOffset={shiftMenu ? 10 : 10}
            className={cx(
              'z-40 rounded radix-side-bottom:animate-slide-down radix-side-top:animate-slide-up',
              'w-[160px] px-1.5 py-1 shadow-md',
              'bg-white dark:bg-canvas-800 border dark:border-canvas-700 shadow'
            )}
          >
            {canAccessDashboard && (
              <Dropdown.Item
                className="flex items-center w-full"
                // NOTE: We need to use navigate in order to get BOTH
                // the select menu to close, and to navigate with a progress
                // indicator. We CANNOT use LangLink here.
                onClick={() => {
                  setUserMenuOpen(false)
                  navigate({ href: '/dashboard', smoothScrollToTop: true })
                }}
              >
                <span className="inline-block w-[28px]">
                  <DashboardIcon width="22px" height="22px" />
                </span>
                <span className="text-left inline-block leading-none w-full flex-1 text-black dark:text-gray-300">
                  Dashboard
                </span>
              </Dropdown.Item>
            )}

            <Dropdown.Item
              className="flex items-center w-full"
              // NOTE: We need to use navigate in order to get BOTH
              // the select menu to close, and to navigate with a progress
              // indicator. We CANNOT use LangLink here.
              onClick={() => {
                setUserMenuOpen(false)
                navigate({ href: '/account', smoothScrollToTop: true })
              }}
            >
              <span className="inline-block w-[28px]">
                <UserIcon width="22px" height="22px" />
              </span>
              <span className="text-left inline-block leading-none w-full flex-1 text-black dark:text-gray-300">
                Account
              </span>
            </Dropdown.Item>
            <Dropdown.Separator
              // Purely decorative divider. By default Base UI renders this with
              // role="separator", which some screen readers fold into the menu's
              // announced item count ("3 items" reported as 4). Hide it from the
              // accessibility tree so only the actual menu items are counted.
              role="presentation"
              aria-hidden="true"
              className="my-1 border-t border-t-gray-300 dark:border-t-gray-900 w-[90%] mx-auto"
            />
            {/* Sign-out waits for the server, which can take a while when the
                session store is slow or down: the item keeps the menu open and
                says so, and can't be chosen again. */}
            <Dropdown.Item closeOnClick={false} disabled={isPending}>
              <form
                action={formAction}
                noValidate
                aria-busy={isPending}
                className="flex items-center w-full"
              >
                <button
                  type="button"
                  onClick={handleSignOut}
                  disabled={isPending}
                  className="flex items-center w-full"
                >
                  <span className="inline-block w-[28px]">
                    <SignOutIcon />
                  </span>
                  <span className="text-left inline-block w-full flex-1 leading-none text-black dark:text-gray-300">
                    {isPending ? t('signingOut') : t('Sign Out')}
                  </span>
                </button>
              </form>
            </Dropdown.Item>
          </Dropdown.Content>
        </Dropdown.Portal>
      </Dropdown.Root>
    </div>
  )
}
