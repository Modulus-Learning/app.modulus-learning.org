# Revocable Sessions

Date: 2026-12-11

Status: Draft for review. Nothing described here is implemented. Every
behaviour below is proposed until the work ships.

Document type: Implementation specification.

This specification makes learner and admin sessions stateful and revocable on
the server. It is the implementation contract that the
[session management review](./2026-10-30-session-management-review-analysis.md)
("the analysis") asked for. The analysis gives the rationale. This document
gives the final behaviour, and it supersedes the analysis wherever the two
differ. Each difference is called out where it occurs.

A separate implementation plan follows once this specification has been
reviewed. [Delivery](#delivery) gives the order of work that plan will expand.

## Why

Sessions in Modulus are verified only by signature today. The host checks the
access token's signature and expiry. Core's refresh checks the refresh token's
signature, then checks that the account exists and is enabled. Nothing on the
server records a session. The consequences, all confirmed against this
checkout:

- **Sign-out only clears cookies.** `signOutDomain`
  (`packages/host-tanstack-start/src/lib/session/password-sign-in.server.ts`)
  deletes the cookies and does nothing else. A copied refresh token stays
  usable for its full 30 days.
- **Rotation doesn't invalidate the old token.** Each refresh issues a new pair
  and leaves the old refresh token valid. There is no replay detection.
- **Changing a password ends nothing.** Neither `changePassword` (learner or
  admin), an administrator's password reset in `updateUser` /
  `updateAdminUser`, `setPassword`, nor the administrator's LTI identity unlink
  (`specs/2026-11-10-admin-lti-identity-unlink-plan.md`, which defers to this
  work) affects existing sessions.
- **Access tokens outlive every revocation event.** For up to 10 minutes after
  any of the events above, the old access token still works.
- **Agent tokens outlive account-wide changes.** An open activity tab renews its
  agent token in-band forever, re-checking only `is_enabled`.
- **Framed users hit a dead end.** A failed session inside the Canvas iframe
  ends at sign-in on every path except the bootstrap page. An LTI-provisioned
  learner has no password, so sign-in can't help them. Revocation would make
  these failures routine.

## Outcome

When this ships:

1. Every sign-in creates a **session** row with an id (`sid`). Learner and admin
   sessions live in separate tables.
2. Refresh tokens rotate **by session generation**. Presenting an
   already-rotated token is replay and ends the session. The one exception is a
   learner's lost-response retry inside a 30-second grace window.
3. **Access verification reads the session**, for both domains, on every
   request that relies on an access token. A revoked session stops working at
   once. It does not survive until the access token expires.
4. Sign-out ends the session on the server before it clears cookies.
5. A password change, an administrator's reset, `setPassword`, disablement and
   an LTI identity unlink **end every session on the account**, in the same
   transaction as the account change.
6. Sessions have an **absolute lifetime**: 48 hours for sessions created by an
   LTI launch, 30 days for other learner and instructor sign-ins, and 7 days
   for admins. All three are configurable.
7. Agent tokens carry the account's **session version** (`sv`). An account-wide
   revocation reaches open activity tabs at their next 60-second renewal.
8. Framed users and users whose session came from LTI see **"relaunch from
   Canvas"** instead of a sign-in page they can't use. A database outage is
   always shown as retryable, never as signed out.

## Non-Negotiable Contracts

These hold in every part of the design, and the tests pin them.

1. **One lock order.** Every operation that creates, rotates or ends a session
   locks the account row first (`SELECT … FOR UPDATE` on `users` or
   `admin_users`), then the session row. If two accounts are involved, it locks
   the accounts in ascending id order.
2. **Credentials are revalidated under the lock.** A check made before the
   account lock, such as password verification, which is deliberately slow,
   is not trusted at issuance. See [Issuing a Session](#issuing-a-session).
3. **No token leaves an uncommitted transaction.** Tokens are signed inside the
   transaction and returned only after commit. If signing or commit fails, the
   whole transaction rolls back and the caller gets an error. No session row
   changes.
4. **One live branch per session.** Each session has a single generation
   counter. At most the current generation and, during grace, its immediate
   predecessor are accepted. Neither can create a second, independently
   renewable chain. See [Rotation](#rotation).
5. **Outages are never sign-outs.** A database failure during verification,
   renewal or sign-out is reported as unavailable. It never clears cookies and
   never sends anyone to sign-in or the relaunch message.
6. **Only the session middleware's responses carry session meaning.** The
   browser acts only on responses marked with `x-modulus-auth-boundary`. A 401
   from a business handler is just an error.
7. **No PII in tokens, logs or events.** Session events log internal ids
   (session id, user id, admin id) only. This matches the repository's
   standing rule.

## Settled Decisions

Settled in review on 2026-12-11. The analysis's [Open
Decisions](./2026-10-30-session-management-review-analysis.md#open-decisions)
were inputs to these.

| Decision | Setting | Rationale |
|---|---|---|
| Admin retry after a lost response | **Strict.** A predecessor token is always replay and ends the session. | Admin tabs are top-level, so Web Locks and BroadcastChannel coordinate renewal across tabs and real collisions are rare. Strict reuse keeps replay detection guaranteed for the most privileged sessions. Byline makes the same choice. The cost, an occasional unexpected sign-in, is documented, tested, and explained on the sign-in page. |
| Learner grace window | **30 seconds**, configurable. One grace issuance per generation. | Long enough for a retry after a dropped response. Short, because grace is what lets a synchronised attacker go undetected. |
| Sign-out during a database outage | **Clear cookies and report the sign-out as unconfirmed.** | The browser stops using the session either way. The user is told honestly that the server-side session may still be live. Same as Byline. |
| Absolute session lifetime | **LTI launches: 48 hours. Other learner and instructor sign-ins: 30 days. Admins: 7 days.** Each configurable. Measured from session creation. | Bounds a stolen session's life, including the idle-victim and synchronised-renewal cases that detection can't catch. A relaunch from Canvas costs nothing, so LTI sessions can be short. That also limits how many rows per-launch sessions keep around (see [Cleanup](#cleanup)). 48 hours rather than 24 leaves room for a student who comes back the next day without going through Canvas. A weekly password prompt suits admins. Byline has no absolute cap, so this goes beyond it deliberately. |
| Explicit token type and domain | **Every token carries `typ`, and learner and admin tokens carry `dom`.** | Not a fix for a current bug. Today's token schemas don't overlap, so no token is accepted in place of another. But that separation is accidental, and an edit to one schema could undo it. Explicit typing makes it intended and lasting, as RFC 8725 §3.11 recommends for several kinds of token signed with one key. It costs a few bytes per token. |
| `agent_refresh_tokens` | **Dropped** in this work's migration. | Nothing reads or writes it. The agent renews its single access token in-band. |
| `setPassword` | **Ends every session on the account.** | Consistent with every other password change. |
| Google or GitHub unlink | **Ends no sessions.** | Removing a sign-in method doesn't suggest a compromise. |
| Agent tokens | **Carry `sv`**, checked at the 60-second renewal. | The renewal already reads the user row, so the check is free. Account-wide revocation then reaches open activity tabs. |
| Sign-out reaching open activity tabs | **Deferred.** | Needs a further design discussion. See [Honest Notes](#honest-notes--open-questions). |
| Learner sign-in ending the session it replaces | **No.** | It would cut off agents in other open activity tabs, and it would close off the deferred decision. Admin sign-in does end the session it replaces. |
| Recovery for framed and LTI users | **One shared decision** based on whether the page is framed and how the session started. | See [The Recovery Decision](#the-recovery-decision). |
| Rollout | **No compatibility with old tokens.** | No production deployment exists. Staging sessions can be dropped. |

## Design

### Accounts

`users` and `admin_users` each gain one column:

| Column | Type | Meaning |
|---|---|---|
| `session_version` | `integer not null default 1` | The account's session version, `sv`. It increases with every account-wide revocation. |

The `remember_me` column on both tables stops controlling sessions. Today
`toSignInResult` copies `users.remember_me` into every token pair, so an LTI
sign-in inherits whatever the user last ticked on a password sign-in. Remember
me becomes a property of the session (below). The column stays for now as the
default for the sign-in form, and dropping it is left to a later change.

### Session Tables

There are two tables, `user_sessions` and `admin_sessions`, with the same
shape. They are named to avoid confusion with the existing `user_logins`, the
insert-only audit log of sign-in attempts. That log is unchanged.

| Column | Type | Meaning |
|---|---|---|
| `id` | `uuid primary key` | The session id, `sid`. A UUIDv7, as elsewhere in core. |
| `user_id` / `admin_user_id` | `uuid not null`, foreign key `on delete cascade` | The account. Deleting the account deletes its sessions. |
| `origin` | enum `session_origin`: `lti`, `password`, `google`, `github`, `registration` | How the session was created. Admin sessions are always `password`. |
| `remember_me` | `boolean not null` | Whether the refresh cookie persists past the browser session. |
| `session_version` | `integer not null` | The account's `sv` when the session was created. |
| `generation` | `integer not null default 1` | The current refresh generation, *L*. |
| `rotated_at` | `timestamptz` | When *L* last advanced. Null until the first rotation. |
| `grace_used` | `boolean not null default false` | Whether generation *L* has used its grace issuance. |
| `created_at` | `timestamptz not null` | Creation time. |
| `expires_at` | `timestamptz not null` | The absolute deadline: `created_at` plus the lifetime for the session's domain and origin (see [Configuration](#configuration)). |
| `refresh_expires_at` | `timestamptz not null` | Expiry of the most recently issued refresh token. Used only for cleanup. |
| `ended_at` | `timestamptz` | When the session ended. Null while it's live. |
| `end_reason` | enum `session_end_reason`: `sign_out`, `replay`, `account_revoked`, `replaced`, `expired` | Why it ended. |

Indexes:

- `(user_id) where ended_at is null`, for ending every live session on an
  account.
- `(ended_at)` and `(expires_at)`, for cleanup.

A session is **live** when all of these hold:

- `ended_at` is null;
- `now < expires_at`;
- `session_version` equals the account's current `session_version`;
- the account exists and `is_enabled` is true.

The version comparison makes an account-wide revocation correct even before
its sessions are marked ended. Marking them ended keeps the data honest for
cleanup and investigation.

### Token Claims

Access and refresh tokens for both domains, and agent tokens, are signed with
one key, audience and issuer. Today their payload schemas happen not to overlap,
so no token passes another's verifier. But that depends on the schemas staying
that way, and the top-level schemas are `z.object`, which accept extra fields.
Every token now carries an explicit type, and learner and admin tokens a domain.
Each verifier requires its own values, so one kind of token can never be
accepted as another, whatever later edits do to the shapes (RFC 8725 §3.11).

| Token | Claims (in addition to `iat`, `exp`, `aud`, `iss`) |
|---|---|
| Learner access | `typ: 'access'`, `dom: 'user'`, `sid`, `origin`, `user: { id, full_name? }`, `abilities` |
| Learner refresh | `typ: 'refresh'`, `dom: 'user'`, `sid`, `gen`, `user_id`, `origin` |
| Admin access | `typ: 'access'`, `dom: 'admin'`, `sid`, `user: { … }` (unchanged), `abilities`, `provider` |
| Admin refresh | `typ: 'refresh'`, `dom: 'admin'`, `sid`, `gen`, `admin_user_id` |
| Agent access | the existing claims, plus `typ: 'agent'` and `sv` |

Expiry rules:

- A learner or admin access token expires at the earlier of now plus the access
  lifetime (`API_JWT_ACCESS_TOKEN_EXPIRES_IN`) and the session's `expires_at`.
- A refresh token expires at the earlier of now plus the refresh lifetime
  (`API_JWT_REFRESH_TOKEN_EXPIRES_IN`) and the session's `expires_at`.
- The refresh cookie persists only when the session's `remember_me` is true.
  Otherwise it stays a browser-session cookie, as today.

**Deviation from the analysis.** The analysis put `sv` in learner and admin
access tokens. This design keeps `sv` on the session row instead. Access
verification reads that row anyway, and the version comparison above does the
same job without another claim. Only agent tokens, which have no session row,
carry `sv`.

`origin` is signed into learner tokens so the host can tell where a session
came from without a database read. It is not personal data. It is the
session's own type, and only the holder of the token sees it.

### The Session Service

A shared, domain-parameterised implementation lives in
`packages/core/src/lib/sessions/`, with a per-domain repository in each
session module (`modules/app/session/repository`,
`modules/admin/session/repository`). It replaces `TokenIssuer.createTokens` and
the refresh services as the only way session tokens are created.

| Piece | Responsibility |
|---|---|
| `decideRefresh` | A pure function implementing the [Rotation](#rotation) table. Unit-tested on its own. |
| `SessionIssuer.issue` | [Issuing a Session](#issuing-a-session) under the lock. |
| `SessionRefresher.refresh` | [Rotation](#rotation) under the lock. |
| `SessionRevoker.endSession` / `endAllSessions` | [Ending Sessions](#ending-sessions). `endAllSessions` runs inside the caller's transaction. |
| `SessionVerifier.checkAccess` | [Access Verification](#access-verification). |

### Issuing a Session

Every sign-in path goes through `SessionIssuer.issue`:

| Path | Location | `origin` | `remember_me` |
|---|---|---|---|
| Learner password sign-in | `modules/app/session/services/password-sign-in.ts` | `password` | from the form |
| Google sign-in | `modules/app/session/services/google-oauth.ts` | `google` | from the form |
| GitHub sign-in | `modules/app/session/services/github-oauth.ts` | `github` | from the form |
| Self-registration | `modules/app/registration/services/registration.ts` | `registration` | `false` |
| LTI activity launch | `modules/app/lti/services/launch.ts` (`handleActivityLaunch`) | `lti` | `false` |
| LTI deep-link launch | `launch.ts` (`handleDeepLinkLaunch`) | `lti` | `false` |
| LTI dashboard launch | `launch.ts` (`handleDashboardLaunch`) | `lti` | `false` |
| Admin password sign-in | `modules/admin/session/services/password-sign-in.ts` | `password` | from the form |

The caller passes what it observed before taking the lock: the account id,
the `session_version` it read, and for password sign-in the password hash it
verified. Then, in one transaction:

1. Lock the account row.
2. **Revalidate.** The account exists and is enabled. `session_version` equals
   the observed value. For password sign-in, the stored hash equals the
   verified hash. If any check fails, refuse with `ERR_UNAUTHORIZED` and change
   nothing. This blocks a sign-in that verified the old password and then waited
   out a concurrent password change.
3. **Admin replacement only.** If the admin sign-in request presented an admin
   refresh cookie whose signature verifies, and its expiry is ignored for this
   purpose, end that session with `end_reason = 'replaced'`. If it belongs to
   another admin account, lock both accounts in ascending id order before
   either write. If ending it fails, the whole sign-in rolls back.
4. Insert the session at generation 1, with `session_version` set to the
   account's, `expires_at = now +` the lifetime for the domain and origin
   (48 hours for `lti`, 30 days for other learner origins, 7 days for admins),
   and `refresh_expires_at` from the
   refresh token being issued.
5. Read abilities and sign the pair at generation 1.
6. Commit, then return the pair.

Learner sign-in never ends the session it replaces. The browser's cookies are
overwritten, and the old session stays live until it expires. This is
deliberate. See [Settled Decisions](#settled-decisions).

The existing bookkeeping (`last_login`, `failed_login_attempts`, the
`user_logins` record) stays where it is today. It isn't moved into the session
transaction.

### Rotation

Refresh (`SessionRefresher.refresh`, behind the existing `refreshTokens`
commands) runs these steps in order. Steps 1–2 touch no state.

1. **Verify the token.** Signature, `aud`, `iss`, `exp`, `typ: 'refresh'` and
   the expected `dom`. Any failure returns `ERR_UNAUTHORIZED` (`terminal`).
2. **Read the claims.** `sid`, `gen` (*t*) and the account id. A missing or
   malformed claim returns `terminal`.
3. **Lock** the account row (by the token's account id), then the session row.
4. **Check, in this order.** The first match decides:

| Condition | Result | State change |
|---|---|---|
| No session row, or it belongs to another account | `terminal` | none |
| Account missing or disabled | `terminal` | none |
| Session ended, or its `session_version` ≠ the account's | `terminal` | none |
| `now ≥ expires_at` | `terminal` | end, `expired` |
| *t > L* | `terminal` (logged as an error) | end, `replay` |
| *t = L* | **rotate** | *L* → *L + 1*, `rotated_at = now`, `grace_used = false` |
| *t = L − 1*, learner, `now − rotated_at ≤ grace`, `grace_used = false` | **grace** | `grace_used = true`. *L* and `rotated_at` don't change. |
| *t = L − 1*, otherwise (including every admin) | `terminal` | end, `replay` |
| *t < L − 1* | `terminal` | end, `replay` |

5. On rotate or grace, read abilities and sign a pair at the session's (new)
   *L*. Update `refresh_expires_at`. Commit, then return the pair.

A generation from the future (*t > L*) can't arise in normal operation. It
means a forged token or a database restored from an earlier backup. Both are
reasons to end the session.

A `terminal` result that ends the session is a state change, so the transaction
commits before core returns `ERR_UNAUTHORIZED`. Commands that end a session
therefore can't use the usual pattern of throwing to roll back. The refresher
returns the refusal as a value and the command turns it into the error after
commit.

What this guarantees, restated from the analysis's [Rotation by Login
Generation](./2026-10-30-session-management-review-analysis.md#rotation-by-login-generation),
whose limits this specification accepts unchanged:

- **No fork.** The grace pair and the live successor share generation *L*.
  Whichever rotates first moves the session to *L + 1* and makes the other
  stale.
- **A retry within the window after a lost response succeeds** for learners.
  For admins, it ends the session.
- **A delayed response can still lose.** If another request moves the session
  on before a delayed generation-*L* response writes its cookies, the browser
  ends up holding a predecessor. Its next renewal is replay, and the session
  ends. That needs two uncoordinated renewers plus a response delayed past a
  full rotation. Accepted as a fail-closed residual risk and pinned by a test.
- **Detection is conditional.** An attacker who renews within the window after
  each of the browser's rotations is never detected. Neither is one who renews
  alone while the victim is idle. The absolute lifetime bounds both. Pinned by
  tests.

### Ending Sessions

**One session** (`endSession`): sign-out, replay and admin replacement.

- Sign-out presents the domain's refresh cookie, or the access cookie if there
  is no refresh cookie. The token's signature is verified and its expiry
  ignored. Then: lock the account, lock the session, set `ended_at` and
  `end_reason = 'sign_out'` if it's live.
- The result is `{ ended: true }` when a live session was ended, and
  `{ ended: false }` when the token named nothing live or failed verification.
  Both count as success. The second is the "already signed out" case and
  asserts no write.
- A database error surfaces as `ERR_DATABASE` (see [Sign-Out](#sign-out)).

**Every session on an account** (`endAllSessions(accountId, reason)`): it runs
inside the caller's transaction, after the caller has locked the account row.
It increments `session_version` and sets `ended_at` and
`end_reason = 'account_revoked'` on every live session. Callers:

| Operation | Location | Today's lock |
|---|---|---|
| Learner `changePassword` | `modules/app/account/services/account.ts` | `getAccountPasswordForUpdate` |
| Learner `setPassword` | same | `getAccountPasswordForUpdate` |
| Admin `changePassword` | `modules/admin/account/services/admin-account.ts` | `getAccountVersionForUpdate` |
| An administrator's learner update with a new password, or `is_enabled` set to false | `modules/admin/users/services/users.ts` (`updateUser`) | `getUserForUpdate` |
| An administrator's admin-user update with a new password, or `is_enabled` set to false | `modules/admin/admin-users/services/admin-users.ts` (`updateAdminUser`) | `getAdminUserForUpdate` |
| An administrator's LTI identity unlink | `modules/admin/users/services/users.ts` (`unlinkLtiIdentity`) | the conditional `UPDATE` in `UserMutations.unlinkLtiIdentity` locks the row, but runs in no transaction. Run that update and `endAllSessions` in one transaction. |

The unlink needs no explicit `FOR UPDATE`. Its conditional `UPDATE` takes the
account row lock first, which satisfies the lock order, and `endAllSessions`
runs only when that update changed a row. A no-op or a version conflict ends
nothing, and a successful unlink can't leave sessions behind. The unlink exists
to repair an account linked to the wrong LTI identity. Sessions created through
that identity may belong to someone else, so they have to end with it.

Re-enabling an account doesn't restore ended sessions. Deleting an account
removes its sessions through the foreign key cascade.

Google and GitHub unlink, email changes, and role or ability edits end no
sessions. Abilities in an access token can lag for up to the access lifetime.
The analysis accepted that.

### Access Verification

Today the host verifies access tokens with the database-free verifiers from
`@modulus-learning/core/tokens` (`lib/session/context.ts`). It switches to a new
command in each domain:

```ts
core.app.session.checkAccess(ctx, { accessToken })   // learner
core.admin.session.checkAccess(ctx, { accessToken }) // admin
```

The command checks the signature, `typ` and `dom` first, without a database
read. Then:

| Token | Database read | Result |
|---|---|---|
| Valid signature, not expired | One indexed read joining the session row and the account | `valid` (payload, `expires_at_ms`) if the session is live, otherwise `ended` (`origin`) |
| Expired | none | `expired` (`origin`, taken from the signed payload with expiry ignored) |
| Bad signature, wrong `typ` or `dom`, malformed payload | none | `invalid` |
| Database error during the read | — | `ERR_DATABASE`, which the host treats as `unavailable` |

The host still calls it at most once per request, through the existing
`oncePerRequest`.

`@modulus-learning/core/tokens` keeps only the agent verifier. Its learner and
admin verifiers are removed, because a signature-only check of a session token
is now an incomplete answer that a downstream host could mistake for a
complete one. This is a breaking change to a public entry point, made in a 0.x
minor release and called out in the changeset.

### Agent Tokens

- `claimAuthCode` (`modules/agent/auth/services/agent-auth.ts`) puts the user's
  current `session_version` into the token as `sv`.
- The agent token renewal (`modules/agent/auth/services/token-refresh.ts`)
  already reads the user row once `renew_after` has passed. It now also
  requires `user.session_version === auth.sv`. A mismatch gives
  `ERR_UNAUTHORIZED`, which the agent already handles: it moves to `expired`
  and emits `session-expired`.
- `AgentAuth` (`packages/core/src/lib/auth.ts`) and the host's
  `toAgentRequestContext` (`lib/core/instance.ts`) carry `sv` through.

Result: a password change, an administrator's reset, `setPassword`,
disablement or an LTI unlink stops writes from open activity tabs within one
renewal interval, about 60 seconds. Sign-out does not. See
[Honest Notes](#honest-notes--open-questions).

### Cleanup

The housekeeping worker (`packages/core/src/workers/housekeeping.ts`) prunes
both session tables. A row is deleted once both of these hold:

- it can no longer be used: it has ended, or `least(expires_at,
  refresh_expires_at)` has passed;
- it has been unusable for longer than the retention period, 7 days by default.

That keeps ended sessions available for a week of investigation without
letting rows pile up. Every LTI launch creates a session, so the learner table
grows at the launch rate. It holds roughly that rate times the lifetime plus
retention. For LTI sessions that is about 9 days, not the 37 a 30-day lifetime
would give. At an illustrative 10,000 learners launching 5 times a day, that is
roughly 450,000 rows rather than 1.9 million.

### Configuration

New core settings, read in `packages/core/src/config.ts` and
`packages/core/src/public/env.ts`, and documented in
`apps/gradebook/.env.example`:

| Variable | Default | Meaning |
|---|---|---|
| `USER_LTI_SESSION_MAX_AGE_SECONDS` | `172800` (48 hours) | Absolute lifetime of learner and instructor sessions created by an LTI launch (`origin = 'lti'`) |
| `USER_SESSION_MAX_AGE_SECONDS` | `2592000` (30 days) | Absolute lifetime of every other learner and instructor session |
| `ADMIN_SESSION_MAX_AGE_SECONDS` | `604800` (7 days) | Absolute lifetime of admin sessions |
| `USER_SESSION_REFRESH_GRACE_SECONDS` | `30` | Learner grace window. `0` makes learners strict too. |
| `SESSION_RETENTION_SECONDS` | `604800` (7 days) | How long unusable sessions are kept before cleanup |

There is no admin grace setting. Admins are strict.

### Observability

Core logs one structured event, at `info`, for each of these: session created,
rotated, grace issued, replay detected (`warn`), ended, and every session on an
account ended. Each carries the domain, the session id, the account id, the
generation and the reason, and nothing else: no tokens and no personal data.
A Byline-style `onEvent` hook and alerting are left for a later tuning phase,
as the analysis's Phase 2 proposed.

## Host Changes

All paths are under `packages/host-tanstack-start/src/` unless stated
otherwise.

### Session States

`classifySession` (`lib/session/state.ts`) gains two outcomes:

```ts
type SessionState<T> =
  | { status: 'valid'; session: T; expiresAtMs: number }
  | { status: 'renewable' }
  | { status: 'anonymous'; hint?: SessionHint }  // no session, or ended, or invalid
  | { status: 'unavailable' }                    // database outage: retry, never sign-out

type SessionHint = { origin: 'lti' | 'other'; cause?: 'replay' }
```

| `checkAccess` result | Refresh cookie present | State |
|---|---|---|
| no access cookie | yes / no | `renewable` / `anonymous` |
| `valid` | — | `valid` |
| `expired` | yes | `renewable` |
| `expired` | no | `anonymous` with hint |
| `ended` | — | `anonymous` with hint. No renewal: the session is over. |
| `invalid` | — | `anonymous` |
| `ERR_DATABASE` | — | `unavailable` |

The browser only ever sees `origin` collapsed to `lti` or `other`.

### Renewal Outcomes

`RenewalOutcome` (`lib/session/renewal.ts`) keeps its four statuses. `terminal`
gains an optional `hint`. The renewal server functions
(`modules/{app,admin}/session/renew.server.ts`) fill it in from core's refusal.
Core's refresh refusal carries `origin` and, for replay, `cause: 'replay'` in
the error's public details. `ERR_DATABASE` stays `transient`.

### The Boundary

`boundaryDecision` (`lib/session/boundary.ts`) gains `unavailable`, and every
non-`continue` decision is now marked:

| Decision | Status | `x-modulus-auth-boundary` |
|---|---|---|
| `renew` | 401 | `renew` (unchanged) |
| `changed` | 409 | `changed` (unchanged) |
| `unauthorized` | 401 | **`unauthorized`** (new; today this 401 is unmarked) |
| `unavailable` | 503 | **`unavailable`** (new) |

An `unauthorized` response also carries `x-modulus-session-hint: lti` or
`x-modulus-session-hint: other` when a hint is known.

`sendWithRenewal` (`lib/session/replay.ts`):

- marked `unauthorized` → throw `SessionEndedError('terminal', hint)`;
- marked `unavailable` → throw a new `SessionUnavailableError`, which is
  retryable and leaves cookies alone;
- after a signalled renewal, a `terminal` outcome throws
  `SessionEndedError('terminal', hint)`;
- an unmarked 401 or any other response is returned unchanged, as today.

Automatic replay still happens only after a `renew` signal. That signal proves
the handler didn't run.

### The Recovery Decision

A new pure module, `lib/session/recovery.ts`, decides what a user whose session
can't continue should see:

```ts
recoveryFor({ domain, framed, hint }): 'relaunch' | 'sign-in' | 'sign-in-with-relaunch-note'
```

| Domain | Framed | Hint | Shows |
|---|---|---|---|
| user | yes | any or none | **Relaunch from Canvas** (the existing `session-unavailable` view) |
| user | no | `lti` | Relaunch from Canvas, with a link to sign-in |
| user | no | `other` | Sign-in |
| user | no | none | Sign-in, with a note: "Came from Canvas? Open the activity again from your course." |
| admin | — | `cause: 'replay'` | Sign-in, explaining that the session ended for security reasons |
| admin | — | otherwise | Sign-in |

A transient failure or an `unavailable` state never reaches `recoveryFor`. It
always shows the existing manual-retry view.

Detecting framing:

- **In the browser:** `window.top !== window.self`, as `isFramed()` does today
  (`lib/session/session-bootstrap.tsx`). It moves to `recovery.ts` so every
  caller shares it.
- **On the server:** `Sec-Fetch-Dest: iframe` on the navigation request. If the
  header is missing, the user is treated as not framed, and the client-side
  check on the sign-in page (below) catches the case.

Callers:

| Caller | Today | After |
|---|---|---|
| `bootstrapStep` (`lib/session/bootstrap.ts`) | relaunch only for a framed learner on `terminal` | `recoveryFor` for every `terminal` |
| Learner layout `routes/$lng/_auth/route.route.tsx` | redirects anonymous users to `/sign-in` | `recoveryFor`. `relaunch` renders the relaunch view instead of redirecting. |
| Deep-link picker `routes/lti/deep-link.route.tsx` | throws `Error('Unauthenticated')` | `recoveryFor`, which in practice gives relaunch because the picker is always framed |
| Non-LTI launch `routes/$lng/_forms/start-activity/$.route.tsx` | `needs_user` | unchanged for `other` and no hint. `lti` shows relaunch. |
| Admin layout `routes/$lng/_admin/admin/_authed/route.route.tsx` | sign-in | sign-in, with the replay explanation when hinted |
| `SessionEndedError` presenter (wherever server-function errors are shown) | "Please sign in again." | message chosen by `recoveryFor` |

`resolveGuardedSession` (`lib/session/route-guard.ts`) returns
`{ kind: 'anonymous', hint }` so the layouts can pass the hint on. An
`unavailable` snapshot throws `SessionRenewalUnavailable`, the existing retry
path, exactly as a `transient` renewal does today.

**A backstop on the sign-in page.** The learner sign-in page
(`routes/$lng/_forms/sign-in.page.tsx`) runs `recoveryFor` itself on load,
using `isFramed()` and an optional `?ended=lti` parameter that the layouts set
when they redirect. A framed visitor sees the relaunch view instead of the
form, so any path to sign-in that this specification missed still ends in the
right place.

### Principals and Cross-Tab Notices

- `Principal` (`lib/session/principal.ts`) gains an optional `sessionId`.
  `principalOf('admin', session)` fills it from the access token's `sid`.
  `principalOf('user', …)` leaves it out.
- `samePrincipal` compares domain and user id, plus `sessionId` when both
  principals carry one. A learner relaunch as the same user is therefore
  continuity, while a second admin sign-in, even as the same admin, is a
  change. Rotation keeps `sid`, so renewal is never a change.
- `notifySessionAction` (`lib/session/coordination.ts`) posts
  `{ type: 'session-changed', principal }`, where `principal` is the sender's
  new principal or `null` after sign-out. A receiver flags a change only if
  `samePrincipal` with its own principal is false. Sign-out always flags. The
  principal is an opaque id on a same-origin channel, not a credential.
- `session-identity.tsx` follows the same rule.

### Sign-Out

`signOutDomain` (`lib/session/password-sign-in.server.ts`) becomes:

1. Call `core.{app,admin}.session.endSession` with the refresh cookie, or the
   access cookie if there is no refresh cookie.
2. Clear the cookies **whatever the result**.
3. Return `{ redirectTo: '/', confirmed }`. `confirmed` is false only when
   core returned `ERR_DATABASE` or failed outright.

When `confirmed` is false, the sign-out UI says the browser is signed out but
the server couldn't confirm it, and suggests changing the password if the
device is shared. The learner and admin sign-out server functions
(`modules/{app,admin}/session/sign-out.ts`) pass `confirmed` through.

### Password Changes

After a successful `changePassword` (learner or admin) or `setPassword`, the
server functions (`modules/app/account/change-password.server.ts`,
`modules/app/account/set-password.server.ts`,
`modules/admin/account/change-password.server.ts`) clear the domain's cookies
and return a redirect to sign-in with a "password changed, please sign in"
message. The current session ended with the rest, so this is just being
honest with the user rather than a separate revocation. A learner who sets a
password while framed is sent wherever `recoveryFor` points.

### Admin Sign-In

`signInAdmin` passes the admin refresh cookie, if present, to
`core.admin.session.signInPassword` so core can end the session it replaces
(see [Issuing a Session](#issuing-a-session)). `signInUser` passes nothing.

## Data and Migration

- One generated migration (`pnpm -F @modulus-learning/core drizzle:generate`)
  adds the two `session_version` columns, the two session tables, their enums
  and their indexes, and drops `agent_refresh_tokens`. Removing the table also
  removes `database/schema/source/agent-refresh-tokens.ts` and its export from
  `database/schema/index.ts`.
- **Upgrade:** stop every instance, migrate, start the new release. Tokens
  issued before the upgrade lack `typ` and `sid`, so they fail as `invalid`.
  Everyone signs in or relaunches once. Agent tokens without `sv` fail at their
  next renewal, and the agent asks for a fresh authorization on the next page
  load.
- No staging data needs preserving, so there is no backfill and no handling of
  old tokens.
- The release is a lockstep release (`core`, `host-tanstack-start` and the rest
  of `fixed[0]`), because core's command contracts and the host's session
  handling change together.

## Tests

Core integration tests (`src/**/tests/*.test.ts`, against `modulus_test`)
unless marked as unit tests. Concurrency tests use two connections and
explicit barriers, not timing.

**Rotation state machine** (unit, `decideRefresh`): every row of the
[Rotation](#rotation) table for both domains, including *t > L*, an expired
session, a stale `session_version` and grace boundaries at exactly
`rotated_at + grace`.

**Refresh:**

- Rotation advances *L* and returns a pair at *L + 1*. The old token then
  replays, and the session ends.
- Two concurrent refreshes with the same token. Learner: one rotates, one
  takes grace, and the resulting tokens share *L*. Admin: one rotates, and the
  other ends the session.
- **Lost response, learner:** rotate, drop the response, present the old token
  within 30 seconds. It succeeds, and only one generation remains renewable.
  The same token a second time is replay.
- **Lost response, admin:** the same sequence ends the session. Pins the
  strict decision.
- **Delayed response after a further rotation** (learner): browser A holds
  generation *L*, the session moves to *L + 1* elsewhere, then A presents *L*
  outside the window. The session ends. Pins the accepted residual risk.
- **Synchronised attacker:** an attacker who takes grace after each of the
  browser's rotations is never detected, until the absolute lifetime ends the
  session. Pins the conditional-detection limit.
- **Idle victim:** an attacker who rotates alone continues until the absolute
  lifetime. Pinned the same way.
- **Refresh racing revocation:** a refresh holding the account lock and a
  concurrent `endAllSessions` serialise. Whichever runs second sees the other's
  result. No pair is issued after the revocation commits.
- **Rollback:** a signing failure inside refresh leaves *L*, `rotated_at` and
  `grace_used` unchanged.

**Issuance:**

- Each of the eight sign-in paths creates a session with the right `origin`,
  `remember_me` and `expires_at`, and returns tokens carrying its `sid`. The
  three LTI launches get the 48-hour lifetime, the other learner paths 30 days,
  and admin sign-in 7 days.
- Each verifier rejects every other kind of token: access as refresh, refresh
  as access, admin as learner, learner as admin, agent as either, and either
  as agent.
- **Sign-in overlapping a password change:** sign-in verifies the old password,
  a concurrent `changePassword` commits, then sign-in takes the lock. It is
  refused, and no session is created.
- Sign-in against a disabled account, or after `session_version` changed, is
  refused under the lock.
- Admin sign-in ends the session it replaces, including across two admin
  accounts. If that end fails, the new session is rolled back.
- Learner sign-in leaves the previous session live.

**Revocation:**

- Each `endAllSessions` caller increments `session_version` and ends every live
  session atomically with its account change. A failure rolls back both.
- `unlinkLtiIdentity` ends sessions only when it changes the row, and not when
  it's a no-op or a version conflict.
- Re-enabling an account doesn't revive its sessions.
- Deleting an account removes its sessions.
- Google and GitHub unlink leave sessions alone.

**Access verification:** a live session is `valid`. An ended session, a stale
version, a disabled account or a passed absolute deadline each give `ended`.
An expired token needs no database read. A database error gives
`ERR_DATABASE`, never `ended`. Tokens with the wrong `typ` or `dom` are
`invalid`.

**Agent:** a renewal after `session_version` changes returns
`ERR_UNAUTHORIZED`. Without a change, renewal succeeds. A token without `sv`
is rejected.

**Cleanup:** a row is pruned only after it has been unusable for longer than
the retention period. Live rows are never pruned.

Host tests (`pnpm -F @modulus-learning/host-tanstack-start test`):

- `classifySession`: every row of the [Session States](#session-states) table,
  including `unavailable`.
- `boundaryDecision` and `boundaryResponse`: every decision is marked, and the
  hint header is present when known.
- `sendWithRenewal`: marked `unauthorized` throws `SessionEndedError` with a
  hint. Marked `unavailable` throws `SessionUnavailableError` and doesn't
  renew. An unmarked 401 passes through. Replay still requires `renew`.
- `recoveryFor`: every row of its table.
- `bootstrapStep`, `resolveGuardedSession` and the layout and route guards: a
  framed user never reaches sign-in, an LTI-hinted user gets relaunch at top
  level, and `unavailable` always gets retry.
- Sign-in page backstop: a framed render shows relaunch.
- `samePrincipal` and cross-tab notices: a learner relaunch as the same user is
  not a change. A second admin session is. Sign-out always flags.
- `signOutDomain`: clears cookies whether core succeeds or fails, and reports
  `confirmed` accordingly.

Gradebook session HTTP suite (`pnpm test:session`): end to end against the
built server, covering sign-in, sign-out followed by refresh with the copied
cookie (refused), a password change followed by the old access cookie
(refused on the next request), and a revoked session inside a framed request
(`Sec-Fetch-Dest: iframe`) rendering relaunch.

## Delivery

The order the implementation plan will expand. Each step leaves `pnpm run ci`
green.

1. **Schema and configuration.** The columns, tables, enums, indexes,
   the removal of `agent_refresh_tokens`, the migration and the settings.
2. **Core session service.** `decideRefresh` with its unit tests, then the
   issuer, refresher, revoker and `checkAccess`, with integration tests.
3. **Issuance paths.** Move all eight sign-in paths onto `SessionIssuer`. Add
   the new token claims.
4. **Revocation callers.** `endAllSessions` in the six operations above, with
   `unlinkLtiIdentity`'s update and the revocation in one transaction.
5. **Agent `sv`.**
6. **Cleanup.**
7. **Host verification and failure contract.** `checkAccess` in
   `context.ts`, the new session states, the marked boundary, and the replay
   errors.
8. **Host recovery.** `recovery.ts`, its callers, and the sign-in page
   backstop.
9. **Host identity, sign-out and password flows.** Principals, cross-tab
   notices, `signOutDomain`, the password-change redirects and admin sign-in
   replacement.
10. **Public entry point.** Remove the learner and admin verifiers from
    `@modulus-learning/core/tokens`.
11. **Documentation and release.** Update `docs/12-authn-authz.md` (sessions,
    revocation, and removing the agent refresh-token note),
    `docs/11-data-model.md` (the new tables, and removing `agent_refresh_tokens`),
    `docs/15-agent.md`, `docs/21-security-and-privacy.md`,
    `docs/19-deployment.md` (new variables and the stopped-instance upgrade)
    and `.env.example`. Add a changeset that names the breaking change to
    `core/tokens`.

The new token shapes break the current host, so steps 1–10 can't ship
separately. They land on one feature branch and merge into `develop` together.

## Trade-Offs and Alternatives

- **A row per token** (as Byline keeps, hashed). Rejected: the generation
  counter gives replay detection without one, and per-token rows would multiply
  the learner table's growth. Investigation uses the session row and the logs.
- **`sv` in access tokens.** Rejected: see [Token Claims](#token-claims).
- **Signature-only access verification for learners**, to save a read per
  request. Rejected in the analysis: a stolen learner access token would keep
  its full 10 minutes after any revocation. Agent traffic doesn't go through
  this check, so the read applies to page and server-function traffic only.
- **Grace for admins.** Rejected: see [Settled Decisions](#settled-decisions).
- **Sliding lifetime with no cap**, as in Byline. Rejected for the reasons in
  Settled Decisions.
- **Inferring an LTI session from framing alone.** Rejected: instructors are
  advised to open Modulus in a new tab, so many LTI sessions are top-level. The
  signed `origin` claim is the reliable signal, and framing decides only what
  the page can usefully show.
- **Keeping the learner and admin verifiers in `core/tokens`, documented as
  signature-only.** Rejected: they look complete and aren't.

## Honest Notes & Open Questions

- **Sign-out doesn't reach open activity tabs.** An activity tab that is
  already authorized keeps writing progress until it is reloaded or closed, or
  the account is revoked account-wide. Every LTI launch creates its own
  session, and learner sign-in doesn't end the session it replaces, so binding
  agent tokens to `sid` alone wouldn't cover it either. The shape discussed in
  review was that a same-user launch continues the existing session, which
  would let sign-out stop every tab in one browser. It is deferred and needs
  its own design. Until then, the docs say plainly that signing out of Modulus
  doesn't stop activity tabs that are already open.
- **Signing out of Canvas reaches Modulus not at all.** LTI has no sign-out
  signal. No design here changes that.
- **Learner sessions pile up.** Without replacement, every launch leaves a
  session live until it expires. The 48-hour LTI lifetime and the cleanup
  bound that (see [Cleanup](#cleanup)), but watch the table's size on the first
  real deployment. The deferred "same-user launch continues the session" design
  would fix this at the root, with one session per browser.
- **The 48-hour LTI lifetime affects direct visits.** A student who comes back
  to a Ximera activity from a bookmark, not through Canvas, more than 48 hours
  after their last launch gets `access_denied` from the agent's authorization
  and has to relaunch from Canvas.
- **The agent's `access_denied` path.** Once revocation is in place, more agent
  authorizations will end in `access_denied` (from
  `modules/agent/handlers/authorize.server.ts`). How the agent presents that to
  a learner is worth a look, but it is outside this specification.
- **`Sec-Fetch-Dest` support.** Current Chrome, Firefox and Safari send it. If
  it's missing, server-rendered framed pages fall through to the sign-in page,
  where the client-side backstop shows relaunch instead.
- **Failed-sign-in throttling** remains a separate item, as in the analysis.

## Where to go next

- [Session Management Review](./2026-10-30-session-management-review-analysis.md):
  the analysis and its review record.
- [Admin LTI Identity Unlink Plan](./2026-11-10-admin-lti-identity-unlink-plan.md):
  the unlink behaviour this specification extends.
- `docs/12-authn-authz.md` § "Host Sessions: Verification and Explicit
  Renewal": today's host session model.
- bylinecms.dev `docs/07-auth-and-security/01-authn-authz.md`: the reference
  model.
