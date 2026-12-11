# Installation Site Footer Slot

Date: 2026-12-12

Status: Implemented 2026-12-12. See
[Styling and Themes → Replacing the Site Footer](../docs/26-styling-and-themes.md#replacing-the-site-footer).

Document type: Short design for one optional API on
`@modulus-learning/host-tanstack-start`.

## Problem

The packaged `_forms` and `_auth` layouts import `SiteFooter` directly, and the
layout route factories take only a path. An installation can use its own footer
on its public layout but not on sign-in or in the signed-in area. The driving
case is an installation whose footer carries its institution's privacy,
accessibility and contact notices, which it wants on every learner-facing page.

## Outcome

An installation supplies its footer once and both packaged layouts render it.
Without it, they render the packaged `SiteFooter`. Existing installations,
`apps/gradebook` and `fixtures/host-minimal` need no changes.

Non-goals: app bar or logo slots; any change to the admin footer; a per-layout
footer.

## Approaches

1. **`siteFooter` option on `createModulusRootRoute` (chosen).** The root
   component provides the component through React context; `SiteFooterSlot` in
   the two layouts reads it and falls back to `SiteFooter`. The root route is
   already where an installation states its choices. The lazy `route.page`
   modules read context at render, so load order does not matter, and the server
   and browser render the same provider, with no module-level state.
2. **Argument on the layout route factories.** The installation supplies the
   footer in two route files, and each factory still needs a provider or
   `staticData` to reach its lazy page and not-found components. Better only if
   footers should differ per layout, which nobody has asked for.
3. **Module-level registration.** Depends on import order in both bundles and
   is global mutable state on the server. Rejected.

## Design

- `RootRouteOptions.siteFooter?: ComponentType<SiteFooterProps>`, where
  `SiteFooterProps` is `{ lng: Locale }`.
- `src/ui/components/site-footer-slot.tsx` holds the context, the
  `SiteFooterProvider` the root component renders, and `SiteFooterSlot`.
- `_auth/route.page.tsx` (layout and not-found chrome) and
  `_forms/route.page.tsx` render `SiteFooterSlot`.
- Admin keeps `AdminFooter`: an `admin`-mode instance does not serve the public
  pages an installation footer links to.
- `_auth` is the `protected` theme context, which public-scoped installation CSS
  does not reach. The footer receives no theme-context prop; the documentation
  tells authors to use package tokens and utilities only.

## Verification

`site-footer-slot.test.tsx` (jsdom) covers the default, the no-provider
fallback, and a supplied footer.
