# @modulus-learning/agent

## 0.14.1

### Patch Changes

- fixed packaged pages in **`@modulus-learning/host-tanstack-start`** showing unstyled on a full page load, along with two small visual glitches in text inputs and the theme switch

## 0.14.0

### Minor Changes

- c9080e9: made learner and admin sessions revocable. Every sign-in now creates a session row (`user_sessions`, `admin_sessions`). Refresh tokens rotate by session generation, and presenting an already-rotated refresh token ends the session; the one exception is a single learner retry within 30 seconds, for a lost response. Access tokens are accepted only while their session is live. Sign-out ends the session on the server. A password change, an administrator's reset, `setPassword`, disablement and an LTI identity unlink end every session on the account. Sessions have absolute lifetimes: 48 hours for LTI launches, 30 days for other learner sign-ins and 7 days for admins. Agent tokens carry the account's session version, so an account-wide revocation stops open activity tabs within about 60 seconds. Framed and LTI learners whose session ends are asked to relaunch from Canvas instead of being sent to a sign-in page they can't use. A database outage is shown as retryable and never as a sign-out.
  
  Breaking changes:
  
  - `@modulus-learning/core/tokens` now offers only the agent verifier. The learner and admin verifiers, and the `AccessTokenVerificationResult` and `AdminAccessTokenVerificationResult` types, are removed. Check learner and admin sessions with `core.app.session.checkAccess` and `core.admin.session.checkAccess`, which read the session row.
  - `@modulus-learning/host-tanstack-start/core-adapter`'s `TokenVerifiers` type, the result of `getCoreTokenVerifiers()`, has only `agent`.
  - `UserAuth` takes a third required argument, the verified session's `sessionVersion`, and `AgentAuth` a fifth, `sv`, from the agent token.
  - Code that builds core's `Config` by hand, rather than with `loadCoreConfigFromEnv`, must supply `sessions` (`userLtiMaxAgeSeconds`, `userMaxAgeSeconds`, `adminMaxAgeSeconds`, `userRefreshGraceSeconds`, `retentionSeconds`).
  - `getCoreUserRequestContext()` and `getCoreAdminRequestContext()` throw `SessionUnavailableError` when the session can't be checked, instead of returning `undefined`. A host route that calls them outside a session-gated server function should show a retry for that error, not treat the user as signed out.
  - The admin `SessionIdentity` needs a `sessionId`, and an admin `Principal` carries one. The packaged admin layout passes it.
  - The learner session the browser sees, through the session provider (`UserSessionContext`, typed `BrowserUserSession`) and the layouts' session snapshots, now has an `origin` of `lti` or `other` only. Server-side code that reads the verified session payload, such as a session-gated server function's context, still sees the signed origin (`lti`, `password`, `google`, `github` or `registration`).
  - `signInGoogle` and `signInGithub` link a provider only when `session_id`, the id of the learner's verified session, comes with `user_id`, and only while that session is live. The new session keeps that session's Remember me. The packaged OAuth callback passes both.
  - The agent verifier on `@modulus-learning/core/tokens` reports an expired agent token whose payload doesn't match the current schema as `bad_payload`, not `expired`. An expired token still carries no payload.
  - Every existing learner session, admin session and agent token stops working at the upgrade. Everyone signs in or relaunches from the LMS once.
  
  Upgrading an installation:
  
  - Stop every instance, run `modulus db upgrade`, then start the new release. The `2026-12-12-001-migrate-revocable-sessions.sql` release script adds the session tables and versions, deletes outstanding agent authorization codes and drops the unused `agent_refresh_tokens` table. Don't run it beside the previous release. On Fly, scale every app to zero first instead of relying on the rolling deploy.
  - `modulus db init` and `modulus db upgrade` now apply their SQL with the `search_path` pinned to `public`, and `drizzle:migrate` connects the same way. Before, a database role named `modulus` put new tables in the release-script ledger's `modulus` schema, because the default path, `"$user", public`, found that schema first. Earlier release scripts that created tables predate the ledger, so existing installations aren't affected.
  - Five optional settings change the defaults: `USER_LTI_SESSION_MAX_AGE_SECONDS`, `USER_SESSION_MAX_AGE_SECONDS`, `ADMIN_SESSION_MAX_AGE_SECONDS`, `USER_SESSION_REFRESH_GRACE_SECONDS` and `SESSION_RETENTION_SECONDS`. Set the same values on every instance.
  - When sign-out can't confirm that the server ended the session, it redirects to `/?signed_out=unconfirmed`. The admin sign-in page shows the notice. Hosts other than the reference gradebook should render `SignedOutNotice` (`@modulus-learning/host-tanstack-start/lib/session/signed-out-notice`) on their `/` page, as the gradebook's public layout does, so learners see it.
  
  Signing out of Modulus doesn't stop activity tabs that are already open; they keep writing until they are reloaded or closed. See docs/12-authn-authz.md, docs/19-deployment.md and docs/21-security-and-privacy.md.

## 0.13.3

### Patch Changes

- added a `siteFooter` option to `createModulusRootRoute` in **`@modulus-learning/host-tanstack-start`** so an installation can replace the packaged footer on the sign-in and signed-in layouts

## 0.13.2

### Patch Changes

- fixed `modulus db init` leaving new databases without the default scope row, and added a release script that creates it on `modulus db upgrade`

## 0.13.1

### Patch Changes

- fixed the admin area in `vite dev` for pnpm installations by pre-bundling the host package's browser dependencies, removed the unused mobile menu that imported missing images, and kept the `modulus admin create` password prompts visible
  simplified the packaged site footer to home, about and docs links

## 0.13.0

### Minor Changes

- 738ce75: put all host package css in cascade layers (modulus-theme, modulus-base, modulus-components) below an installation's overrides layer, so tailwind utilities and installation themes win; added the `css-layers` export, the head statement and the vite preset's postcss plugin; moved the stylesheet entry to the installation; gave the lti, agent and session-renewal screens an `integration` theme context and replaced the body background utilities with a `--page-background` token.
  
  Upgrading an installation:
  
  - import a stylesheet from `src/routes/__root.tsx`: `@modulus-learning/host-tanstack-start/styles.css`, or your own entry built from `styles/modulus.css` and `styles/tailwind.css`. The packaged root route no longer imports css.
  - put your own css in `@layer components` or `@layer overrides`, scoped to `:root[data-theme-context="public"]`; an unlayered rule now beats package css in every area, including the dashboard and admin.
  - move any `postcss.config.*` plugins into `vite.config.ts`; the `modulus()` preset sets `css.postcss` inline, which makes vite ignore those files.
  - `ui/styles/overrides.css` is now `ui/styles/theme.css`; import `styles.css` or `styles/modulus.css` instead of the package's internal style files.
  
  See docs/26-styling-and-themes.md.
- added editable lti registration endpoints with hosted canvas sso defaults, and a css cascade-layer contract with an installation-owned stylesheet entry so installations can theme their public pages

## 0.12.0

### Minor Changes

- canonicalized activity urls across lti launches, deep links, progress and instructor forms, and added an admin lti identity view with an unlink action
  fixed list search and sorting in **`@modulus-learning/host-tanstack-start`** and declared its `tailwind-merge` runtime dependency

## 0.11.3

### Patch Changes

- fixed **`@modulus-learning/host-tanstack-start`** so a Response thrown from a gated server function keeps its 400/401/409 status under Nitro 3.0.261029-rc and later, by turning off Nitro's `fastResponse` polyfill in `modulusNitroOptions()`

## 0.11.2

### Patch Changes

- 431da36: changed the server packages to mpl-2.0 and removed project-specific ownership claims; retained mit for the browser agent and demos

## 0.11.1

### Patch Changes

- first publish of **`@modulus-learning/core`**, **`@modulus-learning/host-tanstack-start`**, **`@modulus-learning/lti`** and **`@modulus-learning/lms-canvas`**, with release-script schema commands and a non-destructive bootstrap
  hardened lti identity linking, token caching and registration binding

## 0.11.0

### Minor Changes

- c8f44f7: Reported cumulative contribution targets the server refused. A `set-progress` response may now carry an additive `rejected_targets` member naming each target and why it was refused; the submission itself still completes, and the targets are logged through the agent's logger for authors who opted into one.

## 0.10.0

### Minor Changes

- 856e996: Added scope-bound agent authentication, stable per-tab activity context across OAuth redirects, last-successful context restoration for cold tabs, same-page authentication single-flight handling, and canonical scope identity and display metadata in authenticated status.

### Patch Changes

- Deps updates

## 0.9.1

### Patch Changes

- Updated dependencies, and patch release flow.

## 0.9.0

### Minor Changes

- 633550e: Test deploy agent to NPM

## 0.8.0

### Minor Changes

- 2f7655e: Updated agent to support OAuth

## 0.7.0

### Minor Changes

- 3981dc1: Second attempt at agent zip file creation for release

## 0.6.0

### Minor Changes

- 568a4a0: Test zip file for agent in release

## 0.5.0

### Minor Changes

- e231105: Test changeset with removed permissions

## 0.4.0

### Minor Changes

- 7f52a61: Test changeset with tag

## 0.3.0

### Minor Changes

- ed4f114: Second test for changeset release

## 0.2.0

### Minor Changes

- b5d4bda: Test changeset release
