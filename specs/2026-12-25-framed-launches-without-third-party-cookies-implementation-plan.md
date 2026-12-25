# Framed Launches Without Third-Party Cookies: Implementation Plan

Date: 2026-12-25
Status: Draft for review. No phase has started.
Related:

- [`2026-12-17-framed-launches-without-third-party-cookies-spec.md`](./2026-12-17-framed-launches-without-third-party-cookies-spec.md):
  the specification ("the spec"). It is the source of every contract below, and
  its Settled Decisions are not reopened here.
- [`2026-12-11-revocable-sessions-spec.md`](./2026-12-11-revocable-sessions-spec.md):
  the session rules that the deep-link grant and the continue step rely on.
- [`2026-12-11-host-route-manifest-and-check-spec.md`](./2026-12-11-host-route-manifest-and-check-spec.md):
  how downstream installations learn about new route files.

This plan turns the spec's Delivery section into six ordered phases on one
branch. Each phase lists its files, changes, tests, and the checks that must
pass before the next one starts. Paths were checked against `develop` at
`41a5ae6`. Paths marked **new** do not exist yet. The plan does not authorise a
release, a publish, or a deployment.

## Background

When Canvas opens Modulus inside an iframe, the browser treats Modulus's cookies
as third-party cookies, because the page around the iframe belongs to another
site. Browsers increasingly block those. Three things then break: the check that
the browser finishing a login is the one that started it, the learner's session,
and the instructor's deep-linking form, which Canvas always shows in an iframe.

The work adds four remedies, in this order:

| Remedy | What it does | Phase |
| --- | --- | --- |
| Partitioned cookies | Asks the browser to keep a separate Modulus cookie jar for use inside Canvas. Several browsers allow this while blocking ordinary third-party cookies. | 2 |
| Login record and platform storage | Proves which browser started a login by a secret. When the cookie is blocked, Canvas's own page holds the secret for Modulus. | 3, 4 |
| Deep-link grant | Lets the deep-linking form work with no cookies at all, using a credential held in the page. | 5 |
| Framed-launch fallback | When the session cannot be kept in the iframe, shows an "Open in a new tab" button. | 6 |

Phase 1 comes first because none of this can be seen locally unless Canvas and
Modulus run on unrelated domains, and the agent currently refuses such a setup.

Four terms recur below:

- **Bridge page**: a small Modulus page whose script exchanges messages with
  Canvas, then moves on. There is one at login and one at launch.
- **Continuation**: the shared second half of a launch, which has core verify
  it, sets the session cookies, and picks the destination.
- **Continue step**: an extra redirect to Modulus after a framed launch, to see
  whether the browser returned the session cookie just set.
- **Handoff**: the short-lived signed token that carries the launch's details to
  the continue step.

## Outcome

The work is complete when every item in the spec's Outcome holds, and:

1. two Drizzle migrations, two dated release scripts, a regenerated baseline,
   and a regenerated manifest deliver the schema change;
2. `pnpm run ci` and `pnpm test:packed` pass;
3. every cell of the [browser matrix](#browser-results) has a recorded result
   that matches the spec's expectation, or a written decision about why not; and
4. the documentation describes the new behaviour, and the open questions it
   settles are closed.

## Findings From the Code

### Where the Spec Is Incomplete

These do not change the design. Each is a detail the spec does not mention that
would cause a bug, a failing test, or a surprise during the work.

1. **Nothing uses `SESSION_SECRET` today.** The host requires the variable
   (`packages/host-tanstack-start/src/config/index.ts:140`) but never reads it.
   Phase 6 signs the handoff with it, so its strength and its consistency
   matter for the first time. An empty value fails in `jose`; a one-character
   value is accepted. All instances that serve learners must also share one
   value, or a handoff signed by one is rejected by another. See Decision 5.

2. **An existing test will break when `pending_deep_links` gains `session_id`.**
   `revocable-sessions-script.test.ts` rewinds the schema with
   `DROP TABLE IF EXISTS "user_sessions"`. The new foreign key makes PostgreSQL
   refuse that. The rewind must drop the new column first (Phase 5).

3. **A malformed launch id would look like an outage.** `pending_deep_links.id`
   is a `uuid` column, but the current input schema accepts any string. A
   non-UUID makes the query fail as `ERR_DATABASE`, which the new endpoints
   report as `503`. The grant lookup must reject a non-UUID as an unusable grant
   before it queries. The activity-code id has the same problem and gets a
   `400`.

4. **A signing failure would look like an outage.** `signPlatformMessage`
   (`packages/core/src/lib/lti-keystore.ts:63`) throws `jose` errors unwrapped.
   Inside the new transaction, `withSessionTransaction` would relabel one as
   `ERR_DATABASE`, giving a `503`. It must be wrapped as a signing error first.

5. **Looking up a missing Canvas frame can throw.** Across origins,
   `window.parent.frames[name]` throws a `SecurityError` when no frame has that
   name; it does not return `undefined`. An uncaught error would leave the user
   on a blank bridge page. The script must catch it. `jsdom` does not reproduce
   this, so its test must simulate the throw.

6. **The deep-linking page shares its history with the router.** TanStack Router
   patches `window.history.replaceState` and keeps its own keys in
   `history.state`. Removing the grant from the address bar must pass the
   existing `history.state` through, not `null`.

7. **Requests without `Sec-Fetch-Dest` now count as possibly framed.** The HTTP
   session suite sends no such header, so its launch tests would start landing
   on the continue step. Existing cases that mean "a normal top-level launch"
   must send `Sec-Fetch-Dest: document`.

8. **Configuration sections can throw when read.** In `admin` mode, reading
   `cookies.userSession` throws on purpose (`unservedSection`). The new
   cross-check between the two learner cookies must run only in modes that serve
   learners.

9. **The configuration module has no logger.** The spec says validation logs the
   `SameSite` warning. The warning belongs in `createModulusFetch`
   (`packages/host-tanstack-start/src/server/entry.ts`), beside the existing
   startup warnings.

10. **The activity-code list hides failures.** `listActivityCodesFn` returns an
    empty list when core fails, so the instructor reads "You don't have any
    activity codes yet" during an outage. The replacement endpoint reports the
    failure.

11. **`set -e` is off where the publish guard runs.** The packing block in
    `publish-packages.sh` is followed by `|| die`, which disables `set -e` inside
    it. The call to the shared check needs its own `|| exit 1`, or a failure
    would be ignored.

12. **A dot in a route filename is a path separator.** The host file for
    `/routes/lti/bridge.js` must be named `bridge[.]js.ts`. No route here uses
    that escape yet.

### Where the Spec Is Confirmed

- The state cookie's path, `/routes/lti/launch`, already covers the new
  `/complete` and `/continue` paths below it.
- URL fragments survive the host's redirect rewriting
  (`relativeSameOriginRedirect` keeps `target.hash`), so the grant reaches the
  page.
- Activity registration already runs inside a transaction when activity codes
  are edited. Its insert uses `ON CONFLICT DO NOTHING`, so a concurrent insert
  does not abort the transaction.
- The access log and the nginx log both omit query strings, so the handoff is
  not recorded.
- `UserSessionStore.readForAccess`, `getAbilities` and `isSessionLive` provide
  everything needed to turn a grant into a `UserAuth`.

## Decisions This Plan Makes

1. **One branch and one pull request.** The spec's Delivery section describes six
   pull requests. The work has one developer, so it uses one branch,
   `feat/framed-launches`, with the phases kept separate as commits. The branch
   is releasable at the end of every phase and can merge early if needed. Phase 1
   updates that sentence in the spec.

2. **The bridge script is a string constant.** The host package is compiled file
   by file and has no browser bundle. The script is therefore plain JavaScript
   in one exported string, and the `jsdom` tests run that exact string, so they
   test what is served. The cost is that Biome and TypeScript do not check
   inside it, so it stays small.

3. **The script applies the pages' styling.** The spec's policy forbids inline
   styles, and the built stylesheet has a hashed name that a server route does
   not know. Setting `element.style` properties from script is allowed by that
   policy. It covers a few properties: font, spacing, width, and the button.

4. **New error codes.** `ERR_LTI_LOGIN_STATE` is a login record that cannot be
   claimed, and maps to `session_expired`. `ERR_DEEP_LINK_GRANT` is an unusable
   grant, and maps to `401`.

5. **`SESSION_SECRET` must be at least 32 characters.** That is the key length
   HS256 calls for, and `modulus keys generate` already produces 44 characters.
   Validation rejects a shorter value at startup. Agreed on 2026-12-25. An
   installation that set a shorter value by hand will not start until it is
   changed, so the changeset and `docs/20-upgrading.md` say so. Nothing uses the
   value today, so changing it signs nobody out.
   It takes effect in Phase 6, with the first use.

6. **What counts as an outage.** While a grant is being resolved, any failure
   except an unusable grant is an outage (`503`), which matches how the host
   treats failed session checks. After that, only `ERR_DATABASE` is.

7. **The archive check scans every package.** The agent's log string has no
   reason to appear in any published package. Scanning them all needs no
   special case, and lets the release-script tests use their existing fixture.

8. **Browser results are recorded in this document.** The
   [Browser Results](#browser-results) tables are filled in during the
   checkpoints, so later readers can see what was tested. They name browsers and
   versions only. The repository is public, so no hostnames, client ids, or
   account details go in them.

## Execution Rules

- Work on `feat/framed-launches`, branched from `develop`. Open one pull request
  against `develop` after Phase 6.
- Complete the phases in order. Do not start a phase until the previous phase's
  gate has passed, including its browser checkpoint where it has one.
- The commits listed for each phase are a suggested split. Each commit includes
  its own tests and passes `pnpm typecheck` and `pnpm test`.
- Commit messages follow the repository convention: lowercase, past tense, no
  trailers.
- **Every phase ends with `pnpm run ci` passing.** It needs the local
  `modulus_test` database.
- Once Phase 3's migration has run, `modulus_test` no longer matches `develop`.
  Recreate it before running another branch's tests against it.
- Tests are `*.test.node.ts` for Node, `*.test.ts(x)` for `jsdom` in the host and
  gradebook, and `tests/*.test.ts` for core's database suite.
- Each phase updates the documents that describe what it changes.

## Dependency Map

| Phase | Depends on | Ends with a browser checkpoint |
| --- | --- | --- |
| 1. Cross-site development setup | — | Yes: A |
| 2. Partitioned cookies | 1 | Yes: B |
| 3. The login record | 2 | No |
| 4. Platform storage | 3 | Yes: C |
| 5. The deep-link grant | 4 | Yes: D |
| 6. The framed-launch fallback | 4, 5 | Yes: E, the full matrix |

Phase 5 could precede Phase 4 in code. It follows because deep linking in a
browser that blocks the state cookie needs platform storage to get as far as the
form.

---

## Phase 1: Cross-Site Development Setup

**Goal.** Make the problem reproducible locally. The agent checks each Modulus
server against a public registry and refuses unknown ones, so a local Modulus on
a new domain never gets as far as authenticating. A development build of the
agent skips that check, and the package checks ensure such a build can never be
published.

**Suggested commits**

- `feat(agent): skipped the issuer registry check in development builds`
- `ci: refused packages that contain the agent's development bypass`
- `docs: described the cross-site development setup`

**1.1 The agent** (`apps/agent`)

- [ ] **New** `src/build-constants.d.ts`: declare
  `__MODULUS_AGENT_SKIP_ISSUER_CHECK__` as a boolean.
- [ ] `rolldown.config.js`: set the constant through `transform.define` on all
  three builds, from `process.env.ROLLDOWN_WATCH === 'true'`.
- [ ] `src/core/auth.ts`, `validateIssuer`: add the spec's branch before the
  registry fetch. All three callers go through this function.
- [ ] `vitest.config.ts`: define the constant as `false`.

**1.2 The package guard**

- [ ] **New** `scripts/check-dev-build.sh <archive.tgz>`: extract the archive to
  a temporary directory, search `.js` and `.mjs` files under `dist/` for
  `without registry check`, and fail if it is found. Source maps are not
  searched, because they contain the original source even in a production build.
- [ ] `scripts/check-packages.sh`: call it for each archive. Also replace the
  `tar … | grep -qE` check at line 46 with the read-once form that
  `publish-packages.sh` uses, since the piped form can miss a match.
- [ ] `publish-packages.sh`: call it beside the other guards, with `|| exit 1`
  (Finding 11).

**1.3 Tests** (`scripts/release-safety.test.mjs`)

- [ ] The string in a `.js` file stops the publish. So does one in a `.mjs` file.
- [ ] The string only in a `.js.map` file does not.
- [ ] The match is found in a large package, using the existing
  `MOCK_PACK_FILES` case.

**1.4 Documentation**

- [ ] `AGENTS.md` (Running locally), `docs/22-testing.md`, `docs/15-agent.md`:
  Canvas and Modulus need hostnames on different registrable domains, and the
  activity page must load the workspace's development build of the agent.
- [ ] The spec's Delivery section: one pull request, in phases (Decision 1).

**Gate**

- [ ] `pnpm run ci` passes.
- [ ] After `pnpm -F @modulus-learning/agent build`, no `.js` or `.mjs` file in
  `apps/agent/dist` contains the string. After `dev`, the string is present.

### Browser Checkpoint A

**Purpose:** confirm the setup reproduces the original problem. Without this,
later results mean nothing.

Setup: Canvas and Modulus served over HTTPS from different registrable domains.
Two subdomains of one domain are not enough. The activity page loads the agent
from this workspace.

| Check | Expected |
| --- | --- |
| Open a framed activity in Chrome with default settings | The agent gets past the issuer check and authenticates |
| Open the same activity in Chrome Incognito | The launch fails with "Launch Incomplete", which is the problem being fixed |

If Incognito succeeds, the two sites are probably still same-site. Fix the setup
before continuing.

---

## Phase 2: Partitioned Cookies

**Goal.** Mark the learner cookies and the login state cookie as `Partitioned`,
so that browsers offering a per-site cookie jar keep them inside Canvas.

**Suggested commits**

- `feat(host): added a partitioned setting for the learner cookies`
- `feat(lti): partitioned the login state cookie`
- `docs: described partitioned learner cookies`

**2.1 Cookie helpers**
(`packages/host-tanstack-start/src/lib/session/cookies.ts`)

- [ ] `CookieSettings` and `CookieWrite['options']` gain `partitioned`, and
  `optionsFor` passes it through. Deletions use the same function, so they match
  the write. That is required: a browser only deletes a partitioned cookie when
  the deletion is partitioned too.
- [ ] The callers need no change: `password-sign-in.server.ts`,
  `oauth-callback.server.ts`, both `renew.server.ts` files, and
  `launch.server.ts` all use these helpers.

**2.2 Configuration** (`src/config/index.ts`)

- [ ] Read `USER_COOKIES_PARTITIONED` and set `partitioned` on both learner
  cookies. When unset, it is true only if both cookies are `Secure`.
- [ ] Reject `true` unless both are `Secure`. Run this only in modes that serve
  learners (Finding 8).
- [ ] Admin and flash cookies are always unpartitioned.
- [ ] `src/server/entry.ts`: log a startup warning when a learner cookie is not
  `SameSite=None` (Finding 9), in modes that serve learners.
- [ ] Both `.env.example` files: learner cookies become `SameSite=none` and
  `Secure`, with a comment giving the reason, plus the new variable. Chrome and
  Firefox accept `Secure` cookies on `http://localhost`; Safari does not, and
  the comment says so.

**2.3 The state cookie** (`src/modules/lti/handlers/`)

- [ ] `login.server.ts` writes it, and `launch.server.ts` deletes it, with
  `partitioned: true`. Its value does not change until Phase 3.

**2.4 Tests**

- [ ] `cookies.test.node.ts`: the attribute on writes and deletions, and its
  absence for admin and flash cookies.
- [ ] `config/index.test.node.ts` and `mode.test.node.ts`: the derived default,
  the rejection, and an `admin` instance that starts without learner settings.
- [ ] A test for the warning, with and without `SameSite=None`.
- [ ] `login.server.test.node.ts`, `launch.server.test.node.ts`, and
  `lti.session.ts`: the attribute on the real `Set-Cookie` headers.

**2.5 Documentation**

- [ ] `docs/12-authn-authz.md` and `docs/21-security-and-privacy.md`: issue #10
  is decided, and a framed session is separate from a direct visit.
- [ ] `docs/19-deployment.md`: the variable and the warning.

**Gate**

- [ ] `pnpm run ci` passes.

### Browser Checkpoint B

**Purpose:** learn which browsers this fixes alone, and answer three questions
about Canvas before the code that depends on them is written.

Clear Modulus cookies in each browser first. A browser can hold an old
unpartitioned cookie and a new partitioned one under the same name.

| Check | Expected |
| --- | --- |
| Framed activity in Chrome Incognito, and in Chrome with third-party cookies blocked | Works, and the agent authenticates |
| Framed activity in Chrome, Firefox, and Brave with default settings | Still works |
| Framed activity in Safari on macOS and iOS | Unknown. Record the result |
| Framed activity in Firefox with `network.cookie.cookieBehavior=1` | Probably fails until Phases 4 and 6. Record the result |
| Launch in a new tab, in every browser | Works as before |

Questions about Canvas:

| Question | How to find out |
| --- | --- |
| Does this Canvas send `lti_storage_target`? | In the Network panel, look at the form data posted to `/routes/lti/login` and `/routes/lti/launch`. Record whether each has it, and its value |
| Which origin answers storage messages? | In the console, with the Modulus frame selected, add a `message` listener. Then post `{subject: 'lti.put_data', key: 'test', value: 'test', message_id: '1'}` to `parent.frames[<value>]` and note `event.origin` |
| Does that origin match the registration? | Compare it with the origin of the platform's `authorization_endpoint` in the Modulus admin pages |

How the results affect the plan:

- **Chrome still fails with third-party cookies blocked.** Stop and find out why.
  The issue #10 spike predicts success, so a failure suggests a mistake in this
  phase.
- **The session works but the agent reports `storage_unavailable`.** Stop and
  revisit the spec before Phase 6. The fallback tests only Modulus's session, so
  it would send the learner on to an activity that cannot authenticate.
- **Canvas does not send `lti_storage_target`.** Phase 4 can still be built and
  tested automatically, but Checkpoint C needs a Canvas that sends it.
- **The origins differ.** Correct the registration. If it is already right, the
  spec's rule for choosing the origin needs to change before Phase 4.

---

## Phase 3: The Login Record

**Goal.** Give every login one database row and one secret. The state cookie
carries the secret, not the platform's address, and the row ties together the
state, the secret, and the nonce. Users see no difference. Phase 4 needs this
because a secret can be carried by something other than a cookie.

**Suggested commits**

- `feat(core): added login records in place of lti nonces`
- `feat(lti): carried a login secret in the state cookie`

The two must be released together, since the host and core change one contract.
If the first cannot pass `pnpm typecheck` alone, combine them.

**3.1 Schema** (`packages/core/src/database/`)

- [ ] **New** `schema/source/lti/lti-login-states.ts` with the spec's columns.
  Delete `lti-nonces.ts` and update the schema index.
- [ ] `pnpm -F @modulus-learning/core drizzle:generate`, for migration `0018_…`.
- [ ] **New** `sql/<date>-NNN-migrate-lti-login-states.sql`: create the table if
  missing and drop `lti_nonces` if present, in one transaction and safe to
  re-run. Its header names the Drizzle migration and says it is incompatible with
  the previous application version.
- [ ] Regenerate with `schema:baseline` and `schema:manifest`, and review both.

**3.2 Core** (`packages/core/src/modules/app/lti/`)

- [ ] `errors.ts`: add `ERR_LTI_LOGIN_STATE` at `warn`.
- [ ] `repository/index.ts`: replace `insertNonce`, `claimNonce` and
  `pruneExpiredNonces` with `insertLoginState`, `claimLoginState` and
  `pruneExpiredLoginStates`. The claim is one `UPDATE … RETURNING`, matching
  `state`, `secret_hash`, an empty `used_at`, and a future `expires_at`. Only the
  hash is ever passed to a query.
- [ ] `services/login.ts`: create the secret, store its hash, and return the
  secret. Update `initLoginResponseSchema`; `stateValue` becomes `secret`.
- [ ] `services/launch.ts`: `launchRequestSchema` becomes
  `{ id_token, state, secret }`. Claim the record first, verify the token against
  the record's issuer, then require the nonces to match. A failed claim raises
  the new error; a nonce mismatch stays `ERR_INVALID_LAUNCH`. The claim is not in
  a transaction with the rest: a bad token is meant to use the record up.
- [ ] `workers/housekeeping.ts`: prune the new table by `expires_at`, and remove
  `NONCE_MAX_AGE_MS`.
- [ ] `packages/lti/src/login.ts` has a second copy of the login schemas. Keep it
  consistent.

**3.3 Host** (`packages/host-tanstack-start/src/modules/lti/`)

- [ ] `handlers/login.server.ts`: the cookie holds the secret and lasts 300
  seconds.
- [ ] `handlers/launch.server.ts`: pass the state and the cookie's secret to
  core.
- [ ] `error-slug.ts`: map the new code to `session_expired` and widen the
  return type of `errorSlugFor`, which excludes that slug today.

**3.4 Tests**

- [ ] `login.test.node.ts`: one record per login; the secret is not in the
  redirect URL.
- [ ] `launch.test.node.ts`: a token from another login is refused; a wrong
  secret is refused; the claim happens before verification.
- [ ] **New** `services/tests/login-state.test.ts` (database): success, unknown
  state, expired, used, a wrong secret that leaves the record usable, and two
  concurrent claims with one winner.
- [ ] A failed insert and a failed claim do not log the secret. Capture the log
  output, as `deep-link.test.node.ts` does.
- [ ] **New** test for the release script beside `revocable-sessions-script.test.ts`:
  rewind, run, compare the table with the migrated schema, and re-run.
- [ ] Update the existing launch callers: `launch-characterisation.test.node.ts`
  (20 calls), `launch.test.node.ts` (18), `issuance.test.ts`,
  `activity-identity.test.ts`, and the stub in `housekeeping-sessions.test.ts`. A
  small shared helper that inserts a record and returns its secret keeps this
  readable.
- [ ] `lti.session.ts`: the cookie holds a secret and not the issuer,
  `max-age=300`, and a replayed launch gives exactly `session_expired`.

**3.5 Documentation**

- [ ] `docs/11-data-model.md`: the new table and the migration range.
- [ ] `docs/13-lti.md`: Flows 1 and 2.
- [ ] `docs/20-upgrading.md`: launches are briefly interrupted during the
  upgrade.

**Gate**

- [ ] `pnpm run ci` passes.
- [ ] `schema:manifest:check` passes, and `schema:baseline` leaves no diff.
- [ ] `bash scripts/check-release-sql.sh v0.14.1` passes (use the latest release
  tag at the time).

No browser checkpoint: this phase should change nothing visible, and Checkpoint C
repeats the ordinary launches.

---

## Phase 4: Platform Storage

**Goal.** When the browser blocks the state cookie, let Canvas hold the login
secret. Two small Modulus pages do this. The first gives the secret to Canvas on
the way out, and the second asks for it back when the launch arrives.

**Suggested commits**

- `feat(core): returned the platform storage origin for lti logins`
- `feat(lti): added the bridge pages and script`
- `feat(lti): completed launches through platform storage`
- `docs: described platform storage`

**4.1 Core**

- [ ] `initLoginRequestSchema` accepts an optional `lti_storage_target`. When it
  is present, `handleLogin` also returns the origin of the platform's
  `authorization_endpoint`.
- [ ] Add the command `resolveStorageTarget({ state })`: the origin for a live
  record, otherwise nothing. It neither claims the record nor returns a secret.

**4.2 Shared page support** (`packages/host-tanstack-start/src/modules/lti/`)

- [ ] **New** `bridge/data-block.ts`: writes JSON into a
  `<script type="application/json">` element with every `<` escaped as `\u003c`.
  It is the only way a request value enters one of these pages.
- [ ] **New** `bridge/page.server.ts`: builds the HTML and sets the spec's
  policy, `Cache-Control: no-store`, and the content type.
- [ ] **New** `bridge/script.ts`: the script, as one string (Decision 2). It
  reads the data block and runs the named action: `store`, `retrieve`, or, from
  Phase 6, `fallback`. It must:
  - catch errors from the frame lookup (Finding 5);
  - accept a reply only when both origin and `message_id` match, and ignore its
    subject;
  - continue after two seconds without a reply.
- [ ] `lib/csp-policy.ts`: `isFramedPath` also matches exactly
  `/routes/lti/login` and `/routes/lti/launch`. The continue path is added in
  Phase 6.
- [ ] Configuration: `LTI_PLATFORM_STORAGE`, `enabled` or `disabled`, default
  `enabled`. Add it to both `.env.example` files.

**4.3 Login and launch**

- [ ] `login.server.ts`: always set the cookie. Return the login bridge only when
  Canvas offered storage, the setting is on, and `Sec-Fetch-Dest` is `iframe` or
  missing. Otherwise redirect as today.
- [ ] **New** `handlers/launch-continuation.server.ts`: move everything after the
  cookie is read out of `launch.server.ts`. Both launch paths call it. It returns
  a destination and does not build a response. Destinations on Modulus stay
  relative, because behind the proxy the server sees the wrong scheme.
- [ ] `launch.server.ts`: implement the spec's three-row table.
- [ ] **New** `handlers/complete.server.ts`: refuse a request whose `Origin` is
  not the configured public origin, or whose `Sec-Fetch-Site` is present and not
  `same-origin`. Then call the continuation and answer with `{ location }`. The
  body includes `framed`, which nothing uses until Phase 6.
- [ ] `Cache-Control: no-store` on every response from these routes, including
  redirects and errors.

**4.4 Routes**

- [ ] **New** package modules under `src/server-routes/lti/`: `bridge[.]js.ts`
  and `launch/complete.ts`.
- [ ] **New** gradebook route files `routes/routes/lti/bridge[.]js.ts`
  (Finding 12) and `routes/routes/lti/launch/complete.ts`. Adding a `launch/`
  directory beside `launch.ts` makes the router nest them, so confirm that both
  URLs still answer.
- [ ] Confirm `bridge.js` is served by `pnpm dev` as well as by the built server.
  Vite handles `.js` requests first in development.

**4.5 Tests**

- [ ] Data block: `</script>`, `<!--`, and quotes stay inside the block and parse
  back unchanged.
- [ ] Script (`jsdom`): every case in the spec's list, plus a frame lookup that
  throws.
- [ ] Login: redirect or bridge for each condition; the cookie in every case; no
  inline script; the required headers.
- [ ] Launch: all three rows of the table, and storage switched off.
- [ ] Completion: a foreign `Origin`, a wrong secret with no cookies set, and the
  same destination as the cookie path for each launch type and interstitial mode.
- [ ] Core: `resolveStorageTarget` for live, expired, used, and unknown records.
- [ ] `lti.session.ts`: a whole launch with no cookies. The test reads the secret
  from the login page and posts it to the completion endpoint. `no-store` is
  asserted throughout.
- [ ] `csp.session.ts`: with CSP on, the bridge pages send their own policy and
  no `frame-ancestors`. CSP is off in the current deployments, so only this test
  would catch a regression.

**4.6 Documentation**

- [ ] `docs/13-lti.md`: both bridge pages, and the case still not covered, where
  the cookie is blocked and Canvas offers no storage.
- [ ] `docs/19-deployment.md`: the setting and the exempt paths.
- [ ] `docs/21-security-and-privacy.md`: what the page and Canvas each hold.

**Gate**

- [ ] `pnpm run ci` passes.

### Browser Checkpoint C

**Purpose:** confirm real Canvas stores and returns the secret. Its documentation
is inconsistent, so the automated tests only prove the script handles the replies
it is expected to get.

Use a browser that blocked the state cookie at Checkpoint B. If none did, block
all cookies for the Modulus site in Chrome's settings, which forces this path.

| Check | Expected |
| --- | --- |
| Framed launch with the state cookie blocked | The launch passes both bridge pages and does not show "Launch Incomplete" |
| The Network panel during that launch | `launch/complete` returns `200` with a destination other than the error page |
| The two bridge pages | Each passes in well under two seconds. A two-second pause means no reply was accepted |
| The same launch with `LTI_PLATFORM_STORAGE=disabled` | "Launch Incomplete" |
| Framed and new-tab launches in default Chrome and Firefox | Work as before |

The session itself may still be lost after the launch completes. That is expected
until Phase 6. This checkpoint covers only the login check.

If no reply is accepted, compare the reply's origin and `message_id` with what
the script expects. If Canvas answers in a way the spec does not allow, update
the spec before changing the script.

---

## Phase 5: The Deep-Link Grant

**Goal.** Make the instructor's deep-linking form work with no cookies. The
launch gives the page a one-time credential, the grant, and the page sends it
with each request. It works only for that launch, for up to an hour, and ends when
the session behind it ends.

**Suggested commits**

- `feat(core): added deep-link grants`
- `feat(lti): authenticated the deep-link picker with its grant`
- `docs: described the deep-link grant`

**5.1 Schema**

- [ ] `pending-deep-links.ts`: add `grant_hash`, `session_id`, and
  `completed_at`, all nullable.
- [ ] Migration `0019_…`, **new** `sql/<date>-NNN-migrate-deep-link-grants.sql`,
  and a regenerated baseline and manifest. This is a separate script from
  Phase 3's.
- [ ] `revocable-sessions-script.test.ts`: drop `pending_deep_links.session_id`
  at the start of the rewind (Finding 2).

**5.2 Core** (`packages/core/src/modules/app/lti/`)

- [ ] `errors.ts`: add `ERR_DEEP_LINK_GRANT` at `warn`.
- [ ] `services/launch.ts`: `issue()` also returns the session id, which
  `sessionIssuer.issue` already provides. `handleDeepLinkLaunch` creates the
  grant, stores its hash and the session id, and returns the grant.
- [ ] `services/deep-link.ts`, new method `resolveDeepLinkGrant({ launch_id, grant })`:
  - treat a non-UUID launch id as an unusable grant (Finding 3);
  - compare hashes in constant time;
  - require an unexpired, uncompleted row whose session is live according to
    `isSessionLive`;
  - return a `UserAuth` built from the account's current abilities and session
    version;
  - log only the launch id on failure.
- [ ] `services/deep-link.ts`, `handleDeepLink`: keep the read-only checks first,
  then run one transaction that claims the row, registers the activity, adds it
  to the code, and signs. A claim that matches no row raises
  `ERR_DEEP_LINK_GRANT`. So do a missing and an expired pending launch, which
  raise `ERR_DEEP_LINKING` today.
- [ ] Reuse `withSessionTransaction`, giving it a neutral name or message since
  this is not a session operation. Wrap signing failures as a signing error
  before they reach it (Finding 4).
- [ ] `commands.ts`: expose the new command. The service gains the transaction
  manager and the session store as dependencies; update `test-support/pg.ts`,
  which builds it by hand.

**5.3 Host endpoints** (`packages/host-tanstack-start/src/`)

- [ ] **New** `modules/lti/handlers/deep-link-grant.server.ts`: read the header,
  resolve the grant, and return either a request context or a finished `401` or
  `503`. Authentication comes before any other validation, so a request without a
  grant is always `401`.
- [ ] `server-routes/lti/deep-link/activities.ts`: use the grant in place of the
  session, and return `503` for a database failure and `400` for a non-UUID code
  id.
- [ ] **New** `server-routes/lti/deep-link/activity-codes.ts` and `submit.ts`,
  with gradebook route files for each.
- [ ] `modules/lti/actions/deep-linking.logic.ts`: report an outage and an
  unusable grant separately from form errors.
- [ ] `no-store` on every response from all three.
- [ ] Launch continuation: the destination becomes
  `/lti/deep-link?id=<launch_id>#grant=<grant>`.

**5.4 The page**

- [ ] `routes/lti/deep-link.route.tsx`: the loader only validates `id`. It no
  longer reads a session.
- [ ] `routes/lti/deep-link.page.tsx`: the server cannot see a fragment, so the
  first render is a loading state. After mounting, the page reads the grant,
  removes it from the address bar while keeping `history.state` (Finding 6),
  saves it in `sessionStorage` if it can, and loads the codes. Storage access can
  throw, so guard it. React may run the effect twice in development, and the
  second run must not lose the grant.
- [ ] `modules/lti/components/deep-linking-form.tsx`: take a request function as
  a prop. A `401` shows the relaunch message, a `503` offers Retry, and the
  renew-and-retry logic is removed. A failed submission keeps what the instructor
  entered.
- [ ] Delete `deep-linking-action.ts` and `activity-codes-fn.ts`, which have no
  other users. Stop rendering `SessionIdentity` on this page.

**5.5 Tests**

- [ ] `deep-link.test.node.ts` and **new** database tests: every grant case in
  the spec, a non-UUID launch id, and a failed lookup that does not log the
  grant.
- [ ] Submission (database): a second submission fails; of two concurrent
  submissions, the loser leaves no activity or association; a denied URL and a
  signing failure change nothing and leave the grant usable.
- [ ] A test for the release script, as in Phase 3.
- [ ] Host endpoints: the spec's failure table for all three, and `no-store`.
- [ ] Page and form (`jsdom`): the spec's picker list. Rewrite
  `deep-link.route.test.tsx`, `deep-linking-form.test.tsx` and
  `deep-linking-action.test.node.ts`. In `outage-readers.test.node.ts`, remove
  the `listActivityCodesFn` case and rewrite the two for the activities route.
- [ ] `lti-business.session.ts`: replace the three `deepLinkingFn` cases with no
  grant, a wrong grant, a grant whose session ended, and success with no cookies.
- [ ] `lti.contract.ts`: `/activities` without a grant is still `401` with the
  same body.

**5.6 Documentation**

- [ ] `docs/11-data-model.md`, `docs/12-authn-authz.md`, `docs/13-lti.md`
  (Flow 3), and `docs/21-security-and-privacy.md`.

**Gate**

- [ ] `pnpm run ci` passes, with the same schema checks as Phase 3.
- [ ] `pnpm test:packed` passes against an empty `_test` database. This phase
  removes modules from a published package.

### Browser Checkpoint D

**Purpose:** deep linking has no new-tab alternative in Canvas, so it must work
in every browser in the matrix.

Run in each browser of the [matrix](#browser-results), as an instructor:

| Check | Expected |
| --- | --- |
| Create an assignment and choose Modulus as the external tool | The form opens and lists the activity codes |
| The page's address, once loaded | No `#grant=` |
| Choose a code and an activity, then submit | Canvas shows the assignment as configured |
| Save it, then open it as a learner in a new tab | The activity opens |

In one browser only:

| Check | Expected |
| --- | --- |
| Submit a URL that the activity code does not allow | A form error. Correcting it and submitting again works |
| Reload the form's frame before submitting | The form still works |
| Open the form, change the instructor's password in another browser, then submit | The relaunch message |

---

## Phase 6: The Framed-Launch Fallback

**Goal.** When a browser will not keep a session inside Canvas, give the learner
one clear way on. After a framed launch, Modulus makes one extra redirect to see
whether the session cookie came back. If not, it shows an "Open in a new tab"
button that asks Canvas to launch the activity again outside the iframe, where
cookies work. A framed dashboard always shows the button.

**Suggested commits**

- `feat(lti): added the full window relaunch to the lms adapter`
- `feat(lti): checked that framed launches keep their session`
- `docs: described the framed launch fallback`
- `chore: added a changeset for framed launches`

**6.1 The LMS packages**

- [ ] `packages/lti`: add the `https://www.instructure.com/placement` claim to
  the resource link schema as `z.string().optional().catch(undefined)`, so a
  malformed value cannot fail a launch. Add the optional `fullWindowRelaunch`
  method to `LmsAdapter`. The contract version does not change.
- [ ] `packages/lms-canvas`: implement it. Return `null` without a placement.

**6.2 Core**

- [ ] `launchResponseSchema`: `start-activity` and `view-dashboard` gain
  `session_id` and `relaunch`, which is nullable. The schemas are strict, so an
  undeclared field would fail every launch.
- [ ] `services/launch.ts`: fill both. An adapter without the method gives
  `null`.

**6.3 The handoff** (`packages/host-tanstack-start/src/`)

- [ ] **New** `modules/lti/handoff.server.ts`: sign and verify an HS256 token
  with `SESSION_SECRET`, audience `lti-continue`, valid for two minutes. When
  verifying, name the algorithm explicitly and validate the payload's shape.
- [ ] `config/index.ts`: require at least 32 characters for `SESSION_SECRET`
  (Decision 5). Update the fixtures in `mode-env.ts` and
  `fixtures/host-minimal/.env.fixture`. The test setup loads `.env.example`,
  whose placeholder is too short, so check whether any test depends on it.
- [ ] `packages/core/src/cli/keys.ts`: the generated comment says the value
  "Encrypts the host's session cookies", which is not true. Say that it signs
  the framed-launch handoff.

**6.4 The continue step**

- [ ] Launch continuation: for activity and dashboard launches that are framed or
  might be, redirect to `/routes/lti/launch/continue?t=<handoff>`. The cookie
  path reads `Sec-Fetch-Dest`; the bridge path uses the reported `framed`.
- [ ] **New** `handlers/continue.server.ts`, its server route, and its gradebook
  route file:
  - an invalid or expired handoff goes to `session_expired`;
  - a dashboard gets the fallback page, without a session check;
  - for an activity, use `getUserSessionState()`. `valid` with the same `sid`
    redirects to the destination, `unavailable` gives the `503` page, and
    anything else gives the fallback page.
- [ ] The session check compares the `sid`, not just the presence of a session.
  On a shared computer, an older cookie could belong to another learner.
- [ ] The `503` page's **Try again** is a link with an empty `href`, which
  reloads the same address without copying it into the page. If the outage
  outlasts the two-minute handoff, the learner sees "Launch Incomplete" and
  opens the activity again from Canvas.
- [ ] Add `/routes/lti/launch/continue` to `isFramedPath`, and `no-store` to every
  response.

**6.5 The fallback page**

- [ ] Add the `fallback` action to the bridge script. If the page is not framed,
  go straight to the destination. Otherwise reveal the message and the button,
  which start hidden. The button posts Canvas's `requestFullWindowLaunch`
  message.
- [ ] Three versions of the text: activity, dashboard, and no relaunch data (no
  button). The dashboard text does not blame the browser.
- [ ] After a click, keep the button usable. Modulus cannot tell whether Canvas
  opened the tab, and the learner may need to try again.

**6.6 Tests**

- [ ] `lms-canvas`: a full launch, a missing placement, and a placement of the
  wrong type, each passed through `platformMessageSchema` first.
- [ ] Handoff: a round trip, expired, wrong audience, wrong key, altered, and an
  unsigned token.
- [ ] Configuration: a short `SESSION_SECRET` is rejected.
- [ ] Continue handler: every case in the spec's list.
- [ ] Framing: `iframe`, `document`, and no header.
- [ ] Script (`jsdom`): the posted message, the unframed page that moves on, and
  the page with no button.
- [ ] `lti.session.ts`: add `Sec-Fetch-Dest: document` to the existing top-level
  launches (Finding 7). Add framed launches with the cookies returned, with them
  dropped, and with a different learner's cookies.
- [ ] `csp.session.ts`: the fallback page, with CSP on.

**6.7 Documentation and changeset**

- [ ] `docs/13-lti.md`: the continue step, and remove the "Framed launches are not
  detected" note.
- [ ] `docs/19-deployment.md`: replace the warning about a framed dashboard, and
  say that instances serving learners must share one `SESSION_SECRET`.
- [ ] `docs/21-security-and-privacy.md`: close the two questions this settles.
- [ ] `docs/05-configuration.md`, `docs/20-upgrading.md`, and
  `docs/04-installation.md`: the variables, the `SESSION_SECRET` rule, and the
  new route files.
- [ ] The comment on `session_expired` in `error-messages.ts` says detecting
  framed launches is out of scope. Update it.
- [ ] One changeset for the lockstep packages. It lists the five new route files,
  the new variables, the incompatible migration, the `SESSION_SECRET` rule, and
  the removed modules.

**Gate**

- [ ] `pnpm run ci` and `pnpm test:packed` pass.

### Browser Checkpoint E

**Purpose:** the full matrix from the spec, on the finished work.

Fill in every cell of the [matrix](#browser-results). For each browser:

| Check | Expected |
| --- | --- |
| Framed activity | The agent authenticates in the frame, or the fallback page appears |
| **Open in a new tab**, where the fallback appears | A new tab opens the same activity, signed in, and progress is recorded |
| Framed dashboard | The fallback page, then a working dashboard in a new tab |
| Deep link | Works, as at Checkpoint D |
| Activity set to open in a new tab | Works, with no extra page |

To see the framed dashboard, launch it from a placement that opens in a frame.
The Canvas registration Modulus generates opens it in a new tab already.

In one browser only:

| Check | Expected |
| --- | --- |
| Stop the database between the launch and the continue step, or simulate it | "Temporarily unavailable" with **Try again**, not the cookie message |
| Repeat one framed launch with `VITE_CSP_ENABLED=true` | The fallback page displays inside Canvas |

How the results affect the plan:

- **The new tab is blocked as a popup in a supported browser.** Change the
  message's `launchType` to `same_window`, as the spec allows, and repeat the
  fallback checks in every browser.
- **Canvas ignores the message.** Compare its fields with Canvas's current
  documentation. The rest of the phase still stands.
- **The agent reports `storage_unavailable` in a frame whose session works.** The
  fallback cannot detect this. Record it and take it back to the spec before
  merging.

---

## Verification

Before the pull request leaves draft:

- [ ] `pnpm run ci` passes.
- [ ] `pnpm test:packed` passes with `FIXTURE_DATABASE_URL` set to an empty
  `_test` database. Run it after the other checks, not alongside them.
- [ ] `schema:manifest:check` passes, and `schema:baseline` leaves no diff.
- [ ] `scripts/check-release-sql.sh` passes against the latest release tag.
- [ ] Both new release scripts, applied to a database at the previous release,
  give the same tables, constraints, and indexes as the baseline.
- [ ] The browser matrix is complete.
- [ ] A search of the server logs from one full checkpoint finds no login secret,
  grant, or `id_token`.

Before any deployment, which this plan does not cover: confirm that each
environment's `SESSION_SECRET` is long enough and is the same on every instance
that serves learners.

## Browser Results

To be filled in during the checkpoints. Record the browser version, the date, and
the result: *in frame*, *fallback*, *works*, or *fails*, with a note.

| Browser | Version and date | Framed activity | Framed dashboard | Deep link | New-tab activity |
| --- | --- | --- | --- | --- | --- |
| Chrome | | | | | |
| Chrome Incognito | | | | | |
| Firefox (default) | | | | | |
| Firefox, `cookieBehavior=1` | | | | | |
| Brave | | | | | |
| Safari, macOS | | | | | |
| Safari, iOS | | | | | |

| Question about Canvas | Answer | Checkpoint |
| --- | --- | --- |
| Does it send `lti_storage_target` at login and at launch? | | B |
| Does the replying origin match the registration's `authorization_endpoint`? | | B |
| Are the storage replies accepted by the bridge script? | | C |
| Is the relaunch tab blocked as a popup in any browser? | | E |

## Outcome Traceability

| Spec outcome or contract | Phase | Proved by |
| --- | --- | --- |
| Deep links work whatever the cookie policy | 4, 5 | `lti-business.session.ts` (success with no cookies); Checkpoint D |
| Framed activities work where partitioned cookies are accepted | 2, 6 | Cookie attribute tests; Checkpoints B and E |
| Otherwise, one clear step to a new tab | 6 | Continue handler and script tests; Checkpoint E |
| A framed dashboard always offers the new tab | 6 | Continue handler tests; Checkpoint E |
| Browsers that work today see the same flow | 2, 4, 6 | Existing launch tests; Checkpoints B, C and E |
| Contract 1: activity URLs carry only `modulus` and `scope_id` | 4, 6 | Existing `launch.server.test.node.ts` cases, run on both launch paths |
| Contract 2: the `id_token` is never stored or forwarded | 4 | Continuation and completion tests; the log search |
| Contract 3: the platform's POST is never replayed | 4, 6 | `303` assertions in the launch and continue tests |
| Contract 4: no credentials in query strings or logs | 3, 5 | Log-capture tests for the secret and the grant |
| Contract 5: state is bound to the browser | 3, 4 | `login-state.test.ts`; completion with a wrong secret |
| Contract 6: revocation ends a grant | 5 | Grant tests for an ended session, a changed version, and a disabled account |
| Contract 7: the server-function rule is unchanged | 5 | `server-fn-convention.test.node.ts` |
| Contract 8: a published agent never skips the registry | 1 | `release-safety.test.mjs`; `check-packages.sh` in CI |

## Open Questions

None that need a decision before work starts. The remaining unknowns concern
browsers and Canvas. The checkpoints answer them, and each says what to do with
the answer.

## Out of Scope

- Everything the spec rejects or defers: the Storage Access API, a cookieless
  agent, a framed dashboard, and the Rich Content Editor's `'*'` fallback.
- Generating the host route manifest. The changeset lists the new route files.
- Releasing and deploying.

## Where to go next

- [The specification](./2026-12-17-framed-launches-without-third-party-cookies-spec.md):
  the design and the reasons behind it.
- [LTI](../docs/13-lti.md): the current login, launch, and deep-linking flows.
- [Testing](../docs/22-testing.md): the test database and the HTTP suites.
- [Data model](../docs/11-data-model.md#migrations--seeds): how migrations,
  release scripts, and the baseline fit together.
