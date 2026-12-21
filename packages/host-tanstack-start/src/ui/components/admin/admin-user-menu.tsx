import { startTransition, useActionState, useState } from 'react'

import {
  Dropdown,
  Dropdown as DropdownMenu,
  IconButton,
  SignOutIcon,
  UserIcon,
} from '@infonomic/uikit/react'
import cx from 'clsx'

import { adminSignOut as signOut, useLangNavigation } from '@/framework'
import { useTranslations } from '@/i18n/client'
import { useAdminSession } from '@/modules/admin/session/provider'
import { initialsFromNames } from '@/ui/components/user-initials'
import type { Locale } from '@/i18n/i18n-config'

type AdminUserMenuIntrinsicProps = React.JSX.IntrinsicElements['div']
interface UserMenuProps extends AdminUserMenuIntrinsicProps {
  className?: string
  shiftMenu?: boolean
  color?: string
  lng: Locale
}

export function AdminUserMenu({
  className,
  lng,
  shiftMenu = true,
}: UserMenuProps): React.JSX.Element {
  const { navigate } = useLangNavigation(lng)
  const [adminMenuOpen, setAdminMenuOpen] = useState(false)
  const session = useAdminSession()
  const [_formState, formAction, isPending] = useActionState(signOut, '')
  const { t } = useTranslations('common')

  const initials = initialsFromNames(session?.user.given_name, session?.user.family_name)

  const handleSignOut = () => {
    startTransition(() => {
      formAction()
    })
  }

  return (
    <div className={className}>
      <DropdownMenu.Root modal={false} open={adminMenuOpen} onOpenChange={setAdminMenuOpen}>
        <DropdownMenu.Trigger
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
        </DropdownMenu.Trigger>

        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            sideOffset={shiftMenu ? 10 : 10}
            className={cx(
              'z-40 rounded radix-side-bottom:animate-slide-down radix-side-top:animate-slide-up',
              'w-[160px] px-1.5 py-1 shadow-md',
              'bg-white dark:bg-canvas-800 border dark:border-canvas-700 shadow'
            )}
          >
            <DropdownMenu.Item
              className="flex items-center w-full"
              // NOTE: We need to use navigate in order to get BOTH
              // the select menu to close, and to navigate with a progress
              // indicator. We CANNOT use LangLink here.
              onClick={() => {
                setAdminMenuOpen(false)
                navigate({ href: '/admin/account', smoothScrollToTop: true })
              }}
            >
              <span className="inline-block w-[28px]">
                <UserIcon width="22px" height="22px" />
              </span>
              <span className="text-left inline-block leading-none w-full flex-1 text-black dark:text-gray-300">
                Account
              </span>
            </DropdownMenu.Item>
            <Dropdown.Separator
              // Purely decorative divider. By default Base UI renders this with
              // role="separator", which some screen readers fold into the menu's
              // announced item count. Hide it from the accessibility tree so only
              // the actual menu items are counted.
              role="presentation"
              aria-hidden="true"
              className="my-1 border-t border-t-gray-300 dark:border-t-gray-700 w-[90%] mx-auto"
            />
            {/* Sign-out waits for the server, which can take a while when the
                session store is slow or down: the item keeps the menu open and
                says so, and can't be chosen again. */}
            <DropdownMenu.Item closeOnClick={false} disabled={isPending}>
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
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  )
}
