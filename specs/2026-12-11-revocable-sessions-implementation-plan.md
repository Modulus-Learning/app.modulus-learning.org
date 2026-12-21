# Revocable Sessions — Implementation Plan

Date: 2026-12-12
Status: Draft for review. No task has started.
Related:

- `specs/2026-12-11-revocable-sessions-spec.md` — the specification ("the
  spec"), revised 2026-12-12. It is the source of every contract below, and its
  Settled Decisions are not reopened here.
- `specs/2026-10-30-session-management-review-analysis.md` — the analysis the
  spec answers
- `specs/2026-11-10-admin-lti-identity-unlink-plan.md` — the unlink this work
  extends
- `packages/core/src/lib/jwt/services.ts` — `JWTSigner` and `JWTVerifier`,
  which both need a change (Findings 5 and 6)
- `packages/core/src/lib/db-manager.ts` — `TXManagerImpl.withTransaction`
- `packages/core/src/modules/app/session/` and
  `packages/core/src/modules/admin/session/` — today's token issuers, verifiers,
  refresh services, commands and repositories
- `packages/core/src/modules/app/lti/services/launch.ts` and
  `packages/core/src/modules/app/session/services/lti-sign-in.ts`
- `packages/core/src/modules/agent/auth/` — authorization codes, agent tokens
  and their renewal
- `packages/core/src/database/sql/` and
  `packages/core/src/database/schema-scripts/manifest.gen.ts` — the release
  scripts and manifest that installations upgrade through (Finding 1)
- `packages/core/src/public/tokens.ts` — `@modulus-learning/core/tokens`
- `packages/host-tanstack-start/src/lib/session/` — session state, renewal,
  boundary, replay, principals, coordination and the route guard
- `packages/host-tanstack-start/src/core-adapter.ts` — the host's second public
  entry to the session readers (Finding 17)
- `apps/gradebook/src/session-http/` — the session HTTP suite, most of which
  forges tokens today (Finding 20)
- `RELEASE-INSTRUCTIONS.md` — the schema and release-SQL gates

This plan expands the spec's [Delivery](./2026-12-11-revocable-sessions-spec.md#delivery)
section into ordered phases. Each phase gives its files, its tests and the
checks that must pass before the next phase starts. Every path was checked
against `develop` at `86708fd`. Paths marked **new** don't exist yet. The plan
authorises nothing beyond these phases, and in particular no release, publish
or deployment.

## Outcome

The work is complete when every item of the spec's
[Outcome](./2026-12-11-revocable-sessions-spec.md#outcome) holds, and in
addition:

1. one Drizzle migration, one dated release script, a regenerated baseline and
   a regenerated manifest deliver the schema change, and the release-SQL gate
   passes;
2. every token carries `typ`, learner and admin tokens carry `dom`, and each
   verifier rejects every other kind of token;
3. the host reads every session through `checkAccess`, and no caller of
   `getUserSessionState` or `getAdminSessionState` treats `unavailable` as
   signed out;
4. `@modulus-learning/core/tokens` exports only the agent verifier, and one
   changeset names the breaking change;
5. the session HTTP suite runs against real session rows instead of forged
   tokens, and covers the spec's five end-to-end cases; and
6. `pnpm run ci` passes after every phase, and `pnpm test:packed` passes at
   the end.

## Findings From the Code

These were checked against the code while writing this plan. Each one either
confirms the spec or changes a phase below. Where the spec is wrong or silent,
the finding says so and states what the plan does. None of them reopens a
settled decision.

### Where the Spec Is Wrong or Incomplete

1. **The migration section omits the release-script path.** The spec's [Data
   and Migration](./2026-12-11-revocable-sessions-spec.md#data-and-migration)
   names one generated Drizzle migration. Installations don't run Drizzle
   migrations. They run dated release scripts through `modulus db upgrade`,
   and new databases are built from `baseline.sql` (`docs/11-data-model.md`
   § Migrations & Seeds, `docs/19-deployment.md` § Database Schema at
   Release). A schema change therefore also needs:
   - a release script in `packages/core/src/database/sql/` that mirrors the new
     Drizzle migration, is idempotent and runs in one transaction;
   - a regenerated `baseline.sql`, which still creates `agent_refresh_tokens`
     today (lines 120 and 383);
   - a regenerated `manifest.gen.ts`, which `manifest.test.node.ts` enforces.

   The spec's upgrade step "stop every instance, migrate, start the new
   release" means `modulus db upgrade` for an installation. **Plan:** Phase 1
   adds all three, and Phase 10 documents the upgrade in those terms.
2. **The generated migration can't delete `agent_auth_codes` by itself.**
   `drizzle-kit generate` writes no `DELETE`. Adding a `NOT NULL` column with no
   default to a table that has rows fails. **Plan:** hand-edit the generated
   SQL to put `DELETE FROM "agent_auth_codes";` before the `ALTER TABLE`, and do
   the same in the release script. No release script creates an enum yet, so
   the idempotent `CREATE TYPE` in Phase 1 is a new pattern.
3. **The LTI handlers write before they issue.** The spec moves all three
   launches onto `SessionIssuer` but doesn't say where in the handler. Today
   `createTokens` runs last (`launch.ts:263`, `:314`, `:328`). Before it,
   `handleActivityLaunch` has already committed enrollment (`:220`) and the AGS
   progress and line-item transaction (`:231-260`), and `handleDeepLinkLaunch`
   has committed the pending deep link (`:303`). If issuance were left there,
   a launch refused under the lock (for example, one that raced an unlink)
   would still leave those writes behind for an identity that no longer
   belongs to the account. **Plan:** issue immediately after `signInLti`,
   before enrollment, the AGS transaction and the pending deep link
   (Decision 3). Two kinds of earlier write stay before issuance. The scope
   resolution upserts a platform scope (`launch.ts:199-204`, through
   `resolvePlatformScope`, `modules/app/lti/repository/index.ts:164-183`), and
   `signInLti`'s own bookkeeping (user creation, identity link, `updateUser`,
   roles, `recordLogin`) is kept outside issuance on purpose. So a refused
   launch is not free of side effects. It is free of the launch-specific
   learner writes.
4. **Not every failure becomes `ERR_DATABASE`.** The spec relies on
   `ERR_DATABASE` to mean "outage". Only repository queries wrapped with
   `wrapDbErrorNew()` / `wrapDbError()` produce it (`lib/utils.ts:240-262`). A
   failure in `withTransaction` itself, such as a connection failure at `BEGIN`,
   a failed `COMMIT` or a serialization error, isn't a `CoreError`.
   `createCommand` therefore reports it as `ERR_UNHANDLED` (`lib/utils.ts:217-224`).
   **Plan:** the session service wraps its own transactions so that any
   non-`CoreError` failure surfaces as `ERR_DATABASE` (Phase 2). The host
   treats every error result from `checkAccess` as `unavailable`, not only
   `ERR_DATABASE` (Decision 6).
5. **`JWTVerifier` discards the expired payload.** Rotation step 3 and the
   `expired` row of Access Verification both read `origin` from an expired
   token, and ending a session verifies the signature with expiry ignored.
   `JWTVerifier.verify` returns `{ status: 'expired' }` with no payload
   (`lib/jwt/services.ts:94-96`). jose checks the signature, `iss` and `aud`
   before `exp`, and its `JWTExpired` error carries the payload. **Plan:**
   Phase 2 makes `expired` carry the payload, parsed with the caller's schema
   and returned only if it parses.
6. **`JWTSigner` can't cap an expiry.** Token Claims caps every learner and
   admin token at the session's `expires_at`. `sign` computes `exp` only from
   `config.expires[type]` (`services.ts:34`). **Plan:** Phase 2 adds an
   optional `notAfterMs` argument, so `exp = min(now + lifetime, notAfterMs)`.
7. **`typ` is a payload claim, not the JOSE header.** RFC 8725 §3.11, which the
   spec cites, recommends the `typ` *header* parameter. The spec's Token Claims
   table lists `typ` among the claims, and it gets the separation it wants
   either way, because each verifier requires its own literal. **Plan:**
   follow the spec's table and put `typ` in the payload. The signer's header
   stays `{ alg: 'RS256' }`. The plan records this so a reviewer doesn't read
   it as an oversight.
8. **"Disablement" needs a value under the lock.** The spec revokes when an
   update has "`is_enabled` set to false". Both update requests always carry
   `is_enabled` (`admin/users/schemas.ts:55`, `admin/admin-users/schemas.ts:67`),
   and neither lock read selects it (`getUserForUpdate`,
   `admin/users/repository/index.ts:259-269`; `getAdminUserForUpdate`,
   `admin/admin-users/repository/index.ts:242-252`). The service can't tell a
   disablement from an ordinary save of an account that is already disabled.
   **Plan:** Decision 8.
9. **`unlinkLtiIdentity`'s tests stub the transaction manager.** Both unlink
   tests build `UserService` with `tx: {} as TXManager`
   (`unlink-lti-identity.test.node.ts:63`,
   `tests/unlink-lti-identity.test.ts:49`), and the method's doc comment
   (`users.ts:84-90`) says it "neither ends sessions". Phase 4 changes all
   three.
10. **Admin revocation callers are composed before the admin session module.**
    `createAdminRegistry` (`admin/index.ts:98-108`) composes `account`,
    `adminUsers` and `users` before `session`, and a nested registry sees only
    its earlier siblings (`lib/registry.ts`). `changePassword` (admin) and
    `updateAdminUser` therefore can't inject the admin revoker. The learner
    revoker is in the root-level `app` registry, which is composed first, so
    `updateUser` and `unlinkLtiIdentity` can reach it.

    The learner `AccountService` has the same problem inside the `app`
    registry. `createAppRegistry` (`modules/app/index.ts:85-91`) composes
    `account` before `session`, so the learner `changePassword` and
    `setPassword` can't inject the learner revoker either.

    **Plan:** move `session` to the top of both `createAdminRegistry` and
    `createAppRegistry` in Phase 2. Neither session registry depends on the
    modules it moves ahead of. Their constructors take only the logger, the JWT
    services, config and their own repositories.
11. **The agent phase depends on host verification.** Delivery step 5 stores
    on each authorization code "the `session_version` of the learner session
    that authorized it", which reaches core "from `checkAccess`'s `valid`
    result, through the host's `toUserRequestContext`". The host starts calling
    `checkAccess` only in step 7. Done in the spec's order, step 5 would have no
    version to store. **Plan:** move the agent work to Phase 7, after host
    verification. The Dependency Map shows the mapping.
12. **`requireSession` has no production callers.** The spec's outage table
    changes `requireSession` (`lib/server-fn-guards.ts:22`) to answer with the
    marked 503. Only its own test calls it. **Plan:** make the change the
    spec asks for, since it's small and keeps the helper correct. Whether to
    delete the helper is left as Open Question 1.
13. **The outage table misses four session readers.** Every caller of the two
    session readers was checked, as the spec asks. These are missing from its
    table:
    - `listActivityCodesFn` (`modules/app/activities/activity-codes-fn.ts:17`)
      and `getActivityLaunchViewFn`
      (`modules/app/activity/activity-launch-view-fn.ts:48`) call
      `getCoreUserRequestContext` behind surface-only middleware. Once that
      getter throws `SessionUnavailableError`, both would throw unhandled.
    - The admin layout snapshot (`routes/$lng/_admin/route.route.tsx:14`,
      consumed in `route.page.tsx`) and the gradebook's public layout
      (`apps/gradebook/src/routes/$lng/_public/route.tsx:20`) read the session
      snapshot.

    Three more callers in the table don't go through the getter the spec puts
    above them. The OAuth callback (`oauth-callback.server.ts:114`), the legacy
    endpoint (`server-routes/auth/session.ts:13`) and both snapshot functions
    call `getUserSessionState` / `getAdminSessionState` directly. Each needs its
    own `unavailable` branch.

    The `_forms` snapshot is read in `routes/$lng/_forms/route.page.tsx`, not
    in `route.route.tsx`, which only loads it.

    **Plan:** Phase 6's caller table covers all of them.
14. **The relaunch view and `isFramed()` aren't shareable yet.** `isFramed`
    is module-private in `lib/session/session-bootstrap.tsx:16-22`. The
    "existing `session-unavailable` view" is inline JSX inside `SessionBootstrap`
    (`:55-65`), not a component. **Plan:** Phase 8 moves `isFramed` to
    `recovery.ts` and extracts the view into a component.
15. **The cross-tab receiver ignores the payload.** `coordination.ts:145` is
    `channel.onmessage = () => flagSessionChanged(domain)`, so it flags on every
    message. Also, sign-in has no principal to post: `completeSignIn`
    (`framework/index.tsx:263`) and registration step 3
    (`modules/app/registration/registration.ts:49`) call `notifySessionAction`,
    but `signInUser`, `signInAdmin` and registration return no principal.
    **Plan:** Phase 9 rewrites the receiver and extends those return shapes.
16. **There is no shared `SessionEndedError` presenter.** The only explicit
    one is `modules/lti/actions/deep-linking-action.ts:53-58`. Elsewhere the
    error reaches `SessionGuardError` (`lib/session/session-retry.tsx:23-36`),
    which shows TanStack's default `ErrorComponent`, or goes unhandled. The
    message itself lives only at `replay.ts:41`. **Plan:** the error carries its
    recovery and builds its message from `recoveryFor`. `SessionGuardError`
    and the deep-link action render that message. Phase 8.
17. **`@/core-adapter` is a second, public entry point.**
    `packages/host-tanstack-start/src/core-adapter.ts` re-exports the context
    getters, which about 60 `*.server.ts` files import, and publicly exports
    `getCoreTokenVerifiers` and the `TokenVerifiers` type. The host's `"./*"`
    export makes it `@modulus-learning/host-tanstack-start/core-adapter`.
    Removing the learner and admin verifiers (Phase 10) changes that public
    type too. **Plan:** the changeset names both packages' breaking changes.
18. **`core/tokens` exports more than verifiers.** `public/tokens.ts:45-46`
    also exports the `AccessTokenVerificationResult` and
    `AdminAccessTokenVerificationResult` types. Nothing outside core imports
    them. **Plan:** remove them in Phase 10 with the verifiers.
19. **The configuration list misses one file.**
    `packages/host-tanstack-start/.env.example` (`:111-112`, `:132-137`) has
    the same JWT and housekeeping block as `apps/gradebook/.env.example`.
    `docs/19-deployment.md` has no table of JWT or housekeeping variables to
    add the new ones to. **Plan:** update both `.env.example` files, and add a
    short Sessions subsection to `docs/19-deployment.md` (Phase 11).
20. **Most of the session HTTP suite will break, not only the new cases.**
    `harness.ts:94-128` forges access tokens with the fixture key and no `typ`,
    `dom`, `sid` or session row. Forged tokens are used in 7 of the suite's
    files. After Phase 3 they fail the new schemas, and after Phase 6 they fail
    `checkAccess`. `renewal.session.ts` reuses a refresh cookie after it has
    rotated. **Plan:** Phase 3 adds the claims to the forged tokens, Phase 6
    backs them with real session rows, and each phase fixes the cases it breaks.
21. **The cookie-deletion audit.** `lib/server-request.ts:42-46`
    (`cookies().delete`) has no callers, so it needs no change. Two deletion
    sites can meet a `SameSite=None` cookie:
    - `clearSession`, for the session cookies;
    - the flash middleware in `server/start.ts:44-55`, which deletes the flash
      cookie with only `{ path: '/' }`. The committed configurations set the
      flash cookie to `lax` (`fly-gradebook-frontend.toml:55`,
      `fly-gradebook-admin.toml:77`, `.env.example:47`). But the host's config
      schema accepts `FLASH_COOKIE_SAME_SITE=none`
      (`config/index.ts:10-15`, `:164-166`, `:291-297`), and with that setting
      the deletion would be ignored inside a frame.

    **Plan:** both move to attribute-matched deletion in Phase 9.
    `sessionCookieDeletes` serves `clearSession`, and a `flashCookieDelete`
    built from the flash cookie's own settings serves the middleware.
22. **`UserAuth` is every learner command's context.** Carrying the session
    version "through `UserAuth`" adds a constructor argument to a public class
    (`core/index.ts:8`). The host constructs it once (`lib/core/instance.ts:92`),
    and core's tests construct it about 37 times. `AgentAuth` gains `sv` the same
    way (`instance.ts:127` and about 13 test sites). **Plan:** Decision 9.
23. **OAuth sign-in has no remember-me value to pass on.** The spec's issuance
    table says Google and GitHub sessions take `remember_me` "from the form".
    No such value reaches core today:
    - the Google and GitHub buttons in
      `modules/app/session/components/sign-in.tsx` are separate forms from the
      password form's Remember me checkbox (`:181`);
    - the start actions (`oauth-google.ts`, `oauth-github.ts`) forward only
      `source` and `callbackUrl`;
    - `oauth-callback.server.ts:118` passes `remember_me: true` for every OAuth
      sign-in.

    So every OAuth session is persistent today, whatever the user chose.
    **Plan:** carry the checkbox through the OAuth round trip (Phase 3, 3.4),
    so the spec's "from the form" holds. If always-persistent OAuth sessions
    are wanted instead, the spec's table should change. The plan doesn't assume
    that.
24. **An admin-only instance drops the sign-out notice's query.** The spec's
    unconfirmed sign-out redirects to `/?signed_out=unconfirmed` for both
    domains. On an instance with `DEPLOYMENT_MODE=admin`, `lib/entry.ts:171-174`
    redirects the apex to `/admin/sign-in` with a new URL and drops the query.
    The notice would never show. **Plan:** that redirect keeps `url.search`.
    The admin sign-in page renders the notice. In `all-in-one` and `frontend`
    modes, the learner home renders it (Phase 9).

### Where the Spec Is Confirmed

- Every file path the spec names exists, except `lib/session/recovery.ts`,
  which it proposes. `session-identity.tsx` is at
  `packages/host-tanstack-start/src/lib/session/session-identity.tsx`.
- The per-domain session repositories the spec names already exist as
  `modules/{app,admin}/session/repository/index.ts`. Phase 2 extends them.
  `packages/core/src/lib/sessions/` doesn't exist yet.
- `toSignInResult` copies `users.remember_me` / `admin_users.remember_me` into
  every pair, including on refresh (`app/session/utils.ts:11`,
  `admin/session/utils.ts:17`).
- The top-level token payload schemas are `z.object`, and no two shapes
  overlap today. One key, audience and issuer sign every token.
- Refresh checks only the signature, that the account exists, and that it is
  enabled (`app/session/services/token-refresh.ts:29-68`, admin `:28-67`).
- `signInLti`'s four resolution branches and `linkLtiIdentity` are as the spec
  describes (`lti-sign-in.ts:36`, `:50`, `:64`, `:72`, `:119`).
- Every entry in the spec's "Today's lock" column exists as described, and
  `unlinkLtiIdentity` runs outside any transaction (`users.ts:96-126`).
- The agent renewal reads the user row once `renew_after` has passed and
  checks only `is_enabled` (`agent/auth/services/token-refresh.ts:22-57`).
  Codes live for 5 minutes (`agent-auth.ts:89`).
- `renewal.ts:48` is the rule that turns any other state into `terminal`.
  `boundaryResponse` returns an unmarked 401 (`boundary.ts:48`), and the `ssr`
  exemption is at `server-fn-guards.ts:48-49`.
- `clearSession` passes only `{ path: '/' }`
  (`password-sign-in.server.ts:38-45`). The LTI state cookie is deleted with
  explicit attributes (`modules/lti/handlers/launch.server.ts:65-70`).
- The agent treats `access_denied` as an ended session and accepts
  `temporarily_unavailable` as a listed error (`apps/agent/src/core/auth.ts:395-397`,
  `:493-501`). It needs no change.
- Nothing reads or writes `agent_refresh_tokens`. It appears only in the
  schema, its export, the baseline, migration `0000`, two `pg_dump` snapshots
  and the docs.
- `users.vid` and `admin_users.vid` are edit-concurrency counters. They are
  not session versions, and this plan doesn't reuse them.

## Decisions This Plan Makes

The spec leaves these to the plan. They are settled here, subject to review of
this plan.

1. **Branch and merge.** All phases land on `feat/revocable-sessions` and merge
   into `develop` as one pull request, as the spec requires. The new token
   shapes break the current host, so no phase ships on its own.
2. **The shared service is generic over a domain binding.**
   `packages/core/src/lib/sessions/` holds the domain-independent pieces. Each
   session module registers thin bindings that supply its repository, its
   token signing and its lifetime rule, as `sessionIssuer`, `sessionRefresher`,
   `sessionRevoker` and `sessionVerifier` in `createSessionRegistry`
   (`modules/app/index.ts`) and `createAdminSessionRegistry`
   (`modules/admin/index.ts`). The registry's compile-time dependency check
   covers the wiring.
3. **LTI issuance comes straight after `signInLti`** in all three launch
   handlers, before enrollment, the AGS transaction or the pending deep link
   (Finding 3). A refused issuance then makes none of those three writes. The
   platform-scope upsert and `signInLti`'s bookkeeping happen before issuance
   and stay, as Finding 3 says. The cost: if a later step fails, a session row
   exists whose tokens were never delivered. It is never presented, and cleanup removes it once it is
   unusable. The handlers keep returning the same `LaunchResponse`.
4. **Observed versions per path.** The observed `session_version` comes from
   the variable the identity read assigned, never from a row a later write
   returned:
   - learner and admin password sign-in: the row from `findUserByEmail` /
     `findAdminUserByEmail`;
   - Google and GitHub: whichever of the four resolving reads produced the
     account (by provider id, by the signed-in `user_id`, by email, or the
     `createUser` insert);
   - self-registration: the `createUser` insert, which establishes the identity
     and so carries `session_version = 1`;
   - LTI: whichever of `signInLti`'s four branches resolved the account.

   Revalidation under the lock checks what the spec lists, and nothing more:
   existence, `is_enabled` and the version for every path, the hash for
   password sign-in, and `lti_iss` / `lti_sub` for LTI. Google and GitHub get no
   provider-id check, consistent with the spec's settled "Google or GitHub
   unlink ends no sessions".
5. **`SignInResult` gains `session_version` and `origin`.** Both are
   `z.strictObject` today (`app/session/schemas.ts:5`,
   `admin/session/schemas.ts:5`), so the schemas change, not only the types.
   `remember_me` stays in `SignInResult`, now set by the caller from the form or
   the fixed value in the spec's table, never from the `users` column.
6. **The host reads any `checkAccess` error as `unavailable`.** `ERR_DATABASE`
   is the expected code. An unexpected code (Finding 4) is still an outage, not
   a sign-out, so Contract 5 holds whatever the error's code.
7. **Refusals carry hints in `details`.** A terminal refresh refusal is
   `ERR_UNAUTHORIZED` with public `details: { origin?: 'lti' | 'password' | … ,
   cause?: 'replay' }`. The host collapses `origin` to `lti` or `other`. An
   admin refusal has no `origin`, so the host gives it `origin: 'other'`. An
   admin replay therefore reaches the layout as
   `{ origin: 'other', cause: 'replay' }`. No other field is added, and the
   details carry no personal data.
8. **Disablement revokes on the transition.** `getUserForUpdate` and
   `getAdminUserForUpdate` also select `is_enabled`. The update revokes when
   the stored value is `true` and the request's is `false`, or when the request
   carries a non-empty password (Finding 8). Saving an account that is already
   disabled revokes nothing more: its sessions already stopped being live when
   it was disabled, because liveness requires `is_enabled`. Only these two
   updates ever write `is_enabled = false`, so no disablement path is missed.
   The literal reading, revoking whenever the request says `false`, is equally
   safe. It only bumps the version again on every save. Reviewers who prefer
   it should say so.
9. **`UserAuth` and `AgentAuth` take the version as a required argument.**
   `new UserAuth(id, abilities, sessionVersion)` and
   `new AgentAuth(user_id, activity_id, scope_id, renew_after, sv)`. Making the
   argument required means the compiler finds every construction site, and no
   code path can create an authorization code without a version. The roughly 50
   test sites change mechanically.
10. **Server-side framing rides on the session snapshot.**
    `getUserSessionFn` / `getAdminSessionFn` gain `framed: boolean`, read from
    `Sec-Fetch-Dest: iframe` on the current request. During server rendering
    that is the navigation request. During client navigation the server
    function's own fetch reports `empty`, so callers use
    `framed = isServer ? snapshot.framed : isFramed()`.
11. **The admin replay explanation travels as `?ended=replay`.** The admin
    layout sets it when the hint has `cause: 'replay'`, and the admin sign-in
    page shows the explanation. This mirrors the spec's learner `?ended=lti`.
12. **Concurrency tests wait on the lock, not on time.** A small **new**
    helper, `packages/core/src/test-support/locks.ts`, polls `pg_stat_activity`
    until the second connection's `wait_event_type` is `Lock`, then releases the
    first. No precedent exists: the only lock test sleeps for 200 ms
    (`modules/agent/activity-state/repository/tests/index.test.ts:484-546`).
    The spec requires "explicit barriers, not timing".

## Execution Rules

- Work on `feat/revocable-sessions`, branched from `develop`. Open one pull
  request against `develop` at Phase 11. Don't merge as part of this plan.
- Complete the phases in order. Commit each phase separately, then stop for an
  independent review before starting the next.
- One conventional commit per phase, lowercase and past tense, with no
  trailers. Corrective commits for review findings belong to the phase they
  repair.
- Tests ship in the same commit as the change they cover.
- `pnpm lint` rewrites files. Use `pnpm lint:check` as the gate, and let the
  pre-commit hook format staged files.
- **Every phase ends with `pnpm run ci` passing.** The per-phase lists below
  name the targeted runs to use while working. `pnpm run ci` is the gate
  between phases. It runs the core integration suite and the session HTTP
  suite, so it needs the local `modulus_test` database.
- Integration tests live in a `tests/` directory as `*.test.ts`. Unit tests are
  `*.test.node.ts`. In the host and gradebook, `*.test.ts(x)` runs under jsdom
  and `*.test.node.ts(x)` under node.
- Grace tests set `USER_SESSION_REFRESH_GRACE_SECONDS`, or the equivalent
  config value, explicitly, as the spec requires.
- Logs and events carry internal ids only (Contract 7). Use the
  `this.logger.info({ … }, 'message')` form, not the `('message', { … })` form,
  which loses the data (`lti-sign-in.ts:133-135`).

## Dependency Map

| Phase | Spec Delivery step | Depends on | Boundary |
| --- | --- | --- | --- |
| 1. Schema and configuration | 1 | — | core schema, migration, release SQL, config |
| 2. Core session service | 2 | 1 | `lib/jwt`, `lib/sessions`, session repositories and commands |
| 3. Issuance paths and token claims | 3 | 2 | eight sign-in paths, refresh, verifiers, HTTP-suite tokens |
| 4. Revocation callers | 4 | 2 | account, users and admin-users services |
| 5. Cleanup | 6 | 1 | housekeeping worker |
| 6. Host verification and failure contract | 7 | 3 | host session reading, boundary, replay, outage callers |
| 7. Agent `sv` | 5, moved (Finding 11) | 6 | agent codes and tokens, `UserAuth`, `AgentAuth` |
| 8. Host recovery | 8 | 6 | `recovery.ts` and its callers |
| 9. Host identity, sign-out and password flows | 9 | 6, 8 | principals, coordination, sign-out, password redirects |
| 10. Public entry point | 10 | 6 | `@modulus-learning/core/tokens`, `core-adapter` |
| 11. Documentation and release | 11 | 1–10 | docs, `.env.example`, changeset, pull request |

The only change of order is the agent work, which follows host verification
instead of preceding it (Finding 11). Cleanup keeps its place after the
revocation callers.

## Phase 1 — Schema and Configuration

Proposed commit: `feat(core): added session tables, session versions and session settings`

**1.1 Schema** (`packages/core/src/database/schema/source/`)

- [ ] `users.ts` and `admin-users.ts`: add
  `session_version: integer('session_version').notNull().default(1)`.
- [ ] **New** `user-sessions.ts`: the `session_origin` enum (`lti`, `password`,
  `google`, `github`, `registration`), the `session_end_reason` enum
  (`sign_out`, `replay`, `account_revoked`, `replaced`, `expired`), and
  `user_sessions` with the spec's columns. `user_id` references `users.id`
  `on delete cascade`. Timestamps use the precision-6, with-time-zone helper
  from `schema/common.ts`. Follow `user-logins.ts:3-8` for the enum.
- [ ] **New** `admin-sessions.ts`: `admin_sessions` with the same shape,
  `admin_user_id` referencing `admin_users.id` `on delete cascade`, and the
  enums imported from `user-sessions.ts`.
- [ ] Indexes on both tables: a partial index on the account id
  `where ended_at is null` (precedent: `users_lti_identity_idx`, `users.ts:46-48`),
  plus `(ended_at)` and `(expires_at)`.
- [ ] `agent-auth-codes.ts`: add `session_version: integer('session_version').notNull()`.
- [ ] Delete `agent-refresh-tokens.ts` and its export at `schema/index.ts:13`.
  Add the two new files to the alphabetical barrel.

**1.2 Migration and release SQL**

- [ ] `pnpm -F @modulus-learning/core drizzle:generate` → `0017_<generated>.sql`
  and its `meta/` entry in `packages/core/src/database/migrations/`.
- [ ] Hand-edit the generated SQL: `DELETE FROM "agent_auth_codes";` before
  the `ALTER TABLE "agent_auth_codes" ADD COLUMN "session_version"` (Finding 2).
- [ ] **New** `packages/core/src/database/sql/<date>-001-migrate-revocable-sessions.sql`,
  dated the day it is written. Give it the header of
  `2026-09-09-001-migrate-activity-url-allowlist.sql` ("Mirrors Drizzle
  migration 0017_…", "Safe to re-run"), and wrap it in one `BEGIN`/`COMMIT`:
  - each enum in a `DO $$ BEGIN CREATE TYPE … ; EXCEPTION WHEN duplicate_object
    THEN NULL; END $$;` block (new pattern, Finding 2);
  - `ALTER TABLE … ADD COLUMN IF NOT EXISTS "session_version" integer DEFAULT 1 NOT NULL`
    on `users` and `admin_users`;
  - `CREATE TABLE IF NOT EXISTS` for both session tables, constraints guarded
    by `pg_constraint` lookups as the allowlist script does, and
    `CREATE INDEX IF NOT EXISTS`;
  - inside one `DO` block guarded by "column `agent_auth_codes.session_version`
    doesn't exist": `DELETE FROM "agent_auth_codes"`, then add the column. A
    re-run then doesn't delete codes issued after the upgrade;
  - `DROP TABLE IF EXISTS "agent_refresh_tokens"`.
- [ ] `pnpm -F @modulus-learning/core schema:manifest`. Commit the regenerated
  `manifest.gen.ts`.
- [ ] `pnpm -F @modulus-learning/core schema:baseline`. Review and commit
  `baseline.sql`, which now has no `agent_refresh_tokens`.
- [ ] Update the migration range in `docs/11-data-model.md:434` (`0000_…`–`0016_…`)
  in the same commit, so the doc never names a range that doesn't exist.

**1.3 Bridge for the authorization-code writer**

The new `agent_auth_codes.session_version` column is required and has no
default. Drizzle's inferred insert type therefore requires it, but the only
writer doesn't supply it, and the session version it should store arrives only
in Phase 7. To keep this phase green with one migration, Phase 1 adds an interim
source for the value, and Phase 7 replaces it:

- [ ] `packages/core/src/modules/agent/auth/services/agent-auth.ts`
  `createAuthCode` (`:91`): read the user's current `session_version` with the
  repository's existing `getUser`, and write it to the code. Mark this with a
  comment naming Phase 7.

  This bridge is weaker than the spec until Phase 7. Sessions exist from
  Phase 3, and Phase 4 revokes them. But until Phase 6 the host still verifies
  the access cookie by signature only, so `createAuthCode` has no verified
  session version to store, and it stores the account's version instead.
  Through Phases 1–6, a code authorized with a revoked session's still-valid
  access token carries the new account version and can be exchanged. That is
  the same exposure as today, and it isn't widened. Phase 7 is the single
  cutover to the spec's rule. No release can carry the bridge, because the
  branch merges only as a whole (Decision 1).
- [ ] `packages/core/src/modules/agent/auth/repository/index.ts`
  (`AgentAuthMutations.createAuthCode`, `:80-83`) takes the inferred insert
  type, so it needs no change beyond what the type demands.
- [ ] `packages/core/src/modules/agent/auth/services/agent-auth.test.node.ts`:
  the typed code fixtures at `:218` and `:403` gain `session_version`. The stub
  repository's `getUser` returns a row carrying it.
- [ ] `claimAuthCode` doesn't compare versions yet. That is Phase 7.

The end state is the spec's: Phase 7 makes `createAuthCode` store
`userAuth.sessionVersion` and removes the interim read. The upgrade itself is
unchanged. With every instance stopped, the release script empties
`agent_auth_codes` before adding the column, so no code survives without a
version.

**1.4 Configuration**

- [ ] `packages/core/src/config.ts`: add a `sessions` block with
  `userLtiMaxAgeSeconds` (default `172800`), `userMaxAgeSeconds` (`2592000`),
  `adminMaxAgeSeconds` (`604800`), `retentionSeconds` (`604800`), each
  `z.coerce.number().int().positive()`, and `userRefreshGraceSeconds`
  (`30`), `z.coerce.number().int().nonnegative()`.
- [ ] `packages/core/src/public/env.ts` (`readCoreEnv`): map
  `USER_LTI_SESSION_MAX_AGE_SECONDS`, `USER_SESSION_MAX_AGE_SECONDS`,
  `ADMIN_SESSION_MAX_AGE_SECONDS`, `USER_SESSION_REFRESH_GRACE_SECONDS` and
  `SESSION_RETENTION_SECONDS`, leaving each undefined when unset so the
  defaults apply.
- [ ] `apps/gradebook/.env.example` and `packages/host-tanstack-start/.env.example`:
  add the five variables, commented, beside the JWT block (Finding 19).
- [ ] No change to `config/fixtures/mode-env.ts`, `turbo.json` or the Fly
  tomls: every new setting has a default.

**Tests**

- [ ] `packages/core/src/config.test.node.ts`: the five defaults; a negative or
  fractional grace is rejected; `0` grace is accepted.
- [ ] Integration, **new**
  `packages/core/src/database/schema-scripts/tests/revocable-sessions-script.test.ts`,
  following `grant-manager-abilities.test.ts`. It runs the release script
  twice on a database that has `agent_auth_codes` rows and no
  `session_version`. It asserts the column exists, the earlier codes are gone,
  a code inserted between the two runs survives the second run, and
  `agent_refresh_tokens` is gone.
- [ ] `manifest.test.node.ts` passes unchanged against the regenerated manifest.

**Checks**

- [ ] `pnpm -F @modulus-learning/core test` and `test:integration`.
- [ ] `pnpm -F @modulus-learning/core schema:manifest:check`.
- [ ] `pnpm -F @modulus-learning/core schema:baseline && git diff --exit-code -- packages/core/src/database/sql/baseline.sql`
  after committing, to prove the baseline is current.
- [ ] `bash scripts/check-release-sql.sh <previous release tag>`: no released
  script changed.
- [ ] `pnpm run ci`.

## Phase 2 — Core Session Service

Proposed commit: `feat(core): added the session issuer, refresher, revoker and access check`

Nothing calls the new service outside tests until Phase 3.

**2.1 JWT layer** (`packages/core/src/lib/jwt/`)

- [ ] `services.ts` `JWTSigner.sign(payload, type, opts?: { notAfterMs?: number })`:
  `exp = min(now + config.expires[type], notAfterMs)` (Finding 6). Existing
  callers are unchanged.
- [ ] `JWTVerifier.verify`: on `JWTExpired`, parse `error.payload` with the
  caller's schema. Return `{ status: 'expired', payload }` if it parses, and
  `{ status: 'bad_payload' }` if not (Finding 5). Update `types.ts`.
  Existing callers that ignore the payload are unaffected.
- [ ] Tests, `lib/jwt/services.test.node.ts` (**new**): the cap takes the
  earlier of the two times; an expired token returns its parsed payload; an
  expired token with a malformed payload is `bad_payload`; a wrong `aud` on an
  expired token is `invalid`, not `expired`.

**2.2 Claims schemas**

- [ ] `modules/app/session/schemas.ts` and `modules/admin/session/schemas.ts`:
  add the spec's access and refresh claim schemas beside today's, with
  `typ` and `dom` as `z.literal`, `sid: z.uuid()`, `gen: z.int().positive()`,
  and `origin` as the enum for learners. Phase 3 deletes the superseded schemas.
- [ ] Add the `checkAccess`, `endSession` and refusal-details schemas that the
  commands below use (Decision 7).

**2.3 Shared service** (`packages/core/src/lib/sessions/`, all **new**)

- [ ] `types.ts`: `SessionDomain` (`'user' | 'admin'`), `SessionOrigin`,
  `EndReason`, the session row type, and the binding interface that each
  domain supplies (Decision 2).
- [ ] `decide-refresh.ts`: `decideRefresh({ domain, session, account, t, now,
  graceSeconds })`, a pure function returning `rotate`, `grace`, or
  `terminal` with an optional `end` reason. It applies the Rotation table rows
  in order. The grace comparison is strict.
- [ ] `lifetime.ts`: the lifetime for a domain and origin, from config.
- [ ] `transaction.ts`: `withSessionTransaction(tx, fn)`, which maps a
  non-`CoreError` failure to `ERR_DATABASE` (Finding 4).
- [ ] `issuer.ts` (`SessionIssuer.issue`): the six steps of Issuing a Session,
  including admin replacement with the two-account ascending lock order. It
  signs inside the transaction and returns only after commit (Contract 3).
- [ ] `refresher.ts` (`SessionRefresher.refresh`): steps 1–3 with no database
  read, then lock the account, lock the session, `decideRefresh`, apply the
  state change, sign, and commit. A refusal that ends a session is returned as
  a value and turned into `ERR_UNAUTHORIZED` after commit.
- [ ] `revoker.ts` (`SessionRevoker.endSession`, `endAllSessions`):
  `endSession` verifies the signature with expiry ignored, locks the account
  and the session, and returns `{ ended }`. `endAllSessions(accountId, reason)`
  asserts it is running inside a transaction, increments `session_version`, and
  ends every live session.
- [ ] `verifier.ts` (`SessionVerifier.checkAccess`): signature, `typ` and `dom`
  first. Then one indexed read that joins the session to its account for a
  valid token, and no read for an expired one. Returns `valid`, `ended`,
  `expired` or `invalid`.
- [ ] `events.ts`: one helper per spec event (created, rotated, grace issued,
  replay detected at `warn`, ended, all ended), carrying the domain, session
  id, account id, generation and reason only. The logger's ambient
  request-context fields (`request_id`, `command`, and so on) are not personal
  data and stay.

**2.4 Repositories**

- [ ] `modules/app/session/repository/index.ts` and
  `modules/admin/session/repository/index.ts`: add `lockAccount(id)`
  (`SELECT … FOR UPDATE` of the id, `is_enabled`, `session_version`, the
  password hash, and for learners `lti_iss` and `lti_sub`), `lockSession(id)`,
  `insertSession`, `advanceGeneration`, `markGraceUsed`, `endSession`,
  `endLiveSessions` with the `session_version` increment, and `readForAccess(sid)`
  (one query joining the account). Wrap each query with `wrapDbErrorNew()`.

**2.5 Commands and wiring**

- [ ] `modules/app/session/commands.ts` and
  `modules/admin/session/commands.ts`: add `checkAccess` and `endSession`,
  both `auth: { mode: 'none' }`.
- [ ] `modules/app/index.ts` (`createSessionRegistry`) and
  `modules/admin/index.ts` (`createAdminSessionRegistry`): register the four
  domain bindings.
- [ ] `modules/admin/index.ts` (`createAdminRegistry`) and
  `modules/app/index.ts` (`createAppRegistry`, `:85-91`): move `session`
  first, so the admin and learner account services can inject their revokers
  in Phase 4 (Finding 10).

**Tests**

- [ ] Unit, **new** `lib/sessions/decide-refresh.test.node.ts`: every row of the
  Rotation table for both domains, including *t > L*, an expired session and a
  stale version. Grace is granted just inside the window. Exactly
  `rotated_at + grace` is replay. With grace `0`, a predecessor presented at the
  rotation instant is replay.
- [ ] **New** `packages/core/src/test-support/locks.ts` (Decision 12).
- [ ] Integration, **new** `lib/sessions/tests/refresh.test.ts`, built from the
  harness in `packages/core/src/test-support/pg.ts`, with tokens minted through
  `SessionIssuer`: every Refresh case in the spec's Tests section, including:
  - both concurrent-refresh races and the refresh/revocation race, using
    `locks.ts` and the barriers in `packages/core/src/test-support/async.ts`;
  - the lost-response cases, the delayed-response residual risk, the
    synchronised attacker and the idle victim;
  - the rollback case, with a signer that throws.
- [ ] Integration, **new** `lib/sessions/tests/issue.test.ts`:
  - sign-in overlapping a password change;
  - disabled account and changed version refused under the lock;
  - admin replacement within one account and across two;
  - replacement failure rolling the sign-in back;
  - a learner issue leaving the earlier session live.
- [ ] Integration, **new** `lib/sessions/tests/revoke.test.ts`: `endSession`
  returning `{ ended: true }`, `{ ended: false }` for a dead token, and
  `{ ended: false }` with no write for a bad signature; `endAllSessions`
  refusing to run outside a transaction.
- [ ] Integration, **new** `lib/sessions/tests/check-access.test.ts`: every
  Access Verification case in the spec's Tests section. A database error is
  `ERR_DATABASE`, never `ended`: close the pool or stub the query to force it.

**Checks:** `pnpm -F @modulus-learning/core test`, `test:integration`,
`typecheck`, then `pnpm run ci`.

## Phase 3 — Issuance Paths and Token Claims

Proposed commit: `feat: moved every sign-in and refresh onto revocable sessions`

The commit has no scope because 3.3 and 3.4 touch the host and the gradebook.

**3.1 Sign-in paths** (all under `packages/core/src/modules/`)

| Path | File | Observed version from |
|---|---|---|
| Learner password | `app/session/services/password-sign-in.ts` | `findUserByEmail` (`:30`) |
| Google | `app/session/services/google-oauth.ts` | the resolving read (`:52`, `:93`, `:116`, or `createUser` `:133`) |
| GitHub | `app/session/services/github-oauth.ts` | the resolving read (`:60`, `:101`, `:128`, or `createUser` `:145`) |
| Registration | `app/registration/services/registration.ts` | `createUser` (`:155`) |
| LTI activity / deep link / dashboard | `app/lti/services/launch.ts` via `app/session/services/lti-sign-in.ts` | `signInLti`'s resolving branch |
| Admin password | `admin/session/services/password-sign-in.ts` | `findAdminUserByEmail` (`:30`) |

- [ ] Each path keeps its existing bookkeeping (`updateUser`, `recordLogin`,
  roles) where it is, then calls `sessionIssuer.issue` with the account id, the
  observed version, `origin`, `remember_me` and, for password sign-in, the
  verified hash (Decision 4).
- [ ] `lti-sign-in.ts`: hold the resolving row's `session_version` in its own
  variable before `linkLtiIdentity` (`:119`) or `updateUser` (`:129`) replaces
  `user`. Put it, and the launch's `iss` and `sub`, in `SignInResult`.
- [ ] `launch.ts`: issue right after each `signInLti` call (Decision 3).
- [ ] `toSignInResult` (both `utils.ts`): stop copying `remember_me` from the
  row. Take it as an argument (Decision 5).
- [ ] Admin `passwordCredentialsSchema` (`admin/session/schemas.ts:55-60`): add
  an optional `presentedRefreshToken`. The host doesn't send it until Phase 9.

**3.2 Refresh, claims and verifiers**

- [ ] Both `refreshTokens` commands (`app/session/commands.ts:74-84`,
  `admin/session/commands.ts:38-48`) call `sessionRefresher.refresh`, keeping
  their input and output schemas.
- [ ] Delete `modules/app/session/services/token-issuer.ts`,
  `modules/admin/session/services/token-issuer.ts`, both `token-refresh.ts`
  services, and their registrations. Update `test-support/pg.ts` and
  `app/lti/services/launch.test.node.ts`, which wire `TokenIssuer` today.
- [ ] Both `token-verifier.ts` files verify against the new schemas. Delete the
  superseded schemas from 2.2.
- [ ] Agent token: add `typ: z.literal('agent')` to
  `modules/agent/auth/types.ts:8-16` and set it in
  `agent/auth/services/token-issuer.ts`. `sv` waits for Phase 7.

**3.3 Session HTTP suite** (`apps/gradebook/src/session-http/`)

- [ ] `harness.ts`: `learnerToken` / `adminToken` add `typ`, `dom`, a random
  `sid` and, for learners, `origin: 'password'`. The host is still
  signature-only in this phase, so no row is needed yet.
- [ ] `renewal.session.ts`: any case that presents a refresh cookie after it
  has rotated uses the rotated cookie (Finding 20).

**3.4 OAuth remember-me round trip** (Finding 23; host paths under
`packages/host-tanstack-start/src/modules/app/session/`)

- [ ] `components/sign-in.tsx`: the Google and GitHub forms submit the Remember
  me checkbox's current value as `remember_me`, through a hidden input kept in
  step with the checkbox.
- [ ] `oauth-google.ts`, `oauth-github.ts` and `oauth-start.server.ts`
  (`googleAuthorizeUrl`, `githubAuthorizeUrl`): accept `remember_me` and store
  it in the flow's existing HttpOnly state cookie (`oauth-google-state`,
  `oauth-github-state`) beside the CSRF value. It isn't added to the URL
  sent to the provider.
- [ ] `oauth-callback.server.ts:118`: pass the value read from the state
  cookie instead of `remember_me: true`. A state cookie without the value
  gives `false`.

**Tests**

- [ ] Integration, **new** `modules/app/session/services/tests/issuance.test.ts`:
  - each learner path creates a session with the right `origin`,
    `remember_me` and `expires_at` (48 hours for the three LTI launches,
    30 days otherwise), and returns tokens carrying its `sid`;
  - the LTI launch racing an unlink, on the resolve-by-identity path and on the
    first-link path, creates no session. The activity launch also leaves no
    enrollment or line item, and the deep-link launch no pending deep link
    (Decision 3). The test also asserts that the platform-scope upsert and
    `signInLti`'s bookkeeping remain, so it records Finding 3's limit rather
    than overstating it.
- [ ] Integration: the admin path gets 7 days, in the admin session module's
  `tests/` (**new** `modules/admin/session/services/tests/issuance.test.ts`).
- [ ] Unit, **new** `modules/app/session/services/token-verifier.test.node.ts`:
  each verifier rejects every other kind of token. Access as refresh, refresh as
  access, admin as learner, learner as admin, agent as either, and either as
  agent.
- [ ] **New** `packages/host-tanstack-start/src/modules/app/session/oauth-callback.server.test.node.ts`
  (created here, and extended in Phase 6): a state cookie carrying
  `remember_me` `true` or `false` reaches `signInGoogle` / `signInGithub`
  with that value. A missing value gives `false`. Also cover
  `oauth-start.server.ts` writing the value into the state cookie.
- [ ] Update `lti-sign-in.test.node.ts`, `tests/lti-sign-in.test.ts`,
  `launch.test.node.ts` and `launch-characterisation.test.node.ts` for the new
  `SignInResult` and issuance call.

**Checks:** core `test` and `test:integration`, host `test`, `pnpm test:session`,
then `pnpm run ci`.

## Phase 4 — Revocation Callers

Proposed commit: `feat(core): ended every session on password changes, disablement and lti unlink`

- [ ] `modules/app/account/services/account.ts`: `changePassword` (`:142-191`)
  and `setPassword` (`:101-140`) call the learner `endAllSessions` inside their
  existing transaction, after `updateAccount`. They inject the learner revoker,
  which Phase 2 made available by moving `session` ahead of `account` in
  `createAppRegistry` (Finding 10).
- [ ] `modules/admin/account/services/admin-account.ts`: `changePassword`
  (`:101-149`) calls the admin `endAllSessions`. This depends on Finding 10's
  registry move.
- [ ] `modules/admin/users/services/users.ts` `updateUser` (`:189-236`) and
  `modules/admin/admin-users/services/admin-users.ts` `updateAdminUser`
  (`:143-196`): revoke on a non-empty password, or on an enabled-to-disabled
  transition (Decision 8). `getUserForUpdate` and `getAdminUserForUpdate`, and
  their `UserForUpdate` / `AdminUserForUpdate` types, select `is_enabled`.
- [ ] `users.ts` `unlinkLtiIdentity` (`:84-129`): run the conditional update and,
  only when it changed a row, `endAllSessions`, in one
  `this.tx.withTransaction`. Leave the audit log after commit. Rewrite the
  doc comment (Finding 9).
- [ ] Google and GitHub `unlinkAccount` (`google-oauth.ts:251-275`,
  `github-oauth.ts:325-349`) are unchanged.

**Tests**

- [ ] Update `unlink-lti-identity.test.node.ts` and
  `tests/unlink-lti-identity.test.ts` to supply a working or recording
  `TXManager` (Finding 9).
- [ ] Integration, **new** `lib/sessions/tests/revocation-callers.test.ts`:
  - each of the six callers increments `session_version` and ends every live
    session atomically with its change;
  - a forced failure after the account change rolls back both;
  - the unlink ends sessions only when it changes the row, not on a no-op or a
    version conflict;
  - re-enabling doesn't revive sessions;
  - deleting an account removes its sessions;
  - Google and GitHub unlink leave sessions alone;
  - saving an already-disabled account doesn't increment the version again.

**Checks:** core `test`, `test:integration`, then `pnpm run ci`.

## Phase 5 — Cleanup

Proposed commit: `feat(core): pruned unusable sessions in the housekeeping worker`

- [ ] Both session repositories: `pruneSessions(cutoff)` deletes rows where
  `ended_at < cutoff`, or where `ended_at is null and least(expires_at,
  refresh_expires_at) < cutoff`, with `cutoff = now - retentionSeconds`.
- [ ] `packages/core/src/workers/housekeeping.ts`: add both to
  `HousekeepingMutations` (`:16-21`) and the pass (`:46-69`). Wire them in
  `core.ts:142-158`.

**Tests:** integration, **new** `workers/tests/housekeeping-sessions.test.ts`.
A row is pruned only once it has been unusable for longer than the retention.
Live rows, recently ended rows, and rows whose `refresh_expires_at` passed
within the retention all survive.

**Checks:** core `test:integration`, then `pnpm run ci`.

## Phase 6 — Host Verification and Failure Contract

Proposed commit: `feat: verified sessions with checkAccess and kept outages from signing users out`

All paths are under `packages/host-tanstack-start/src/` unless stated.

**6.1 Reading and classifying**

- [ ] `lib/session/context.ts`: call `core.app.session.checkAccess` /
  `core.admin.session.checkAccess`, still through `oncePerRequest`. Any error
  result is `unavailable` (Decision 6).
- [ ] `lib/session/state.ts`: the spec's `SessionState` and `SessionHint`,
  with `classifySession` implementing every row of the Session States table.
  `valid` carries the session's `session_version` for Phase 7.
- [ ] `lib/session/renewal.ts`, which today drops the hint on both paths
  (`:25-27`, `:48-60`):
  - `RenewalOutcome`'s `terminal` gains `hint?: SessionHint`;
  - `RefreshResult`'s error gains `details?: { origin?: string; cause?: 'replay' }`;
  - `renewSession` maps `unavailable` to `transient` before the `:48` rule;
  - an `anonymous` state returns `terminal` carrying that state's `hint`;
  - a terminal refusal returns `terminal` with a hint built from the details.
    `origin` collapses to `lti` or `other`, and a missing `origin` (every admin
    refusal) becomes `other` (Decision 7). So an admin replay is
    `{ origin: 'other', cause: 'replay' }`.
- [ ] `modules/{app,admin}/session/renew.server.ts`: pass core's refusal,
  `details` included, through to `renewSession` unchanged.
- [ ] `lib/session/route-guard.ts` `resolveGuardedSession` (`:44-55`): after a
  browser renewal that comes back `terminal`, return
  `{ kind: 'anonymous', hint: outcome.hint }` directly. Today it falls back to
  the old snapshot, which would lose the renewal's hint. On the server path,
  the snapshot's own `hint` passes through.
- [ ] `lib/session/session-recovery.tsx` keeps suppressing retries after
  `terminal`.

**6.2 The boundary and replay**

- [ ] `lib/session/boundary.ts`: `BoundarySignal` and `boundaryResponse` gain
  `unauthorized` and `unavailable`. Every non-`continue` response carries the
  header and `Cache-Control: no-store`. The `unauthorized` response also carries
  `x-modulus-session-hint` when the hint is known.
- [ ] `lib/session/replay.ts`: add `SessionUnavailableError`. `SessionEndedError`
  takes `(outcome, hint?)`. `sendWithRenewal` handles the marked responses as
  the spec lists. A signalled renewal that comes back `transient` keeps
  throwing `SessionEndedError('transient')`, as today.
- [ ] `lib/server-fn.server.ts` `enforceSession`: answer `unavailable` with the
  marked 503.

**6.2a Presenting an outage**

- [ ] `lib/session/session-retry.tsx` `SessionGuardError` (`:23-35`): render
  `SessionRetryView` for `SessionUnavailableError` as well as
  `SessionRenewalUnavailable`. It is already the `errorComponent` of
  `routes/lti/deep-link.route.tsx:49`, `_auth/route.route.tsx:68`,
  `start-activity/$.route.tsx:63` and `_authed/route.route.tsx:59`.
- [ ] `routes/lti/launch/$activity_id.route.tsx`, the `_forms`, `_admin` and
  gradebook `_public` layouts: set `SessionGuardError` as the
  `errorComponent` where they don't already have one, so an outage from their
  loaders shows retry.
- [ ] `modules/app/session/components/sign-in.tsx` (`:119-123`): when the OAuth
  error is `unavailable`, say that sign-in is temporarily unavailable and to
  try again, rather than showing the generic authentication failure.

**6.3 Every session reader**

Each caller below, which is every caller of `getUserSessionState`,
`getAdminSessionState` and the two request-context getters outside a session
middleware, handles `unavailable` explicitly:

| Caller | During an outage |
|---|---|
| `lib/core/start-adapter.ts` `getCoreUserRequestContext` / `getCoreAdminRequestContext` | throw `SessionUnavailableError` |
| `modules/agent/handlers/authorize.server.ts` | redirect with `error=temporarily_unavailable`. Widen `OAuthError` (`:54`) |
| `modules/app/session/oauth-callback.server.ts` (reads the state directly, `:114`) | redirect to the source with `error=unavailable` before `signInGoogle` / `signInGithub` |
| `server-routes/auth/session.ts` (reads directly) | 503, `no-store`, no body |
| `modules/app/session/session-state.ts`, `modules/admin/session/session-state.ts` (read directly) | `unavailable: true`. The snapshot also gains `hint` and `framed` (Decision 10) |
| `lib/session/route-guard.ts` `resolveGuardedSession` | `unavailable` throws `SessionRenewalUnavailable`; `anonymous` carries `hint` |
| `routes/$lng/_forms/route.page.tsx` (snapshot loaded by `route.route.tsx`) | the existing retry view, not signed-out identity |
| `routes/lti/launch/$activity_id.route.tsx` and its page | the existing retry view |
| `routes/$lng/_admin/route.route.tsx` and `route.page.tsx` (Finding 13) | the retry view |
| `apps/gradebook/src/routes/$lng/_public/route.tsx` (Finding 13) | the retry view |
| `server-routes/lti/deep-link/activities.ts` | 503 |
| `modules/app/activities/activity-codes-fn.ts` (Finding 13) | let `SessionUnavailableError` propagate, so `deep-link.route.tsx`'s error component shows retry, not "Unauthenticated" |
| `modules/app/activity/activity-launch-view-fn.ts` (Finding 13) | let it propagate. The launch route shows retry, not `needs_user` |
| `lib/server-fn-guards.ts` `requireSession` (no production callers, Finding 12) | the boundary's marked 503 |
| the ~60 `*.server.ts` files importing the getters from `@/core-adapter` | unchanged. They sit behind `appSessionMiddleware` / `adminSessionMiddleware`, whose `enforceSession` answers first |
| `routes/$lng/_auth/route.route.tsx`, `routes/$lng/_admin/admin/_authed/route.route.tsx`, `routes/$lng/_forms/start-activity/$.route.tsx`, `routes/lti/deep-link.route.tsx` (found by the re-grep; load the snapshot through `resolveGuardedSession`) | `SessionRenewalUnavailable` from `resolveGuardedSession`; each already renders `SessionGuardError` |
| `modules/app/session/renew.server.ts`, `modules/admin/session/renew.server.ts` (found by the re-grep; read the state directly) | `renewSession` answers `transient`, so nothing is refreshed and no cookie is written |

- [ ] Before committing, grep again for `getUserSessionState`,
  `getAdminSessionState`, `getCoreUserRequestContext`,
  `getCoreAdminRequestContext` and `status === 'valid'` across
  `packages/host-tanstack-start/src` and `apps/gradebook/src`. Record any new
  caller in this table.

**6.4 Session HTTP suite**

- [ ] `harness.ts`: `learnerToken` / `adminToken` insert a live session row
  through `withDatabase` and sign its `sid`. Add `endSessionRow(sid)` and
  `bumpSessionVersion(accountId)` helpers.
- [ ] `global-setup.ts` needs no new seed: the session tables come from the
  migrated test database.
- [ ] Re-run every file that forged tokens (`agent`, `admin-renewal`,
  `renewal`, `principal`, `pages`, `lti-business`, `lti-platforms`) and fix
  what the new verification breaks.

**Tests**

- [ ] `lib/session/state.test.node.ts`: every Session States row, including
  `unavailable`.
- [ ] `lib/session/boundary.test.node.ts`: every decision is marked, with the
  hint header when known.
- [ ] `lib/session/replay.test.node.ts`: marked `unauthorized` throws
  `SessionEndedError` with a hint; marked `unavailable` throws
  `SessionUnavailableError` and doesn't renew; an unmarked 401 passes
  through; replay still requires `renew`.
- [ ] `lib/session/renewal.test.node.ts`: `unavailable` is `transient`; an
  `anonymous` state with a hint gives `terminal` with that hint; refusal
  details give the collapsed hint for a learner `lti` origin, a learner
  `password` origin (`other`) and an admin replay
  (`{ origin: 'other', cause: 'replay' }`).
- [ ] `lib/session/route-guard.test.node.ts`: `unavailable` throws the retry
  error; `anonymous` carries the hint; a terminal renewal during client
  navigation returns the renewal's hint, not the stale snapshot's.
- [ ] **New** `lib/session/session-retry.test.tsx`: `SessionGuardError` renders
  the retry view for `SessionUnavailableError`.
- [ ] `routes/lti/launch/$activity_id.page.test.node.tsx` and a **new**
  `routes/lti/deep-link.route.test.tsx`: a loader throwing
  `SessionUnavailableError` renders retry, not `needs_user` or
  "Unauthenticated".
- [ ] **New** `modules/app/session/components/sign-in.test.tsx`: `error=unavailable`
  shows the temporary-failure message.
- [ ] `modules/agent/handlers/authorize.server.test.node.ts`: an outage
  answers `temporarily_unavailable`, not `access_denied`.
- [ ] `modules/app/session/oauth-callback.server.test.node.ts` (from Phase 3):
  during an outage, neither sign-in command is called.
- [ ] **New** node tests for `server-routes/auth/session.ts`,
  `server-routes/lti/deep-link/activities.ts`, both `session-state.ts` files,
  `activity-codes-fn.ts`, `activity-launch-view-fn.ts` and
  `lib/core/start-adapter.ts`, one outage case each.
- [ ] `lib/server-fn-guards.test.node.ts`: `requireSession` returns the marked
  503 for `unavailable`.
- [ ] Session HTTP: **new** `revocation.session.ts` with the first two spec
  cases:
  - sign-in, sign-out, then refresh with the copied cookie is refused. Sign-out
    ends the row through `endSessionRow` until Phase 9 wires `signOutDomain`.
  - a password change, then the old access cookie is refused on the next
    request.

**Checks:** host `test`, gradebook `test`, `pnpm test:session`, then
`pnpm run ci`.

## Phase 7 — Agent `sv`

Proposed commit: `feat(core): bound agent tokens and authorization codes to the session version`

- [ ] `packages/core/src/lib/auth.ts`: `UserAuth` gains a required
  `sessionVersion`, and `AgentAuth` a required `sv` (Decision 9). Update every
  construction site in core's tests.
- [ ] `packages/host-tanstack-start/src/lib/core/instance.ts`:
  `toUserRequestContext` (`:87-93`) passes the `valid` state's
  `session_version`. `toAgentRequestContext` (`:108-130`) passes the token's
  `sv`. `lib/core/start-adapter.ts` passes the version through.
- [ ] `modules/agent/auth/services/agent-auth.ts`: `createAuthCode` stores
  `userAuth.sessionVersion` and drops Phase 1's interim `getUser` read (1.3).
  `claimAuthCode` compares the code's version with the user row it already
  reads (`:141-146`), refuses a mismatch with `ERR_UNAUTHORIZED`, and passes
  the code's version to the token issuer. The repository's insert
  (`repository/index.ts:80-83`) already writes every field its caller
  supplies, so it doesn't change.
- [ ] `modules/agent/auth/services/agent-auth.test.node.ts`: the stub
  `UserAuth` carries a version, the code fixtures carry the matching or a stale
  version, and the stub `getUser` used by the interim read is removed where
  it's no longer called.
- [ ] `modules/agent/auth/types.ts`: `sv: z.int().positive()`, required.
  `agent/auth/services/token-issuer.ts` signs it.
- [ ] `modules/agent/auth/services/token-refresh.ts`: after the `is_enabled`
  check (`:42-46`), require `user.session_version === auth.sv`.

**Tests**

- [ ] Integration, in `modules/agent/auth/` (**new**
  `services/tests/session-version.test.ts`):
  - a renewal after the version changes is `ERR_UNAUTHORIZED`, and without a
    change it succeeds;
  - a token without `sv` is rejected;
  - a code created before a revocation can't be exchanged after it;
  - without a revocation the exchange succeeds, and the token's `sv` is the
    code's.
- [ ] `lib/core/instance.test.node.ts`: both contexts carry the version.
- [ ] Session HTTP `agent.session.ts`: the authorize step uses a real session.
  Add a case where `bumpSessionVersion` makes the next renewal fail.

**Checks:** core `test` and `test:integration`, host `test`,
`pnpm test:session`, then `pnpm run ci`.

## Phase 8 — Host Recovery

Proposed commit: `feat(host): sent framed and lti users to relaunch instead of sign-in`

- [ ] **New** `lib/session/recovery.ts`: `recoveryFor({ domain, framed, hint })`
  implementing the spec's table, and `isFramed()` moved from
  `session-bootstrap.tsx` (Finding 14).
- [ ] **New** `lib/session/relaunch-view.tsx`: the relaunch view extracted from
  `SessionBootstrap` (`:55-65`), with an optional sign-in link for the
  top-level `lti` row. `SessionBootstrap` renders it.
- [ ] `lib/session/bootstrap.ts` `bootstrapStep` (`:66-86`): `recoveryFor` for
  every `terminal`.
- [ ] `routes/$lng/_auth/route.route.tsx`: `relaunch` renders the relaunch view.
  Otherwise redirect to sign-in with `?ended=lti` when hinted.
- [ ] `routes/lti/deep-link.route.tsx`: `recoveryFor` instead of
  `Error('Unauthenticated')` (`:40`).
- [ ] `routes/$lng/_forms/start-activity/$.route.tsx`: an `lti` hint shows
  relaunch. Other hints and no hint keep `needs_user`.
- [ ] `routes/$lng/_admin/admin/_authed/route.route.tsx`: redirect with
  `?ended=replay` when hinted (Decision 11). The admin sign-in page shows the
  explanation.
- [ ] `routes/$lng/_forms/sign-in.page.tsx` and its route: read `ended`, and run
  `recoveryFor` with `isFramed()` on load. A framed visitor sees the relaunch
  view.
- [ ] `SessionEndedError` builds its message from `recoveryFor`.
  `lib/session/session-retry.tsx` `SessionGuardError` and
  `modules/lti/actions/deep-linking-action.ts:53-58` render it (Finding 16).

**Tests**

- [ ] **New** `lib/session/recovery.test.node.ts`: every row.
- [ ] `lib/session/bootstrap.test.node.ts`, `route-guard.test.node.ts`,
  `session-guard-navigation.test.tsx`, `session-bootstrap.test.tsx`: a framed
  user never reaches sign-in; an `lti` hint at top level gets relaunch;
  `unavailable` always gets retry.
- [ ] **New** `routes/$lng/_forms/sign-in.page.test.tsx`: a framed render shows
  relaunch.
- [ ] Session HTTP, `revocation.session.ts`:
  - a revoked session in a request with `Sec-Fetch-Dest: iframe` renders
    relaunch;
  - an LTI session past its `expires_at`, at top level with only the refresh
    cookie left, ends in relaunch rather than plain sign-in. The refresh token
    must itself be expired, so that the test exercises Rotation step 3's
    pre-database hint, which is what the spec calls out. Setting `expires_at` in
    the database alone would leave the cookie's signed `exp` valid and test the
    database path instead. Add a `refreshToken({ sid, gen, origin, exp })`
    helper to `harness.ts` that signs with the fixture key. Give it
    `origin: 'lti'` and an `exp` in the past, matching a session row whose
    `expires_at` has passed.

    The relaunch text is rendered in the browser, so this case is split across
    two suites. With no access cookie, the layout sees a renewable snapshot, and
    a server-rendered GET redirects to the bootstrap page (`/auth/renew`). That
    page starts renewal in a React effect (`session-bootstrap.tsx:41-53`), and
    its first HTML is a spinner. The session HTTP suite runs in Node over
    `fetch`, so it can't see the final view. It must not assert on the page body.
    The split is:
    - **HTTP** (`revocation.session.ts`): the top-level GET of an `_auth` page
      redirects to the bootstrap page, and a call to the `renewUserSession`
      server function with that cookie returns
      `{ status: 'terminal', hint: { origin: 'lti' } }`. Nothing is written,
      and no `Set-Cookie` header is sent.
    - **jsdom** (`lib/session/session-bootstrap.test.tsx`): `SessionBootstrap`
      given a renewal that resolves to that outcome, unframed, renders the
      relaunch view with its sign-in link, never the sign-in redirect.

    Together these prove the contract from the cookie to the rendered view
    without a browser-driven test. The traceability table names both.

**Checks:** host `test`, `pnpm test:session`, then `pnpm run ci`.

## Phase 9 — Host Identity, Sign-Out and Password Flows

Proposed commit: `feat: ended sessions on sign-out and password change, and compared admin principals by session`

- [ ] `lib/session/principal.ts`: the domain union. `principalOf('admin', …)`
  reads `sid`. `samePrincipal` compares the admin `sessionId` and matches
  nothing when it's missing.
- [ ] `lib/server-fn.server.ts:34` and both `renew.server.ts:20`: pass the full
  payload to `principalOf` so the admin `sid` arrives.
- [ ] `lib/session/coordination.ts`: `notifySessionAction(domain, principal)`
  posts the principal. Rewrite the receiver at `:145` to flag only when
  `samePrincipal` is false, and always on `null` (Finding 15).
- [ ] `framework/index.tsx` `completeSignIn` / `completeSignOut`, and
  `modules/app/registration/registration.ts:49`: pass the new principal, or
  `null` after sign-out. `signInUser`, `signInAdmin` and registration step 3
  return it.
- [ ] `lib/session/session-identity.tsx`: accept `sessionId` for admins.
  Update its five callers, including `routes/$lng/_admin/route.page.tsx:10`
  and `apps/gradebook/src/routes/$lng/_public/route.tsx:46`.
- [ ] `lib/session/cookies.ts`: **new** `sessionCookieDeletes(access, refresh)`,
  built from `optionsFor`. `clearSession` uses it (Finding 21).
- [ ] `lib/session/cookies.ts`: **new** `flashCookieDelete(flash)`, built from
  the flash cookie's configured `sameSite`, `secure` and `httpOnly`.
  `server/start.ts:51` uses it instead of `{ path: '/' }` (Finding 21).
- [ ] `lib/session/password-sign-in.server.ts` `signOutDomain`: call
  `endSession` with the refresh cookie, or the access cookie if there's no
  refresh cookie. Clear cookies whatever the result, and return
  `{ redirectTo, confirmed }`. `modules/{app,admin}/session/sign-out.ts` pass
  both through.
- [ ] **New** `lib/session/signed-out-notice.tsx`: the unconfirmed sign-out
  notice, shown when `signed_out=unconfirmed` is in the URL. Where it renders:
  - learner home in `all-in-one` and `frontend` modes: `/` belongs to the
    installation, so the reference host renders the notice in its public layout,
    `apps/gradebook/src/routes/$lng/_public/route.tsx`. The component is exported
    for other hosts, and the changeset says so;
  - admin-only instances: `lib/entry.ts:171-174` keeps `url.search` when it
    redirects the apex to `/admin/sign-in`, and
    `routes/$lng/_admin/admin/sign-in.page.tsx` renders the notice (Finding 24).
- [ ] `signInAdmin` passes the admin refresh cookie as `presentedRefreshToken`.
  `signInUser` passes nothing.
- [ ] `modules/app/account/change-password.server.ts`,
  `modules/app/account/set-password.server.ts` and
  `modules/admin/account/change-password.server.ts`: on success, clear the
  domain's cookies and `redirect()` to sign-in with the "password changed"
  message (through `runAction` and `followOutcome`). A framed learner goes
  wherever `recoveryFor` points. There is no admin `set-password`.

**Tests**

- [ ] **New** `lib/session/principal.test.node.ts`: a learner relaunch as the
  same user isn't a change; a second admin session is; an admin principal
  without `sessionId` matches nothing.
- [ ] `lib/session/coordination.test.node.ts`: sign-out always flags; the same
  learner principal doesn't.
- [ ] `lib/session/boundary.test.node.ts`: an admin request whose expected
  principal names another session is `changed`; `ssr` stays exempt.
- [ ] `lib/session/session-identity.test.tsx`: the admin session id is compared.
- [ ] **New** `lib/session/password-sign-in.server.test.node.ts`:
  `signOutDomain` clears cookies with matching `Path`, `SameSite`, `Secure` and
  `HttpOnly` whether core succeeds or fails, reports `confirmed`, and redirects
  with `signed_out=unconfirmed` when unconfirmed.
- [ ] **New** node tests for the three password server functions: success
  clears cookies and redirects.
- [ ] Flash deletion: a unit test of `flashCookieDelete` with
  `sameSite: 'none'` gives a `SameSite=None; Secure` deletion. Extend
  `lib/session/renewal.test.node.ts`, which already covers
  `sessionCookieWrites`, or add `cookies.test.node.ts`.
- [ ] Unconfirmed notice:
  - `lib/entry.test.node.ts`: in `admin` mode, `/?signed_out=unconfirmed`
    redirects to `/admin/sign-in?signed_out=unconfirmed`;
  - **new** `routes/$lng/_admin/admin/sign-in.page.test.tsx`: the page shows
    the notice for that parameter;
  - **new** `lib/session/signed-out-notice.test.tsx`, and a gradebook jsdom
    test of the `_public` layout: the learner home shows it.

  Together these follow the admin-only path end to end. The session HTTP suite
  boots only in `all-in-one` mode, so it covers the learner side: an
  unconfirmed sign-out's response redirects to `/?signed_out=unconfirmed`.
- [ ] Session HTTP fixtures (`apps/gradebook/src/session-http/`):
  `principal.session.ts` (`:63-82`, `:139-152`) builds a static admin expected
  principal and mints its cookie separately. Once admin principals require a
  `sessionId`, those cases return `changed` before their handlers run.
  `harness.ts` `adminToken` returns its `sid`, and the cases build the expected
  principal from it. Add two cases: the matching session id passes, and a
  second session for the same admin is `changed` (409). Check `pages.session.ts`
  and `lti-platforms.session.ts`, which also mint admin tokens, for the same
  pattern.
- [ ] Session HTTP, `revocation.session.ts`:
  - switch the sign-out case to the real sign-out server function;
  - with `SameSite=None; Secure` session cookies configured for the run, the
    sign-out `Set-Cookie` deletions carry the same attributes;
  - an admin sign-in with an existing admin refresh cookie ends the earlier
    session.

**Checks:** host `test`, gradebook `test`, `pnpm test:session`, then
`pnpm run ci`.

## Phase 10 — Public Entry Point

Proposed commit: `feat(core)!: removed the learner and admin verifiers from core/tokens`

- [ ] `packages/core/src/public/tokens.ts`: keep only `agent` in
  `createTokenVerifierRegistry`. Remove the `AccessTokenVerificationResult` and
  `AdminAccessTokenVerificationResult` re-exports (Finding 18). Keep
  `jwtVerifierConfigSchema`, which `public/env.ts` uses.
- [ ] `packages/host-tanstack-start/src/lib/core/instance.ts` and
  `src/core-adapter.ts`: `TokenVerifiers` now has only `agent`. Nothing else in
  the host calls the removed verifiers after Phase 6.
- [ ] Grep `apps/`, `fixtures/host-minimal/src` and `docs/` for the removed
  names.

**Tests:** `lib/core/instance.test.node.ts` against the reduced type.

**Checks:** `pnpm build`, `pnpm check:packages` (publint and
arethetypeswrong over the changed exports), then `pnpm run ci`.

## Phase 11 — Documentation and Release

Proposed commit: `docs: documented revocable sessions`, then the changeset as
`chore: added the revocable sessions changeset`.

Follow `.agents/skills/writing-docs/SKILL.md` for every document.

- [ ] `docs/12-authn-authz.md`: sessions, rotation, revocation, the boundary
  table (`:198-202` documents today's unmarked 401), principals (`:210-211`),
  the verifier list (`:78-82`), and removing the agent refresh-token text
  (`:308`, `:587`).
- [ ] `docs/11-data-model.md`: the two tables, the enums, `session_version`,
  `agent_auth_codes.session_version`, and removing `agent_refresh_tokens`
  (`:374`, `:507`).
- [ ] `docs/10-core-composition.md:453-457`: the verifier registry now holds
  only the agent verifier.
- [ ] `docs/15-agent.md`: `sv`, the code version check, and the honest note
  that sign-out doesn't stop open activity tabs.
- [ ] `docs/21-security-and-privacy.md`: revocation, absolute lifetimes, the
  token-claims personal-data table, and the honest notes.
- [ ] `docs/19-deployment.md`: a Sessions subsection with the five variables,
  and the upgrade sequence: stop every instance, `modulus db upgrade`, start
  the new release, and everyone signs in or relaunches once (Findings 1 and
  19).
- [ ] **New** `.changeset/<name>.md`: a minor bump for the lockstep set. It
  names the breaking changes: `@modulus-learning/core/tokens` loses the
  learner and admin verifiers and their result types;
  `@modulus-learning/host-tanstack-start/core-adapter`'s `TokenVerifiers` type
  shrinks; `UserAuth` and `AgentAuth` take a new required argument; every
  existing session and agent token stops working at the upgrade. It also says
  that hosts other than the reference host should render the new exported
  signed-out notice on their `/` page (Phase 9).
- [ ] Open the pull request against `develop` with the `github-pr` skill.

**Checks:** `pnpm run ci`.

## Verification

Before the pull request leaves draft:

- [ ] `pnpm run ci` passes.
- [ ] `pnpm -F @modulus-learning/core schema:manifest:check` passes.
- [ ] `pnpm -F @modulus-learning/core schema:baseline` leaves no diff in
  `baseline.sql`.
- [ ] `bash scripts/check-release-sql.sh <previous release tag>` passes.
- [ ] `pnpm test:packed` passes with `FIXTURE_DATABASE_URL` set to a fresh,
  empty `_test` database. Run it after the other gates, never at the same time
  (`RELEASE-INSTRUCTIONS.md`).
- [ ] Manual check on `pnpm dev` over HTTPS:
  - sign in, sign out, and confirm that a copied refresh cookie is refused;
  - change a password in one browser and see the other browser's next request
    refused;
  - open an activity, change the password, and see the activity tab stop
    writing within about 60 seconds.
- [ ] Optional, on staging: sign out inside a real Canvas iframe and confirm
  the cookies are gone (the spec's Honest Notes).

## Acceptance-Criteria Traceability

| Spec Outcome | Phase | Proved by |
|---|---|---|
| 1. A session row per sign-in, separate tables | 1, 3 | `issuance.test.ts` (both domains) |
| 2. Rotation by generation, replay ends, learner grace | 2, 3 | `decide-refresh.test.node.ts`, `refresh.test.ts` |
| 3. Access verification reads the session | 2, 6 | `check-access.test.ts`, `state.test.node.ts`, `revocation.session.ts` |
| 4. Sign-out ends the session first | 2, 9 | `revoke.test.ts`, `password-sign-in.server.test.node.ts`, `revocation.session.ts` |
| 5. Account-wide revocation in the same transaction | 4 | `revocation-callers.test.ts` |
| 6. Absolute lifetimes, configurable | 1, 2, 3 | `config.test.node.ts`, `issuance.test.ts` |
| 7. Agent tokens carry `sv` | 7 | `session-version.test.ts`, `agent.session.ts` |
| 8. Relaunch for framed and LTI users; outages retry | 6, 8 | `recovery.test.node.ts`, the outage tests, `revocation.session.ts` (framed revoked session; top-level expired LTI session up to the renewal outcome), `session-bootstrap.test.tsx` (that outcome rendered as relaunch) |
| Contract 1 (lock order) | 2 | `issue.test.ts` two-account replacement, `refresh.test.ts` revocation race |
| Contract 2 (revalidation) | 2, 3 | sign-in overlapping a password change; the LTI-unlink race |
| Contract 3 (no token from an uncommitted transaction) | 2 | the rollback case |
| Contract 4 (one live branch) | 2 | the concurrent and lost-response cases |
| Contract 5 (outages aren't sign-outs) | 2, 6 | `check-access.test.ts` database error, Phase 6 outage tests |
| Contract 6 (only marked responses carry meaning) | 6 | `replay.test.node.ts` unmarked 401 |
| Contract 7 (personal data) | 2, 3 | event helpers carry ids only; the Token Claims table in the docs |

## Open Questions

1. **Delete `requireSession`?** It has no production callers (Finding 12). The
   plan updates it as the spec says. Deleting it and its test would be smaller.
   Either is fine, and the decision doesn't affect any other phase.

## Out of Scope

Everything the spec defers stays deferred: sign-out reaching open activity
tabs, the "same-user launch continues the session" design, trimming the admin
token's `user` object, dropping the `remember_me` columns, an `onEvent` hook
and alerting, failed-sign-in throttling, and how the agent presents
`access_denied`. So do a JOSE-header `typ` (Finding 7), the existing
personal-data warnings in the sign-in services that predate this work
(`password-sign-in.ts:39-45` and the admin equivalent log `email`), and a
login record for admin sign-in.

Review of the pull request turned up three more, recorded in the spec's
Honest Notes: re-authentication before linking a provider, and the race
between a link and a revocation (GitHub issue #19); binding an account link to
the session that started it (GitHub issue #20); and a retry notice when
public-page renewal hits an outage.

## Where to go next

- [Revocable Sessions](./2026-12-11-revocable-sessions-spec.md): the
  specification this plan implements.
- [Session Management Review](./2026-10-30-session-management-review-analysis.md):
  the analysis behind it.
- [Admin LTI Identity Unlink Plan](./2026-11-10-admin-lti-identity-unlink-plan.md):
  the unlink that Phase 4 extends.
- [Data Model](../docs/11-data-model.md#migrations--seeds): how Drizzle
  migrations, release scripts and the baseline relate.
