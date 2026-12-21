---
title: "Authentication & Authorization"
path: "authn-authz"
summary: "How Modulus answers 'who are you?' and 'what may you do?' for its three actor types — learners, administrators, and instrumentation agents — covering the RS256 JWT layer, revocable per-actor sessions with rotation, replay detection and absolute lifetimes, the host's verification, renewal and recovery rules, ability-based authorization, and the agent's OAuth 2.0 + PKCE flow, including the fixed branch ordering of the authorization endpoint, the syntactic `redirect_uri` gate, the canonical activity lookup that stays separate from the exactly-compared OAuth protocol values, and the sitewide allowlist check that admits an activity URL."
---

# Authentication & Authorization

Modulus answers two questions on every protected call: **who are you?**
(authentication) and **what are you allowed to do?** (authorization). It answers
them separately for three kinds of caller — *learners*, *administrators*, and
*instrumentation agents* — and keeps those three apart all the way down, from the
database tables ([DATA-MODEL](./11-data-model.md)) through to the command boundary
([CORE-COMPOSITION → The Command Pattern](./10-core-composition.md#the-command-pattern)).

This document assumes the actor model from
[ARCHITECTURE → Three Actor Domains](./09-architecture.md#4-three-separate-actor-domains).

## The Three Actors

| Actor | Domain | Auth object | Request context | Identity source |
| --- | --- | --- | --- | --- |
| Learner | `app` | `UserAuth` | `UserRequestContext` | `users` (password / Google / GitHub / LTI) |
| Administrator | `admin` | `AdminAuth` | `AdminRequestContext` | `admin_users` (password) |
| Agent | `agent` | `AgentAuth` | `AgentRequestContext` | a `users` row, via OAuth + PKCE, scoped to one activity and academic scope |

The auth objects (`packages/core/src/lib/auth.ts`) are small value classes the
host constructs per request and threads into core through the context:

```ts
class UserAuth  { constructor(readonly id: string, readonly abilities: string[],
                              readonly sessionVersion: number) {} }
class AdminAuth { constructor(readonly admin_id: string, readonly admin_abilities: string[]) {} }
class AgentAuth { constructor(readonly user_id: string,
                              readonly activity_id: string,
                              readonly scope_id: string,
                              readonly renew_after: number,
                              readonly sv: number) {} }
```

`UserAuth` and `AdminAuth` carry the actor's id plus the abilities granted to
them, and expose `assertAbilities()` / `assertAdminAbilities()` (used by the
command wrapper). `UserAuth` also carries the session version of the verified
learner session, which an agent authorization code records. `AgentAuth` is
deliberately leaner: an opaque user id, one activity, one scope label, a renewal
hint, and the session version `sv` — no abilities and no PII (see
[the agent flow](#the-agent-flow-oauth-20--pkce)).

## The JWT Layer

All three actors authenticate with **RS256-signed JWTs**, produced and verified
by two services in `lib/jwt/services.ts` built on [`jose`](https://github.com/panva/jose):

- **`JWTSigner`** — imports the PKCS#8 private key once at construction
  (`JWTSigner.create`), then `sign(payload, 'access' | 'refresh')` stamps
  `iat`/`exp` (from `config.jwt.expires`), `aud`, and `iss` and returns the token
  plus its absolute expiry.
- **`JWTVerifier`** — imports the SPKI public key once, then `verify(token,
  schema)` checks signature, issuer, and audience, and **validates the payload
  against a Zod schema**. It returns a discriminated result rather than throwing:

  ```ts
  type JWTVerificationResult =
    | { status: 'valid'; payload; expires_at_ms }
    | { status: 'expired'; payload }
    | { status: 'missing' | 'bad_payload' }
    | { status: 'invalid'; error }
  ```

  An `expired` result still carries the payload. `jose` checks the signature,
  issuer and audience before the expiry, and the verifier returns the payload
  only if it also passes the schema, so a caller that deliberately ignores the
  expiry — ending a session, or reading a recovery hint — reads authentic
  claims. An expired token whose payload fails the schema is `bad_payload`.
  The agent verifier on the public `tokens` entry point doesn't pass the claims
  on: an expired agent token is `{ status: 'expired' }` with no payload, so
  `payload` is present only when `status` is `valid`.

Two things follow from this design:

1. **One signing keypair, many payload shapes.** Core composes a single
   `jwtSign` / `jwtVerify` pair from `config.jwt` (see
   [CORE-COMPOSITION → Initialization](./10-core-composition.md#putting-it-together-initialization)).
   What distinguishes a learner token from an admin token from an agent token is
   an explicit type claim, `typ` (`access`, `refresh` or `agent`), and for
   learner and admin tokens a domain claim, `dom` (`user` or `admin`). Each
   actor's payload schema requires its own literals, so a token minted for one
   actor fails validation when parsed as another, whatever later edits do to the
   rest of the shapes.
   LTI message signing uses a *separate* keypair (`config.lti.jwks`) — see
   [LTI](./13-lti.md).
2. **Agent verification is decoupled from the full core graph.** A small
   standalone registry (`public/tokens.ts`, exported as
   `@modulus-learning/core/tokens`) composes just the agent verifier, so a host
   can validate an agent bearer token without a database pool or the full
   service graph. The host uses it through `getCoreTokenVerifiers`
   (`packages/host-tanstack-start/src/lib/core/instance.ts`). Learner and admin
   sessions are checked with core's `session.checkAccess` commands, which read
   the session row.

## Sessions & Token Refresh

A learner or admin **session** is a row in core's database that a pair of tokens
points at. Learner sessions live in `user_sessions` and admin sessions in
`admin_sessions`; the two tables have the same shape and are described in
[DATA-MODEL → Sessions](./11-data-model.md#9-sessions). Every sign-in creates a
row, every refresh is checked against it, and ending the row ends the session
for every token that names it. The agent session is different and is covered
[below](#the-agent-flow-oauth-20--pkce).

The shared implementation lives in `packages/core/src/lib/sessions/`, and each
domain's session module (`modules/app/session`, `modules/admin/session`) binds it
to its own table and token shapes:

| Piece | Responsibility |
| --- | --- |
| `SessionIssuer.issue` | Create a session and sign its first token pair. |
| `SessionRefresher.refresh` | Rotate a refresh token, or refuse it. |
| `SessionRevoker.endSession` / `endAllSessions` | End one session, or every session on an account. |
| `SessionVerifier.checkAccess` | Decide whether an access token's session is still live. |
| `decideRefresh` | The pure rotation rule that `refresh` applies under its locks. |

Each domain exposes these through its commands: `signInPassword` (and, for
learners, `signInGoogle` and `signInGithub`), `refreshTokens`, `endSession`, and
`checkAccess`.

### Session Tokens

Every token names its kind and its domain, and each verifier requires its own
values, so one kind of token is never accepted as another (RFC 8725 §3.11):

| Token | Claims, in addition to `iat`, `exp`, `aud`, `iss` |
| --- | --- |
| Learner access | `typ: 'access'`, `dom: 'user'`, `sid`, `origin`, `user: { id, full_name? }`, `abilities` |
| Learner refresh | `typ: 'refresh'`, `dom: 'user'`, `sid`, `gen`, `user_id`, `origin` |
| Admin access | `typ: 'access'`, `dom: 'admin'`, `sid`, `user`, `abilities`, `provider: 'admin_session'` |
| Admin refresh | `typ: 'refresh'`, `dom: 'admin'`, `sid`, `gen`, `admin_user_id` |

`sid` is the session id, and `gen` the refresh generation the token was issued
at. `origin` records how a learner session started: `lti`, `password`, `google`,
`github`, or `registration`. It is signed into learner tokens so that the host
can tell an LTI session from any other without a database read. Abilities are
baked into the access token, so an ability check needs no database read, and an
ability change reaches a session at its next refresh.

An access token expires at the earlier of now plus `API_JWT_ACCESS_TOKEN_EXPIRES_IN`
and the session's absolute deadline. A refresh token expires at the earlier of
now plus `API_JWT_REFRESH_TOKEN_EXPIRES_IN` and that deadline. The refresh cookie
outlives the browser session only when the session was created with
"remember me".

### Issuing a Session

Every sign-in path calls `SessionIssuer.issue`:

| Path | `origin` | Remember me |
| --- | --- | --- |
| Learner password sign-in (`PasswordSignInService`) | `password` | from the form |
| Google or GitHub sign-in | `google` / `github` | from the form |
| Google or GitHub account link | `google` / `github` | from the linking session |
| Self-registration | `registration` | no |
| LTI resource-link, deep-link and dashboard launches (`LtiSignInService`) | `lti` | no |
| Admin password sign-in | `password` | from the form |

`LtiSignInService` resolves an existing user by LTI `iss` and `sub`, else by
email (adopting the LTI identity onto that account), else **auto-provisions** a
new `users` row with `['everyone','instructor']` or `['everyone','learner']` by
the launch role — see [LTI](./13-lti.md).

Each account row carries a **session version**, `session_version`, which an
account-wide revocation increments. The sign-in service passes the version it
read when it established the account's identity. `issue` then locks the account
row and, before it writes anything, checks again that the account exists and is
enabled, that its version is unchanged, that the password hash is the one the
sign-in verified, and for an LTI launch that the account is still linked to the
launch's issuer and subject. A sign-in that verified the old password while a
password change committed is refused with `ERR_UNAUTHORIZED`.

An **account link** is a Google or GitHub sign-in made while a learner session
is live: the OAuth callback passes that session's `user_id` and `session_id`.
Just before it writes the provider id, the sign-in service reads the session
again (`requireLinkSession`). The session must still be live, belong to that
account, and be at the version the account read saw; otherwise nothing is
linked and no session is issued. The new session keeps the linking session's
Remember me, since the link form doesn't ask. A revocation that commits
between that read and the provider write still stops the new session, but the
link stays.

The new row starts at generation 1 with an absolute deadline, `expires_at`, of
48 hours for an LTI session, 30 days for any other learner session, and 7 days
for an admin. Lifetimes are measured from creation and never slide; they are
set by the variables in
[DEPLOYMENT → Sessions](./19-deployment.md#sessions). The tokens are signed
inside the transaction and returned only after it commits.

An admin sign-in that presents an earlier admin refresh cookie ends that session
with `end_reason = 'replaced'`. A learner sign-in never ends the session it
replaces: the browser's cookies are overwritten, and the earlier session stays
live until it expires. Agent tokens are bound to the account's session version,
not to a session, so ending one session would not by itself stop an open
activity tab; the choice is deliberate because a deferred design, in which a
same-user launch continues the existing session, would change how sessions are
replaced (see [Honest Notes](#honest-notes--open-questions)).

### Rotation and Replay

`refreshTokens` verifies the refresh token's signature and claims without a
database read, then locks the account and the session and applies
`decideRefresh`. With *t* the token's generation and *L* the session's, the
first matching row decides:

| Condition | Result | State change |
| --- | --- | --- |
| No session row, or it belongs to another account | refused | none |
| Account missing or disabled | refused | none |
| Session ended, or its version differs from the account's | refused | none |
| The absolute deadline has passed | refused | ends, `expired` |
| *t > L* | refused, logged as an error | ends, `replay` |
| *t = L* | **rotate** | *L* becomes *L + 1* |
| *t = L − 1*, a learner, within the grace window, grace unused | **grace** | grace marked used |
| *t = L − 1* otherwise, including every admin | refused | ends, `replay` |
| *t < L − 1* | refused | ends, `replay` |

Presenting a refresh token that has already been rotated is **replay**, and ends
the session. The one exception is a learner's retry after a lost response: within
`USER_SESSION_REFRESH_GRACE_SECONDS` (30 by default) of a rotation, the
predecessor token may renew once more. The grace pair carries the same
generation as the live one, so whichever rotates first makes the other stale and
the session never forks. Admins have no grace: a predecessor token always ends
the session.

A refusal carries public details that the host uses to choose what the user
sees next: the token's `origin`, read from the signed payload even after it has
expired, and `cause: 'replay'` when the refusal ended the session for replay.
An expired refresh token is refused without a database read and changes nothing.
A database failure is `ERR_DATABASE`, never a refusal.

### Ending Sessions

`endSession` ends one session. Sign-out presents the domain's refresh cookie,
then its access cookie, so a refresh cookie that names another session can't
leave the access cookie's session live; the signature is verified and the
expiry ignored. The result is `{ ended: true }` when a live session ended, and
`{ ended: false }` when the token named nothing live. Both are successes.

`endAllSessions` ends every session on an account. It runs inside the caller's
transaction, after the caller has locked the account: it increments
`session_version` and marks every live session ended with
`end_reason = 'account_revoked'`. These operations call it:

| Operation | Command |
| --- | --- |
| A learner changes or sets their password | `app.account.changePassword`, `app.account.setPassword` |
| An admin changes their password | `admin.account.changePassword` |
| An administrator sets a learner's password or disables the learner | `admin.users.updateUser` |
| An administrator sets an admin's password or disables the admin | `admin.adminUsers.updateAdminUser` |
| An administrator unlinks a learner's LTI identity | `admin.users.unlinkUserLtiIdentity` |

Re-enabling an account does not restore ended sessions. Deleting an account
deletes its sessions. Unlinking Google or GitHub, changing an email address, and
editing roles or abilities end no sessions; an ability change reaches the
session's access token at its next refresh.

### Access Verification

`checkAccess` answers whether an access token can still be used:

```ts
// packages/core/src/lib/sessions/verifier.ts
export type AccessCheck<TAccess> =
  | { status: 'valid'; payload: TAccess; expires_at_ms: number; session_version: number }
  | ({ status: 'ended' } & OriginHint)
  | ({ status: 'expired' } & OriginHint)
  | { status: 'invalid' }
```

It checks the signature, `typ` and `dom` first. A bad token is `invalid` and an
expired one `expired`, both without a database read. A token that passes is
checked with one indexed read of its session row joined to the account, and is
`valid` only while the session is **live**: not ended, before its deadline, at
the account's current session version, and with the account present and
enabled. A revoked session therefore stops working on its next request, not
when its access token expires. A database failure during the read is
`ERR_DATABASE`, which the host treats as unavailable, never as signed out.

Old sessions are pruned by the housekeeping worker once they have been unusable
for longer than `SESSION_RETENTION_SECONDS` (7 days by default), which keeps
ended sessions available for investigation.

## Host Sessions: Verification and Explicit Renewal

The gradebook keeps each session in two `HttpOnly` cookies — a short-lived access
token and a refresh token — and treats them under one rule: **handling a request
only ever verifies; renewing is a separate, explicit call.** No page render,
loader or server function refreshes a token as a side effect. A database outage
is never treated as a sign-out: it is reported as unavailable, it leaves cookies
alone, and the user is offered a retry.

### Verification

When a request reads the session for a domain (learner or admin), the host's
session reader (`lib/session/context.ts`) classifies it, at most once per
request. With an access cookie, it calls that domain's `checkAccess`. Without
one, it makes no call: the session is `renewable` if a refresh cookie is present
and `anonymous` otherwise
(`packages/host-tanstack-start/src/lib/session/state.ts`):

```ts
// packages/host-tanstack-start/src/lib/session/state.ts
export type SessionHint = { origin: 'lti' | 'other'; cause?: 'replay' }

export type SessionState<TSession> =
  | { status: 'valid'; session: TSession; expiresAtMs: number; sessionVersion: number }
  | { status: 'renewable' }
  | { status: 'anonymous'; hint?: SessionHint }
  | { status: 'unavailable' }
```

`renewable` means the access token is missing or expired and a refresh cookie is
present; nothing is written in response to it. An ended session is `anonymous`,
never renewable. The hint tells the host how the session started — `lti` or
`other`, the only distinction the browser ever sees — and whether it ended for
replay. `unavailable` means `checkAccess` failed. Every caller that reads session
state handles `unavailable` explicitly: the server-function gates answer with a
retryable 503, page guards show a manual retry, and the agent authorization
endpoint redirects with `error=temporarily_unavailable`.

### Renewal

Renewal is a dedicated server function per domain — `renewUserSession`
(`modules/app/session/renew.ts`) and `renewAdminSession`
(`modules/admin/session/renew.ts`). It calls core's `refreshTokens` and, on
success, writes the new cookie pair. Its outcome tells the browser what happened:

```ts
// packages/host-tanstack-start/src/lib/session/renewal.ts
export type RenewalOutcome =
  | { status: 'unchanged' | 'renewed'; principal: Principal }
  | { status: 'terminal'; hint?: SessionHint }
  | { status: 'transient' }
```

`terminal` means core refused the refresh token, and carries the refusal's hint
when core gave one. `transient` means the attempt failed for a reason worth
retrying, such as a network error or a database outage. **A failed renewal never
clears cookies**; only a sign-out or a successful password change does.

The browser coordinates renewals (`lib/session/coordination.ts`): one renewal per
domain at a time in each tab, extended across tabs with Web Locks where the
browser offers them, and sign-in and sign-out notices broadcast to other tabs
with `BroadcastChannel`. Each mechanism is feature-detected and degrades to the
in-tab queue, which matters inside an LMS iframe where storage may be partitioned
or denied. Coordination matters more than before: two tabs that both rotate the
same refresh token outside the grace window end their session as replay.

Renewal happens in three places:

- **On client navigation** into a protected layout, its guard renews in the
  browser before deciding. A `terminal` outcome goes to
  [recovery](#recovery-sign-in-or-relaunch); a `transient` one shows a manual
  retry instead of signing the user out.
- **On a server render** of a protected page with a renewable session, the
  server cannot renew on the browser's behalf, so it redirects to a small
  bootstrap page — `/auth/renew` (learner) or `/admin/renew` — which renews in the
  browser and returns to the page with a `_renewed=1` marker. If the session
  is still expired on that return, the renewed cookies didn't stick, so the
  page goes to [recovery](#recovery-sign-in-or-relaunch) instead of looping
  back to the bootstrap. If it is valid, the page redirects to the same URL
  without the marker, so a later reload renews normally.
- **On a server-function call** that meets an expired session — the renewal
  boundary, next.

### The Renewal Boundary

The session middleware (`appSessionMiddleware`, `adminSessionMiddleware`) verifies
the session *before* the server function's handler runs, and answers in one of
four ways without running it. Each answer is marked with the
`x-modulus-auth-boundary` header, and the browser acts only on marked
responses; a 401 from a business handler is an ordinary error:

| Answer | Status | When |
| --- | --- | --- |
| `renew` | 401, `x-modulus-auth-boundary: renew` | the session is renewable |
| `changed` | 409, `x-modulus-auth-boundary: changed` | the verified session is not the one the page expects |
| `unauthorized` | 401, `x-modulus-auth-boundary: unauthorized` | there is no usable session; `x-modulus-session-hint: lti` or `other` carries the hint when one is known |
| `unavailable` | 503, `x-modulus-auth-boundary: unavailable` | `checkAccess` failed |

On a `renew` answer the browser renews once and replays the call — only if the
renewed principal is the one the page expects. Because the handler did not run,
the replay cannot repeat a mutation. An `unauthorized` answer, or a `terminal`
renewal, throws `SessionEndedError` with the hint; an `unavailable` answer throws
the retryable `SessionUnavailableError`.

### Recovery: Sign-In or Relaunch

A learner whose session came from an LTI launch, or who is inside the LMS frame,
cannot use the sign-in page: they have no password, and the frame cannot complete
an OAuth sign-in. `recoveryFor` (`lib/session/recovery.ts`) decides what a user
whose session cannot continue sees:

| Domain | Framed | Hint | Shows |
| --- | --- | --- | --- |
| learner | yes | any | **Relaunch from Canvas** |
| learner | no | `lti` | Relaunch from Canvas, with a link to sign-in |
| learner | no | `other` | Sign-in |
| learner | no | none | Sign-in, with a note for anyone who came from Canvas |
| admin | — | `replay` | Sign-in, explaining that the session ended for security reasons |
| admin | — | otherwise | Sign-in |

In the browser, a page is framed when `window.top !== window.self`. On the
server, the navigation request's `Sec-Fetch-Dest: iframe` header says so; when
the header is missing the page is treated as top-level. The learner sign-in page
runs the same decision on load, so a framed visitor who reaches it by any path
sees the relaunch view instead of the form. An outage never reaches
`recoveryFor`: it always shows the retry view.

### The Expected Principal

A page records whom it was rendered for — the **principal** — from its own loader
data (`SessionIdentity`, `lib/session/session-identity.tsx`), and every
session-gated server-function call from that page sends it:

```ts
// packages/host-tanstack-start/src/lib/session/principal.ts
export type UserPrincipal = { domain: 'user'; userId: string }
export type AdminPrincipal = { domain: 'admin'; userId: string; sessionId: string }
```

A learner principal is the user; an admin principal is the user and the session.
So a learner who relaunches as the same user continues, while a second admin
sign-in, even as the same admin, is a change. Rotation keeps the session id, so
renewal is never a change. An admin principal without a session id matches
nothing.

Every call that arrives over HTTP must name the principal, reads and mutations
alike; the only exemption is an in-process call made while the server renders
the page itself, which has no page yet and acts on its own request's session:

```ts
// packages/host-tanstack-start/src/lib/server-fn-guards.ts
export const requiresExpectedPrincipal = (handlerType: string | undefined): boolean =>
  handlerType !== 'ssr'
```

The request kind is recorded server-side by the request middleware; a client
cannot claim it. This closes the case where a form opens under one account,
another tab signs in as a second account, and the first form's submission would
otherwise run as the second.

When a page learns that its session changed — a `changed` answer, or a notice
from another tab whose principal differs from the page's — `SessionIdentity`
shows a blocking dialog that makes the page inert and offers a reload. A reload
is a plain request for the page; nothing is resubmitted. A sign-out notice is
always a change.

### Sign-Out and Password Changes

Sign-out (`signOutDomain`, `lib/session/password-sign-in.server.ts`) asks core's
`endSession` to end the session, then clears the domain's cookies **whatever the
result**: the user asked to leave. Each deletion repeats the attributes the
cookie was written with — `Path`, `SameSite`, `Secure`, `HttpOnly` — so that a
browser accepts it inside the LMS iframe, where the learner cookies are
`SameSite=None; Secure`. When core cannot confirm the session ended
(`ERR_DATABASE`, an unexpected error, or a throw), the sign-out redirects to
`/?signed_out=unconfirmed`, and the destination renders `SignedOutNotice`: the
browser is signed out, but the server-side session may still be live, so the
user should change their password on a shared device.

A successful password change or `setPassword` ends every session on the
account, including the current one. The server function clears the domain's
cookies and redirects to `/sign-in?ended=password` (or
`/admin/sign-in?ended=password`), where the page explains that the password
changed.

## Authorization: Abilities

Modulus authorizes by **ability strings**, not roles directly. A role is a bag of
abilities; what a command checks is an ability.

- **Where they live.** Each `permissions` row is one `ability` (e.g.
  `account:read_own`) attached to a role; `role_user` assigns roles to users
  ([DATA-MODEL → Identity](./11-data-model.md#1-identity--access--learners)). The
  `admin_*` tables mirror this for administrators.
- **How they're resolved.** `getUserAbilities` flattens role membership into a
  string list with a single join:

  ```ts
  select permissions.ability
    from permissions
    inner join role_user on permissions.role_id = role_user.role_id
   where role_user.user_id = $user_id
  ```

  This list is computed at sign-in/refresh and **carried in the access token**,
  so per-request authorization is a pure in-memory check.
- **How they're enforced.** The command wrapper asserts the abilities a command
  declares *before* running its handler. A command states them declaratively:

  ```ts
  this.utils.createCommand({
    method: 'setFullName',
    auth: { mode: 'user', abilities: ['account:read_own', 'account:edit_own'] },
    schemas: { input: setFullNameRequestSchema, output: accountResponseSchema },
    handler: this.accountService.setFullName.bind(this.accountService),
  })
  ```

  and `createCommand` calls `ctx.userAuth.assertAbilities(...)` (or the admin
  equivalent) up front — see
  [CORE-COMPOSITION → The Command Pattern](./10-core-composition.md#the-command-pattern).
  Auth mode also fixes the *static* context type, so calling an `admin` command
  with a `UserRequestContext` is a compile error. The `agent` mode performs no
  ability check — an agent's authority is fixed by the user/activity/scope tuple
  in its token, not an ability set. Agent-mode services derive that tuple from
  the verified token; the scope label is not itself a capability.

### The Activity URL Allowlist Abilities

Two admin abilities govern the sitewide activity URL allowlist — the policy that
decides which previously unseen activity URLs Modulus will register. Both are
granted to the seeded Manager role in
`packages/core/src/database/seeds/03_admin_permissions.ts`. An existing
database's Manager role gains them, with `lti-platforms:read` and
`lti-platforms:edit`, from the `2026-11-12-001-grant-manager-abilities` release
script that `modulus db upgrade` applies.

| Ability | What it permits |
| --- | --- |
| `activity-url-allowlist:list` | Reading the rules, and previewing how many existing activities a prospective policy would not have admitted. |
| `activity-url-allowlist:manage` | Creating, editing, enabling/disabling and deleting rules. |

Two, rather than the per-verb set used elsewhere (`lti-platforms:list|read|create|edit`,
`admin-roles:create|edit|delete`), for a reason specific to this
resource: a submitted base URL that normalizes onto an existing *disabled* rule
resolves into an edit, so an administrator holding `create` without `edit` would
hit a dead end on an ordinary submission with no way to express what they asked
for. Mutating the allowlist is one capability, so it is one ability.

Instructors and learners never see these rules. The rules table references
`admin_users` for provenance and holds no learner or instructor data — see
[DATA-MODEL → Activities & Grouping](./11-data-model.md#3-activities--grouping).

## The Agent Flow (OAuth 2.0 + PKCE)

The agent is how instrumented Ximera content authenticates to Modulus
([AGENT](./15-agent.md)). It is **not** an LMS session; it derives a narrowly-scoped
credential from an already-authenticated learner, using the OAuth 2.0
Authorization Code flow with **PKCE**, and it never receives PII. Two steps,
backed by `agent_auth_codes`. There is no agent refresh token: the agent renews
its single access token in-band (see [Agent Renewal](#agent-renewal)).

**1 — Create the auth code** (`createAuthCode`, called as a `user`-authed
operation via the host's `routes/agent/authorize`). The learner is already
signed in; the agent supplies a `client_id`, a `redirect_uri` (the activity URL),
a structurally valid `scope_id`, and a PKCE `code_challenge`. An omitted scope
label becomes the default sentinel. Modulus resolves the scope first, then
**registers** the activity URL — the step described in
[Admitting the activity URL](#admitting-the-activity-url) — and only then stores
a random, 5-minute code bound to the full context and the challenge:

```ts
// packages/core/src/modules/agent/auth/services/agent-auth.ts (excerpt)
const scope = await this.queries.findScopeById(scope_id)
if (scope == null) throw ERR_VALIDATION({ message: 'Unknown scope', logExtra: { scope_id } })

const policy = await this.registration.loadPolicy()
const outcome = await this.registration.register(redirect_uri, policy)
// a denial is thrown as ERR_ACTIVITY_URL_NOT_ALLOWED; otherwise outcome.activity exists

const code = randomBytes(60).toString('base64url')
await this.mutations.createAuthCode({ code, user_id: userAuth.id,
  client_id, redirect_uri, scope_id: scope.id, code_challenge, expires_at: now + 5min })
```

That order is deliberate at both steps. An unknown `scope_id` fails before
anything is registered, so a request naming a scope that does not exist leaves no
`activities` row behind. Registration then commits the activity before the auth
code that names it, so no interleaving can produce a code the agent cannot
exchange, and a failure between the two leaves at most a bare activity row.

**2 — Claim the auth code** (`claimAuthCode`, via `routes/agent/token`). The
agent presents the code plus the PKCE `code_verifier`. Modulus claims the code
(single-use), then checks, in order: `client_id` matches, `redirect_uri`
matches, `sha256(code_verifier)` equals the stored `code_challenge`, the user
exists and is enabled, the activity exists, and the stored scope still exists.
The token request schema has no `scope_id`, so exchange cannot substitute a
different label. **`claimAuthCode` re-checks no allowlist policy** — it looks the
activity up and requires it to exist, nothing more. Admission was decided at step
1; re-deciding it here would let a rule change revoke a code already issued. Only
then does Modulus issue an **activity-and-scope-bound access token**:

**The OAuth protocol values are compared exactly; only the activity lookup is
canonical.** `agent_auth_codes` stores `client_id` and `redirect_uri` byte for
byte as the authorization request sent them, and exchange compares the token
request against those stored strings unchanged. An equivalent spelling is not
the same `redirect_uri` to OAuth, and canonicalizing the stored copy would
reject the agent's own exact replay. The canonical key is derived separately,
for the activity lookup alone:

```ts
// packages/core/src/modules/agent/auth/services/agent-auth.ts (excerpt)
const activityKey = normalizeActivityUrl(redirect_uri)
const activity =
  activityKey === null ? undefined : await this.queries.findActivityByUrl(activityKey)
if (!activity) {
  throw ERR_UNAUTHORIZED({ message: 'Unknown activity' /* … */ })
}
```

In practice both legs already send one spelling: the agent derives
`redirect_uri` and `client_id` from `window.location` with query and fragment
cleared, so a learner arriving at `/lesson?tab=2#part-3` authorizes as
`/lesson` ([AGENT → Connecting to Modulus](./15-agent.md#connecting-to-modulus)).
The canonical lookup is what makes the resolution correct anyway, rather than
dependent on that client behaviour. The **syntactic `redirect_uri` gate** in the
host route is unchanged and independent of all of this: `isUsableRedirectUri`
still rejects a credentialed, `javascript:`, or `data:` destination, and
canonicalization never strips credentials to make a URL usable.

```ts
const code_challenge = createHash('sha256').update(code_verifier).digest().toString('base64url')
if (authCode.code_challenge !== code_challenge) throw ERR_UNAUTHORIZED('Incorrect code_challenge')
// …user enabled?…activity exists?…
const access_token = await this.tokenIssuer.createAccessToken({ user, activity, scope_id })
return { access_token, api_base_url, user: { id, full_name }, scope_id, scope_name }
```

The access-token payload is `{ typ: 'agent', user: {id, full_name?}, activity_id,
scope_id, renew_after, sv }`. `scope_name` is nullable display metadata returned beside the
token and exposed through authenticated `AuthStatus`; it is not a JWT identity
claim. State services derive the complete `(user_id, activity_id, scope_id)`
tuple from the verified token. `scope_id` is a partition label, not an
authorization entitlement, so core checks that it exists but does not infer a
platform association. This is exactly the right-hand column of the
[data-isolation table](./11-data-model.md#the-data-isolation-boundary-in-schema-terms):
no email, no LMS identity, no abilities. `renew_after` (≈60s) is a hint telling
the agent when to refresh; the host turns a verified token into an `AgentAuth`:

```ts
// packages/host-tanstack-start/src/lib/core/instance.ts (excerpt)
const result = await verifiers.agent.verifyAccessToken(parts[1])
if (result.status === 'valid') {
  const { activity_id, scope_id, user, renew_after, sv } = result.payload
  return {
    requestId,
    agentAuth: new AgentAuth(user.id, activity_id, scope_id, renew_after, sv),
  }
}
```

### Agent Renewal

`sv` is the account's session version at the moment the learner's session
authorized the code. `createAuthCode` stores the version from the learner's
verified session on the code, in `agent_auth_codes.session_version`, and
`claimAuthCode` refuses a code whose version no longer matches the account's, so
a code authorized before a password change cannot be exchanged after it. The
token carries the code's version as `sv`.

Once `renew_after` has passed, the next request re-reads the user row, re-checks
that the user is enabled and the activity exists, and requires
`session_version === sv` before it re-mints the token
(`modules/agent/auth/services/token-refresh.ts`). A mismatch is
`ERR_UNAUTHORIZED`, which the agent reports as `session-expired`. So an
account-wide revocation — a password change, an administrator's reset,
`setPassword`, disablement, or an LTI unlink — stops writes from open activity
tabs within one renewal interval, about 60 seconds. Sign-out does not; see
[Honest Notes](#honest-notes--open-questions).

### Admitting the Activity URL

Step 1 is also where Modulus decides whether it will record this activity at all.
The `redirect_uri` *is* the activity URL, so authorization is one of four paths
that can create an `activities` row, and all four go through one service —
`ActivityRegistrationService`
(`packages/core/src/modules/activity-registration/services/activity-registration.ts`).
It resolves the URL, and only if Modulus has never seen it before does it measure
the URL against the **sitewide activity URL allowlist**: a set of rules managed
by administrators, each a normalized origin plus a path prefix, stored in
`activity_url_allowlist_rules` and edited at `/admin/activities`.

Every step of that service works on the **canonical activity URL** — the `URL`
serialization with query and fragment removed, defined in
[DATA-MODEL → Activities & grouping](./11-data-model.md#3-activities--grouping).
The lookup, the length bound, the policy evaluation, the insert, and the re-read
after a conflict all use that one key, so equivalent spellings of a page resolve
to one activity. A submitted URL with no canonical form is denied as
`malformed_url` before any database access.

Four properties of that check matter here:

- **Resolve before evaluate.** An activity that already exists is returned
  without the policy being consulted. A rule change therefore cannot revoke an
  activity Modulus has already accepted — learners keep launching it, and it may
  still be added to activity codes and used in new deep links. The allowlist
  governs *admission*, never use.
- **Canonicalizing is the caller's job, not the repository's.** All four
  `findActivityByUrl` repositories stay exact-key stores — a plain
  `eq(activities.url, url)` with no case folding and no alias table — and each
  calling service derives the key first. That keeps one definition of identity
  in one pure function instead of four SQL predicates.
- **Allow-all with no enabled rules.** A previously unseen URL is admitted if
  it passes URL validation. This applies both to an empty table and to a table
  containing only disabled rules. Seeds create no rules. Adding or enabling the
  first rule restricts new registrations to URLs matching an enabled rule.
- **The denial is returned, then thrown at this caller.** The service returns a
  refusal rather than raising one, because its four callers need different
  outcomes from the same decision. `createAuthCode` converts it into
  `ERR_ACTIVITY_URL_NOT_ALLOWED`, which the authorization route maps to an OAuth
  error below.

### The Authorization Endpoint's Branch Ordering

`packages/host-tanstack-start/src/server-routes/agent/authorize.ts` runs four branches in a
fixed order, and the order is load-bearing:

| # | Condition | Outcome |
| --- | --- | --- |
| 1 | `redirect_uri` missing or not syntactically usable | Redirect to `/agent/error`. **Never** bounces. |
| 2 | Request otherwise malformed (`response_type`, `client_id`, `state`, `code_challenge`, `code_challenge_method`, `scope_id`) | Bounce back with `state` and `error=invalid_request` |
| 3 | No Modulus session | Bounce back with `state` and `error=access_denied` |
| 4 | `createAuthCode()` | Bounce back with `state` and `code`, or with an error |

Branches 2 and 3 consult no policy and call no core command, so there is at most
one core call per request, on the authenticated branch only.

**Branch 1 is a syntactic gate, and it is core's own.** The route imports
`isUsableRedirectUri` from `@modulus-learning/core` rather than reimplementing the
rule, because a second definition in the host would drift from core's exactly as
the gradebook's form validator already had. It is deliberately stricter than
`new URL()`:

```ts
// packages/core/src/modules/activity-registration/url-policy.ts (excerpt)
const HTTP_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1'])

export const parseAdmissibleUrl = (value: string): URL | null => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  // A credentialed URL displays one host and resolves to another.
  if (url.username !== '' || url.password !== '') return null
  if (url.protocol === 'https:') return url
  if (url.protocol === 'http:' && HTTP_LOOPBACK_HOSTS.has(url.hostname)) return url
  return null
}

export const isUsableRedirectUri = (value: string): boolean => parseAdmissibleUrl(value) !== null
```

`new URL()` and Zod's `z.url()` both accept `javascript:alert(1)` and
`data:text/html,x`, so a validator built on either alone admits them. Rejecting
userinfo removes the `https://modulus.example@evil.example/` disguise, in which
the apparent host is only a username. HTTP is permitted for exactly `localhost`
and `127.0.0.1`, for local development.

**`/agent/error` is the one branch with no destination to return to.** It is a
chromeless page outside the `[lng]` segment — the same shape as `/lti/error` —
that answers `200`, picks its copy from a closed slug union
(`invalid_request` | `server_error`, defaulting to `server_error` for an unknown
or absent slug so an outage never blames the learner's course link), and
**reflects no caller-supplied value into the DOM**. The value that brought a
learner there is by definition one that failed validation. The protection is
structural rather than a matter of what the page renders: the route redirects
with a fixed slug and never with the rejected URI, so the value does not appear
in the error page's URL at all, and the page's search schema admits only its
closed slug union — any other `code` is redirected away to the page without it.
The diagnosis stays in the route's server log.

**A denied registration returns `unauthorized_client`, never `access_denied`.**
The agent maps `access_denied` to `status: 'expired'` and prompts the learner to
re-launch from their LMS, which for an activity the allowlist does not admit
sends them round the same loop indefinitely. `unauthorized_client` is in the
agent's accepted `OAUTH_ERRORS` set, terminates at `status: 'failed'`, and is the
correct RFC 6749 code here given that `client_id` is the activity URL.

:::warning[This endpoint is still an open redirect]
Branches 2, 3 and 4 all bounce the browser to a syntactically valid
`redirect_uri` without consulting the allowlist, so the endpoint can still be
pointed at any `https` origin an attacker chooses. Branch 1 **narrows** that: it
removes the credentialed-host disguise, `javascript:` and `data:` destinations,
and an unhandled `500` on a value `new URL()` could not parse. It does not close
it. Closing the bounce means replacing it with a Modulus page and a return link,
a learner-visible change needing stakeholder input, because session expiry is the
common path here and today it resolves with no learner action at all.
:::

Server-identity (registry) validation — the agent confirming it is talking to a
genuine Modulus install before starting this flow — happens on the *agent* side;
see [AGENT](./15-agent.md).

## How the Host Wires It

Core is auth-mechanism-agnostic: it consumes a `RequestContext` and never reads a
cookie or header itself ([ARCHITECTURE → Single-instance](./09-architecture.md#3-single-instance-no-separate-api-server)).
The TanStack Start host builds each context in
`packages/host-tanstack-start/src/lib/core/start-adapter.ts`:

- `getCoreUserRequestContext()` verifies the learner session with
  `checkAccess` and builds `UserAuth(id, abilities, sessionVersion)`. It throws
  `SessionUnavailableError` when the session cannot be checked, so a caller
  outside the session middleware cannot mistake an outage for a signed-out
  user.
- `getCoreAdminRequestContext()` does the same for the admin session.
- `getCoreAgentRequestContext(request)` parses the `Authorization: Bearer` header,
  verifies it with the agent verifier, and builds `AgentAuth`.

A session-gated server function receives its context from the middleware as
`context.core`, built from the session the boundary has just verified. The
protected layouts (`src/routes/$lng/_auth/route.tsx` and
`src/routes/$lng/_admin/admin/_authed/route.tsx`) guard pages with the same
verification and add the ability checks: `access_dashboard` or
`account:read_own` for the learner area, `access_admin` for the admin area. The
modules' server code (`*.server.ts`) reaches the same adapter through
`@/core-adapter`.

The OAuth and agent endpoints are server routes under `src/routes/routes/`
(`oauth/{google,github}`, `agent/authorize`, `agent/token`, `agent/activity`),
each a thin handler over the corresponding command. `GET /routes/auth/session`
reports the learner session for compatibility, and answers 503 when the session
cannot be checked. The former `auth/refresh` and
`admin/refresh` endpoints are retired: renewal is the explicit server function
described in [Host Sessions](#host-sessions-verification-and-explicit-renewal).

## Honest Notes & Open Questions

Flagged in the code, worth knowing before relying on these paths:

- **Learner sessions under third-party-cookie blocking.** The learner cookies are
  `SameSite=None; Secure` so that they work inside the LMS iframe. A browser that
  blocks third-party cookies drops them there, and the learner is asked to
  relaunch from Canvas rather than reaching a working session. Adding the
  `Partitioned` attribute (CHIPS) would keep them, at the cost of separating the
  LMS-framed session from a direct visit; the decision is open as GitHub issue
  #10. Safari has not been tested in the iframe.

- **Failed-login throttling is not yet enforced.** `users.failed_login_attempts`
  exists and outcomes are recorded to `user_logins`, but lockout/back-off on
  repeated failures is a `TODO`, as are timing-attack mitigations on
  password sign-in.
- **Sign-out does not stop open activity tabs.** An activity tab that is
  already authorized keeps writing progress until it is reloaded or closed, or
  the account is revoked account-wide. Every LTI launch creates its own session,
  and learner sign-in does not end the session it replaces, so binding agent
  tokens to one session would not cover it either. A design in which a same-user
  launch continues the existing session would let sign-out stop every tab in one
  browser; it is deferred.
- **Signing out of Canvas does not reach Modulus.** LTI has no sign-out signal.
- **Learner sessions accumulate.** Every LTI launch creates a session that stays
  live until it expires. The 48-hour LTI lifetime and the housekeeping worker
  bound the table at roughly the launch rate times nine days; watch its size on a
  first real deployment.
- **Direct visits after 48 hours need a relaunch.** A learner who returns to an
  activity from a bookmark more than 48 hours after their last launch gets
  `access_denied` from the agent's authorization and has to relaunch from
  Canvas.
- **Sign-out inside a real Canvas iframe is untested.** The attribute-matched
  cookie deletions follow the cookie rules, and the HTTP suite pins their
  attributes, but no one has yet confirmed them in a Canvas iframe.
- **Agent token lifetime.** `AgentTokenIssuer` signs the agent access token with
  its own expiry (`sign(payload, 'agent')`; `config.jwt.expires.agent` ←
  `AGENT_JWT_EXPIRES_IN`, defaulting to the refresh expiry). The real revocation
  cadence is `renew_after` (`config.jwt.agent.renewAfterSeconds` ←
  `AGENT_JWT_RENEW_AFTER_SECONDS`, ~60s): past it, every request re-validates that
  the user is still enabled, the session version still matches and the activity
  still exists before re-minting the token, so `exp` only bounds a fully idle
  tab.
- **Agent renewal preserves scope.** Renewal carries the verified token's
  `scope_id` forward unchanged while re-checking that the user remains enabled
  and the activity still exists; it does not resolve a fresh scope from browser
  storage.
- **`permissions.ability` nullability.** `getUserAbilities` filters nulls with a
  `TODO` questioning why the column is nullable at all.
- **The agent authorization endpoint remains an open redirect.** The syntactic
  gate on `redirect_uri` narrows it; it does not close it. Closing it is
  deliberately deferred — see the warning in
  [The Authorization Endpoint's Branch Ordering](#the-authorization-endpoints-branch-ordering).
- **`client_id` has no registry.** The route requires `client_id === redirect_uri`
  and carries a `TODO` asking whether it should instead be the redirect URI's
  domain, or come from a registry. That equality is a string comparison on the
  submitted values, like every other protocol check here — it is not weakened to
  canonical equivalence.
- **Canonical identity resolves spellings, not standards equivalence.** Two URLs
  that differ only by percent-escape case, or by an unreserved character being
  escaped, remain two activities, and no network check is made for redirects or
  host aliases. The limits are listed in
  [DATA-MODEL → Activities & grouping](./11-data-model.md#3-activities--grouping).
- **Withdrawing an admitted activity is not implemented.** The allowlist admits;
  nothing revokes. An emergency block — stopping launches, tokens, or passback
  for an activity already accepted — is a separate deferred feature with its own
  decision surface, recorded in
  [SECURITY-AND-PRIVACY → Open Questions](./21-security-and-privacy.md#open-questions--needs-institutional-policy).

---

## Where to go next

- [CORE-COMPOSITION → The Command Pattern](./10-core-composition.md#the-command-pattern)
  — where ability assertion and context typing are enforced.
- [LTI](./13-lti.md) — the LMS launch/login path that drives `LtiSignInService` and
  auto-provisioning.
- [AGENT](./15-agent.md) — the client side of the PKCE flow and registry validation.
- [SECURITY-AND-PRIVACY](./21-security-and-privacy.md) — the data-isolation and
  FERPA posture these mechanisms uphold.
- [DATA-MODEL → Sessions](./11-data-model.md#9-sessions) — the session tables
  and the session version, column by column.
- [DEPLOYMENT → Sessions](./19-deployment.md#sessions) — the settings for session
  lifetimes, the learner grace window, and retention.
