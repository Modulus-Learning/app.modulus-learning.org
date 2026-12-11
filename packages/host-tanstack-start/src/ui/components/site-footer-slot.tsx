import { type ComponentType, createContext, type ReactNode, useContext } from 'react'

import { SiteFooter } from './site-footer'
import type { Locale } from '@/i18n/i18n-config'

/** The props the packaged layouts pass to a site footer. */
export interface SiteFooterProps {
  lng: Locale
}

const SiteFooterContext = createContext<ComponentType<SiteFooterProps> | null>(null)

/**
 * Carries an installation's footer (the `siteFooter` option of
 * `createModulusRootRoute`) to the packaged layouts. The root component renders
 * it on the server and in the browser alike, so the choice needs no module
 * state and the lazy-loaded layout modules read it when they render.
 */
export const SiteFooterProvider = ({
  children,
  footer,
}: {
  children: ReactNode
  footer?: ComponentType<SiteFooterProps>
}) => <SiteFooterContext.Provider value={footer ?? null}>{children}</SiteFooterContext.Provider>

/**
 * The footer of the packaged `_forms` and `_auth` layouts: the installation's
 * footer when one was supplied, otherwise the packaged `SiteFooter`. `_auth` is
 * the `protected` theme context, so a supplied footer may rely only on package
 * tokens and utilities there (see docs/26-styling-and-themes.md).
 */
export function SiteFooterSlot({ lng }: SiteFooterProps): React.JSX.Element {
  const Footer = useContext(SiteFooterContext) ?? SiteFooter
  return <Footer lng={lng} />
}
