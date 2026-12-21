# Revocable Sessions

Date: 2026-12-11. Revised 2026-12-12 after an independent review.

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
5. **Outages are never sign-outs.** A database failure during verification or
   renewal is reported as unavailable. It never clears cookies, never changes
   account state, and never sends anyone to sign-in or the relaunch message.
   This binds every caller that reads session state, not only the session
   middleware. See [Outages Outside the Session
   Middleware](#outages-outside-the-session-middleware). The one exception is
   an explicit sign-out. The user asked to leave, so the cookies are cleared
   anyway and the sign-out is reported as unconfirmed. See
   [Sign-Out](#sign-out).
6. **Only the session middleware's responses carry session meaning.** The
   browser acts only on responses marked with `x-modulus-auth-boundary`. A 401
   from a business handler is just an error.
7. **Personal data stays where it is today.** Session logs and events carry
   internal ids only (session id, user id, admin id). Tokens carry no personal
   data beyond what they carry today, and none of the new claims is personal
   data. [Token Claims](#token-claims) lists every personal field, token by
   token. Activities receive only the opaque user id and the display name, as
   the repository's standing rule requires.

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

**Personal data in tokens.** This design adds none. The new claims (`typ`,
`dom`, `sid`, `gen`, `origin`, `sv`) are internal ids, counters and types.
The personal fields the tokens already carry are unchanged:

| Token | Personal fields | Who holds it |
|---|---|---|
| Learner access | `user.full_name`, the display name | The learner's own browser, in an `HttpOnly` cookie |
| Learner refresh | none | The same |
| Admin access | The existing `user` object: `email`, `given_name`, `family_name` (`modules/admin/session/schemas.ts`) | The admin's own browser, in an `HttpOnly` cookie |
| Admin refresh | none | The same |
| Agent access | `user.full_name`, the display name | The activity page. The display name and the opaque user id are what activities may receive. No email, institutional id or gradebook data. |

Trimming the admin `user` object is outside this specification.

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
verified. The observed `session_version` must come from **the read that
established the account's identity**: the lookup by the credentials. A later
read, or a write that returns the row, can carry a version set by a revocation
the identity check never saw, and would let issuance pass the check below.
Then, in one transaction:

1. Lock the account row.
2. **Revalidate.** The account exists and is enabled. `session_version` equals
   the observed value. For password sign-in, the stored hash equals the
   verified hash. For an LTI launch, the account's `lti_iss` and `lti_sub`
   still equal the launch's issuer and subject. If any check fails, refuse
   with `ERR_UNAUTHORIZED` and change nothing. This blocks a sign-in that
   verified the old password and then waited out a concurrent password change,
   and a launch that resolved an identity an administrator then unlinked.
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

**LTI sign-in.** `signInLti` (`modules/app/session/services/lti-sign-in.ts`)
resolves the account in one of four ways: by issuer and subject
(`findUserByLtiId`), by email (`findUserByEmail`), by creating it
(`createLtiUserIfAbsent`), or by adopting the row a concurrent launch created.
The observed `session_version` comes from that resolving read. It does not
come from the rows that `linkLtiIdentity` or `updateUser` return afterwards,
because an unlink that commits between resolution and bookkeeping would show
up in those rows. `SignInResult` carries the observed version to the launch
handlers in `launch.ts`, which pass it to `SessionIssuer.issue`.

The first-link path, where an account found by email has no LTI identity yet,
needs nothing extra. Linking doesn't change `session_version`. An unlink that
commits after the link increments it, and issuance then refuses. The identity
check under the lock covers both paths in any case.

### Rotation

Refresh (`SessionRefresher.refresh`, behind the existing `refreshTokens`
commands) runs these steps in order. Steps 1–3 touch no state and read no
database.

1. **Verify the token.** Signature, `aud`, `iss`, `typ: 'refresh'` and the
   expected `dom`. Expiry is checked in step 3, not here. Any failure returns
   `ERR_UNAUTHORIZED` (`terminal`) with no hint.
2. **Read the claims.** `sid`, `gen` (*t*), the account id and, for learners,
   `origin`. A missing or malformed claim returns `terminal` with no hint.
3. **Check expiry.** If `exp` has passed, return `terminal` with the token's
   `origin` as the hint, and stop. An expired token can supply a recovery hint
   and nothing else: it never renews, and it causes no state change. This is
   the normal way an LTI session ends. A refresh token's expiry is capped at
   the session's `expires_at`, so once a 48-hour session runs out, its refresh
   token has expired too. Without this step, a learner outside the Canvas
   frame would lose the relaunch hint at exactly the moment it matters.
   Ending a session uses the same rule: signature checked, expiry ignored (see
   [Ending Sessions](#ending-sessions)).
4. **Lock** the account row (by the token's account id), then the session row.
5. **Check, in this order.** The first match decides:

| Condition | Result | State change |
|---|---|---|
| No session row, or it belongs to another account | `terminal` | none |
| Account missing or disabled | `terminal` | none |
| Session ended, or its `session_version` ≠ the account's | `terminal` | none |
| `now ≥ expires_at` | `terminal` | end, `expired` |
| *t > L* | `terminal` (logged as an error) | end, `replay` |
| *t = L* | **rotate** | *L* → *L + 1*, `rotated_at = now`, `grace_used = false` |
| *t = L − 1*, learner, `now − rotated_at < grace`, `grace_used = false` | **grace** | `grace_used = true`. *L* and `rotated_at` don't change. |
| *t = L − 1*, otherwise (including every admin) | `terminal` | end, `replay` |
| *t < L − 1* | `terminal` | end, `replay` |

6. On rotate or grace, read abilities and sign a pair at the session's (new)
   *L*. Update `refresh_expires_at`. Commit, then return the pair.

The grace comparison is strict (`<`). With
`USER_SESSION_REFRESH_GRACE_SECONDS=0` no request gets grace, not even one at
the same instant as the rotation, so `0` really does make learners strict.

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
- **A retry within the window after a lost response succeeds** for learners,
  provided the grace setting is positive and the predecessor token hasn't
  expired in the meantime. With the default settings a refresh token's expiry
  is the session's `expires_at`, so the second condition matters only at the
  very end of a session, which is ending anyway. For admins, the retry ends
  the session.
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
| Valid signature, not expired | One indexed read joining the session row and the account | `valid` (payload, `expires_at_ms`, the session's `session_version`) if the session is live, otherwise `ended` (`origin`) |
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

- **Authorization codes carry the version too.** `createAuthCode`
  (`modules/agent/auth/services/agent-auth.ts`) stores on the code the
  `session_version` of the learner session that authorized it, in a new
  column `agent_auth_codes.session_version integer not null`. The version
  reaches core from `checkAccess`'s `valid` result, through the host's
  `toUserRequestContext` and `UserAuth`. A live session's version always
  equals the account's, so this is the account's version at the moment the
  learner's session was verified.
- `claimAuthCode` compares the code's version with the user's current
  `session_version`. A mismatch gives `ERR_UNAUTHORIZED`, so a code
  authorized before a password change, a reset, `setPassword`, disablement or
  an unlink can't be exchanged after it. Codes live for 5 minutes, so this
  window is narrow, but without the check the exchange would stamp the *new*
  version into the token, and that token would keep renewing.
- The token's `sv` is the code's version. A revocation that commits between
  the comparison and the token's signing leaves a token carrying the old
  version, and it fails at its first renewal, about 60 seconds later. That is
  the same bound every other agent token has.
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
| `USER_SESSION_REFRESH_GRACE_SECONDS` | `30` | Learner grace window. A non-negative integer. Grace applies only while `now − rotated_at` is strictly less than this, so `0` makes learners strict too. |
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

`renewSession` in `renewal.ts` maps an `unavailable` snapshot to `transient`.
Today any state that is neither `valid` nor `renewable` becomes `terminal`
(`renewal.ts:48`), and that rule would otherwise turn an outage into a
sign-out.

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

### Outages Outside the Session Middleware

`enforceSession` (`lib/server-fn.server.ts`) answers an `unavailable` state
with the marked 503 before any gated handler runs. Several callers read
session state without going through it, and today each treats every state
other than `valid` as "no session". Under revocation, that would make a
database outage look like a sign-out, which breaks Contract 5. Each changes as
follows:

| Caller | Today, for any state other than `valid` | During an outage, after |
|---|---|---|
| `getCoreUserRequestContext` / `getCoreAdminRequestContext` (`lib/core/start-adapter.ts`) | returns `undefined` | throws `SessionUnavailableError`. Gated server functions never see this, because `enforceSession` has already answered. The callers below do. |
| Agent authorization (`modules/agent/handlers/authorize.server.ts`) | redirects with `error=access_denied` | redirects with `error=temporarily_unavailable` (RFC 6749 §4.1.2.1). The agent already treats `access_denied` as an ended session (`apps/agent/src/core/auth.ts`) and any other listed error as a failure, so no agent change is needed. |
| OAuth callback (`modules/app/session/oauth-callback.server.ts`) | treats the learner as signed out, so a Google or GitHub link becomes an ordinary sign-in | stops before calling `signInGoogle` or `signInGithub` and redirects to the source with `error=unavailable`. Nothing is linked, created or signed in. |
| Legacy session endpoint (`server-routes/auth/session.ts`) | 200 with `null` | 503 with the same `no-store` headers and no body |
| Session snapshots (`modules/{app,admin}/session/session-state.ts`) | `session: null` | gain `unavailable: true`. Every consumer checks it before reading `null` as signed out: `resolveGuardedSession` (above), the `_forms` layout (`routes/$lng/_forms/route.route.tsx`) and the LTI launch route (`routes/lti/launch/$activity_id.route.tsx`) |
| Deep-link activities route (`server-routes/lti/deep-link/activities.ts`) | 401 `Not authenticated` | 503 |
| `requireSession` (`lib/server-fn-guards.ts`) | 401 | the boundary's marked 503 |

The rule behind the table: code that reads session state must handle
`unavailable` explicitly. Code that tests `status === 'valid'` and treats
everything else as anonymous is the pattern to remove. The implementation plan
checks every caller of `getUserSessionState` and `getAdminSessionState` against
this rule, not only the ones listed here.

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

- `Principal` (`lib/session/principal.ts`) becomes a union by domain:
  `{ domain: 'user'; userId }` or `{ domain: 'admin'; userId; sessionId }`.
  The admin `sessionId` is required, not optional. `principalOf('admin',
  session)` fills it from the access token's `sid`, which the admin token
  schema requires.
- `samePrincipal` compares domain and user id, and for admins `sessionId` as
  well. An admin principal that arrives without a `sessionId`, such as a
  malformed cross-tab notice, matches nothing. Comparing the session only
  "when both carry one" would let a missing id match any session for that
  admin. A learner relaunch as the same user is continuity, while a second
  admin sign-in, even as the same admin, is a change. Rotation keeps `sid`, so
  renewal is never a change.
- The same comparison applies at the request boundary (`boundaryDecision`) and
  when a renewal's principal is compared with the page's. The boundary's one
  existing exemption stays as it is and is stated here so it isn't mistaken
  for a gap: a server function invoked during server rendering (handler type
  `ssr`) has no page yet and isn't asked for an expected principal.
- `notifySessionAction` (`lib/session/coordination.ts`) posts
  `{ type: 'session-changed', principal }`, where `principal` is the sender's
  new principal or `null` after sign-out. A receiver flags a change only if
  `samePrincipal` with its own principal is false. Sign-out always flags. The
  principal is an opaque id on a same-origin channel, not a credential.
- `session-identity.tsx` follows the same rule.

### Sign-Out

`signOutDomain` (`lib/session/password-sign-in.server.ts`) becomes:

1. Call `core.{app,admin}.session.endSession` with the refresh cookie, then
   again with the access cookie, so a malformed, stale or mismatched refresh
   cookie never leaves the session behind the access cookie live. When both
   name the same session the second call ends nothing. An `ERR_DATABASE` or a
   failure stops at once.
2. Clear the cookies **whatever the result**, by the deletion rule below. This
   is the one exception to Contract 5.
3. Return `{ redirectTo, confirmed }`. `confirmed` is false only when core
   returned `ERR_DATABASE` or failed outright. `redirectTo` is `/`, or
   `/?signed_out=unconfirmed` when `confirmed` is false.

**Where the unconfirmed result is shown.** The browser wrapper
(`completeSignOut` in `framework/index.tsx`) navigates to `redirectTo` as soon
as the server function returns, so the page that signed out can't show
anything. The destination shows the notice instead, when the `signed_out`
parameter is present: the browser is signed out, but the server couldn't
confirm it, so change your password if the device is shared. A query
parameter works where a flash cookie might not, because it doesn't depend on
the browser accepting a cookie in a cross-site frame. The learner and admin
sign-out server functions (`modules/{app,admin}/session/sign-out.ts`) pass
`redirectTo` and `confirmed` through.

**Deleting cookies.** A deletion is a `Set-Cookie` with the same name, `Path`,
`SameSite`, `Secure` and `HttpOnly` as the write that set the cookie, and an
expiry in the past. A new `sessionCookieDeletes(access, refresh)` in
`lib/session/cookies.ts` builds them from the same settings that
`sessionCookieWrites` uses. Every session cookie deletion goes through it:
`clearSession` in `password-sign-in.server.ts`, which serves sign-out and the
password-change flows below.

Today `clearSession` passes only `{ path: '/' }`. A cookie written without a
`SameSite` attribute is treated as `Lax`, and RFC 6265bis has the browser
ignore a `Lax` or `Strict` cookie set by a response to a cross-site request.
Inside the Canvas iframe, where the session cookies have to be
`SameSite=None; Secure`, today's sign-out therefore leaves the cookies in
place. The LTI launch handler already deletes its state cookie with explicit
attributes (`modules/lti/handlers/launch.server.ts`). The plan checks the other
deletion sites (`lib/server-request.ts`, and the flash cookie in
`server/start.ts`) and moves any that delete a `SameSite=None` cookie onto the
same rule.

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
  `database/schema/index.ts`. The same migration adds
  `agent_auth_codes.session_version` and deletes every row in
  `agent_auth_codes` first, so no code without a version survives the
  upgrade. Codes last 5 minutes, and instances are stopped for the upgrade
  anyway, so nothing of value is lost.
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
session and a stale `session_version`. Grace boundaries: just inside the
window gets grace, and exactly `rotated_at + grace` is replay. With grace set
to `0`, a predecessor presented at the same instant as the rotation is replay.

Every refresh test that involves grace sets a positive grace explicitly rather
than relying on the default.

**Refresh:**

- Rotation advances *L* and returns a pair at *L + 1*. Then the old token is
  replay and ends the session: for an admin at once, and for a learner once
  the grace window has passed or grace for that generation has been used.
- An expired refresh token returns `terminal` with its `origin` as the hint.
  It reads no database and changes no state. A learner LTI session presented
  after its `expires_at` gives the `lti` hint.
- A token with a bad signature, the wrong `typ` or `dom`, or a missing claim
  returns `terminal` with no hint.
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
- **LTI launch racing an unlink:** the launch resolves the account by issuer
  and subject, an administrator's unlink commits, then the launch's
  bookkeeping and issuance run. Issuance is refused and no session is created,
  even though the row the bookkeeping returned carries the new version. The
  same holds on the first-link path (account found by email, then linked) when
  the unlink commits after the link.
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
is rejected. An authorization code created before an account-wide revocation
can't be exchanged after it. Without a revocation, the exchange succeeds and
the token's `sv` is the code's version.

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
  not a change. A second admin session is. An admin principal without a
  `sessionId` matches nothing. Sign-out always flags.
- `boundaryDecision`: an admin request whose expected principal names another
  session is `changed`. An `ssr` handler stays exempt.
- `renewSession`: an `unavailable` snapshot is `transient`, never `terminal`.
- Every row of [Outages Outside the Session
  Middleware](#outages-outside-the-session-middleware). In particular, the
  OAuth callback during an outage calls neither sign-in command and changes no
  account, and agent authorization answers `temporarily_unavailable`, not
  `access_denied`.
- `signOutDomain`: clears cookies whether core succeeds or fails, with
  deletions whose `Path`, `SameSite`, `Secure` and `HttpOnly` match the
  writes, and reports `confirmed` accordingly. An unconfirmed sign-out
  redirects with `signed_out=unconfirmed`, and the destination shows the
  notice.

Gradebook session HTTP suite (`pnpm test:session`): end to end against the
built server, covering:

- sign-in, then sign-out followed by refresh with the copied cookie (refused);
- a password change followed by the old access cookie (refused on the next
  request);
- a revoked session inside a framed request (`Sec-Fetch-Dest: iframe`)
  rendering relaunch;
- sign-out's `Set-Cookie` deletions carrying `SameSite=None; Secure` when the
  session cookies are configured that way;
- an LTI session past its `expires_at`, at top level with only the refresh
  cookie left, rendering relaunch rather than plain sign-in.

## Delivery

The order the implementation plan will expand. Each step leaves `pnpm run ci`
green.

1. **Schema and configuration.** The columns, tables, enums, indexes,
   the removal of `agent_refresh_tokens`, the migration and the settings.
2. **Core session service.** `decideRefresh` with its unit tests, then the
   issuer, refresher, revoker and `checkAccess`, with integration tests.
3. **Issuance paths.** Move all eight sign-in paths onto `SessionIssuer`. Add
   the new token claims. Capture the observed version at identity resolution,
   including in `signInLti`, and add the LTI identity check under the lock.
4. **Revocation callers.** `endAllSessions` in the six operations above, with
   `unlinkLtiIdentity`'s update and the revocation in one transaction.
5. **Agent `sv`.** On authorization codes and on agent tokens.
6. **Cleanup.**
7. **Host verification and failure contract.** `checkAccess` in
   `context.ts`, the new session states, the marked boundary, the replay
   errors, and every caller in [Outages Outside the Session
   Middleware](#outages-outside-the-session-middleware).
8. **Host recovery.** `recovery.ts`, its callers, and the sign-in page
   backstop.
9. **Host identity, sign-out and password flows.** Principals, cross-tab
   notices, `signOutDomain` with attribute-matched cookie deletion and the
   unconfirmed notice, the password-change redirects and admin sign-in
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
  a learner is worth a look, but it is outside this specification. An outage
  now gives `temporarily_unavailable` instead, which the agent reports as a
  failure rather than an ended session. Whether it should retry on its own is
  also outside this specification.
- **Sign-out inside Canvas may not work today.** The cookie deletion fix in
  [Sign-Out](#sign-out) follows from the cookie rules rather than from an
  observed failure. The HTTP suite pins the attributes. Confirming the
  behaviour in a real Canvas iframe is worth doing once, on staging.
- **`Sec-Fetch-Dest` support.** Current Chrome, Firefox and Safari send it. If
  it's missing, server-rendered framed pages fall through to the sign-in page,
  where the client-side backstop shows relaunch instead.
- **Failed-sign-in throttling** remains a separate item, as in the analysis.
- **Linking a provider doesn't ask the learner to sign in again, and the link
  survives a password reset.** Someone holding a stolen learner session can
  link their own Google or GitHub account and sign back in through it after
  the victim resets the password. A narrower race sits inside this: core reads
  the linking session (`requireLinkSession`), then writes the provider id in a
  separate statement, so a revocation that commits between the two stops the
  new session but leaves the provider linked. Closing the race needs the
  provider write and the session issue in one transaction under the account
  lock. Both are deferred to GitHub issue #19.
- **An account link isn't tied to the session that started it.** The OAuth
  state cookie carries only the CSRF token and Remember me, so the callback
  decides from whatever learner session exists when the provider sends the
  learner back. If another learner signed in meanwhile, the provider is linked
  to them. If the access cookie expired during the provider's consent screen,
  the state is `renewable`, not `valid`, and the link becomes a plain sign-in,
  which can create a second account. This predates revocable sessions and is
  tracked as GitHub issue #20.
- **Public-page renewal ignores an outage.** On the public and forms layouts,
  a `renewable` snapshot renders as signed out and leaves renewal to
  `SessionRecovery` (`lib/session/session-recovery.tsx`). If that renewal hits
  an outage, the `transient` outcome is dropped: the page stays signed out with
  no retry. This is a gap in Contract 5 (outages are never sign-outs). The fix is
  a transient state that shows a retry notice, tested with an expired access
  cookie, a valid refresh cookie and the database down.

## Where to go next

- [Session Management Review](./2026-10-30-session-management-review-analysis.md):
  the analysis and its review record.
- [Admin LTI Identity Unlink Plan](./2026-11-10-admin-lti-identity-unlink-plan.md):
  the unlink behaviour this specification extends.
- `docs/12-authn-authz.md` § "Host Sessions: Verification and Explicit
  Renewal": today's host session model.
- bylinecms.dev `docs/07-auth-and-security/01-authn-authz.md`: the reference
  model.
