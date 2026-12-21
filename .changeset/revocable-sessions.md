---
"@modulus-learning/agent": minor
"@modulus-learning/core": minor
"@modulus-learning/host-tanstack-start": minor
"@modulus-learning/lms-canvas": minor
"@modulus-learning/lti": minor
---

made learner and admin sessions revocable. Every sign-in now creates a session row (`user_sessions`, `admin_sessions`). Refresh tokens rotate by session generation, and presenting an already-rotated refresh token ends the session; the one exception is a single learner retry within 30 seconds, for a lost response. Access tokens are accepted only while their session is live. Sign-out ends the session on the server. A password change, an administrator's reset, `setPassword`, disablement and an LTI identity unlink end every session on the account. Sessions have absolute lifetimes: 48 hours for LTI launches, 30 days for other learner sign-ins and 7 days for admins. Agent tokens carry the account's session version, so an account-wide revocation stops open activity tabs within about 60 seconds. Framed and LTI learners whose session ends are asked to relaunch from Canvas instead of being sent to a sign-in page they can't use. A database outage is shown as retryable and never as a sign-out.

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
