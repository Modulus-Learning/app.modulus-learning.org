# Framed Launches Without Third-Party Cookies

Date: 2026-12-17. Revised 2026-12-25 after an independent review.

Status: Draft for review. Nothing described here is implemented. Every
behaviour below is proposed until the work ships.

Document type: Implementation specification.

This specification makes LTI launches inside an LMS iframe work when the browser
blocks third-party cookies. It has four parts, which ship separately:

1. **Partitioned learner cookies.** The learner session cookies and the OIDC
   state cookie carry the `Partitioned` attribute (CHIPS).
2. **One login record, and platform storage.** Every login writes one database
   row that ties its state to a secret. The browser carries the secret in the
   state cookie or, when that is blocked, in the platform's `postMessage`
   storage.
3. **A deep-link grant.** The deep-linking picker authenticates with a
   launch-scoped credential held in the page, not with the session cookie.
4. **A framed-launch fallback.** When a framed activity launch cannot keep its
   session, or a dashboard is launched in a frame, Modulus offers a button that
   asks Canvas to relaunch the tool in a new tab.

An implementation plan follows once this specification has been reviewed.
[Delivery](#delivery) gives the order of work.

## Why

Every Modulus page in an LMS frame depends on cookies today:

- **The OIDC state.** `handleLtiLogin`
  (`packages/host-tanstack-start/src/modules/lti/handlers/login.server.ts`) sets
  a `state-<state>` cookie whose value is the platform issuer. `handleLtiLaunch`
  (`.../handlers/launch.server.ts`) refuses the launch with `session_expired`
  when the cookie is missing. The issuer it passes to core comes from that
  cookie.
- **The learner session.** The launch sets the user session and refresh cookies
  and redirects. The interstitial (`/lti/launch/<activity_id>`), the dashboard,
  and the deep-linking picker (`/lti/deep-link`) all read that session.
- **The agent.** On every cold page load the agent redirects the frame to
  `/routes/agent/authorize`, which needs the learner session to create an auth
  code ([AUTHN-AUTHZ → The Agent Flow](../docs/12-authn-authz.md#the-agent-flow-oauth-20--pkce)).
  Agent tokens are bound to one activity and are not kept across page loads, so
  each Ximera page in the frame authorizes again.

A cross-site frame is a third-party context. Measured on 2026-12-17, with
Canvas and Modulus served from different registrable domains:

| Browser | Learner cookies `SameSite=Lax` | Learner cookies `SameSite=None` |
| --- | --- | --- |
| Chrome | Launch fails: session cookies rejected | Launch succeeds |
| Firefox (default) | Launch fails: session cookies rejected | Launch succeeds; cookies partitioned |
| Brave | — | Launch succeeds; cookies partitioned |
| Chrome Incognito | Launch fails: state cookie rejected | Launch fails: state cookie rejected |

Safari blocks all third-party cookies by default and was not tested. Firefox
with `network.cookie.cookieBehavior=1` rejects them as Chrome Incognito does.

Every earlier test environment, local and staging, served Canvas and Modulus
from the same registrable domain. There a frame is same-site, its cookies are
first-party, and none of this can fail. Production will not be like that.

The consequence is not symmetrical. Learner launches mostly open in a new tab,
where every request is first-party. Deep linking cannot: Canvas always runs it
in a modal iframe. An instructor using Safari, Chrome Incognito, or a browser
set to block third-party cookies cannot create a Modulus assignment at all.

## Outcome

When this ships:

- An instructor can create a deep link in every browser the matrix in
  [Tests](#tests) covers, whatever its cookie policy.
- A learner launch framed in Canvas works wherever the browser accepts
  partitioned cookies. Where it does not, the learner sees one clear step,
  "Open in a new tab", and the relaunch that follows works unchanged.
- A framed dashboard launch always offers "Open in a new tab". Modulus does not
  support the dashboard inside a frame.
- A browser that accepts the cookies today sees the same flow it sees now, with
  two exceptions: one extra redirect on framed activity launches, and the
  button on framed dashboard launches.
- No learner PII crosses into activities, and no credential appears in a URL
  query string.

## Non-Negotiable Contracts

1. **The PII boundary is unchanged.** An activity URL still carries exactly
   `modulus` and `scope_id`. Nothing in this specification adds a parameter to
   an activity URL.
2. **The `id_token` is never stored and never forwarded.** It goes from the
   platform's POST to core. On the platform-storage path, the launch page holds
   it in memory, then posts it to Modulus's own completion endpoint. It
   is not written to the database or sent to the platform, an activity, or a log.
3. **The platform's POST is never replayed.** Every redirect out of an LTI route
   stays a `303 See Other`. The completion endpoint answers with JSON, and the
   page navigates with a GET.
4. **Credentials stay out of query strings and logs.** The deep-link grant
   travels in a URL fragment and a request header. Neither reaches a server
   log, and the grant is never written to a log. The login secret and the grant
   are hashed before they reach a database query, because a failed query's
   parameters are logged with its error.
5. **State binding is at least as strong as the cookie.** A launch completes
   only if the browser that received it can prove it is the browser that
   started the login, by presenting the secret that login created. The secret
   arrives in the cookie or through platform storage. The server always makes
   the comparison; page JavaScript never decides it.
6. **Revocation still holds.** A deep-link grant dies with the session it was
   issued beside. Sign-out everywhere, a password change, an LTI unlink, and
   disabling the account all end it.
7. **The server-function gate convention is unchanged.** New endpoints are
   server routes under `/routes/lti/`, which the path-based deployment-mode gate
   already classifies. No new server function needs a new gate.
8. **A published agent never skips the registry check.** The development
   bypass in [Development Setup](#development-setup) is removed at build time,
   and the release and CI package checks refuse an agent archive that contains
   it. No runtime flag, query parameter or storage value can turn it on.

## Settled Decisions

- All four parts ship. Agreed on 2026-12-17 after the browser tests above.
- **Partitioning is accepted.** A session created inside the Canvas frame is
  separate from a session created by visiting Modulus directly. Firefox and
  Brave already behave this way. This settles GitHub issue #10.
- **The Storage Access API is not used.** See
  [Trade-Offs and Alternatives](#trade-offs-and-alternatives).
- **The agent stays cookie-based.** It relies on the partitioned session and,
  failing that, on the framed-launch fallback. A cookieless agent is out of
  scope.
- **The cookie path for OIDC state stays.** Platform storage is read only when
  the state cookie does not arrive and the platform offered storage.
- **The cookie and platform storage carry the same secret.** Both are checked
  against one login record, which also holds the nonce and replaces
  `lti_nonces`. Agreed on 2026-12-25.
- **The dashboard is not supported in a frame.** A framed dashboard launch gets
  the "Open in a new tab" button whatever the cookies or the CSP setting. This
  avoids deciding which origins may frame learner pages.
- **No clean-up of unpartitioned cookies.** Modulus is not live in production,
  so only test browsers hold them. Testers clear their cookies.
- **Development does not touch the public agent registry.** A development build
  of the agent skips the issuer check altogether. Adding development hosts to
  `modulus-learning.org/api/registry` is not part of the workflow.

## Design

### Development Setup

Every part of this specification has to be verified with Canvas and Modulus on
different registrable domains. That setup changes the Modulus issuer, and the
agent refuses any issuer that is not in the public registry at
`https://modulus-learning.org/api/registry` (`validateIssuer` in
`apps/agent/src/core/auth.ts`). The agent then fails with `invalid_issuer`
before it ever redirects to `/routes/agent/authorize`. The registry is the
agent's defence against a page that points instrumented content at a rogue
server, so it must not be weakened in a published build.

**The bypass.** `validateIssuer` gains one branch ahead of the registry fetch:

```ts
if (__MODULUS_AGENT_SKIP_ISSUER_CHECK__) {
  await logger?.log('Development build: accepting issuer without registry check', { issuer })
  return { ok: true }
}
```

`__MODULUS_AGENT_SKIP_ISSUER_CHECK__` is a build-time boolean, declared in an
ambient `apps/agent/src/build-constants.d.ts` that no entry point exports. The
branch skips only the registry fetch. Context storage, the OAuth redirect and
the token exchange are unchanged.

**How the build decides.** Rolldown sets `ROLLDOWN_WATCH=true` before it loads
its config when run with `-w`, which is what the agent's `pnpm dev` does.
`apps/agent/rolldown.config.js` reads that and sets the same
`transform.define` on all three of its builds:

| Build | `__MODULUS_AGENT_SKIP_ISSUER_CHECK__` |
| --- | --- |
| `pnpm dev` (watch) | `true` |
| `pnpm build` and everything else | `false` |

Rolldown replaces the constant with a literal and removes the dead branch. This
was checked against rolldown 1.3.3 on 2026-12-17, in both the library output
(ES modules, `preserveModules`, unminified) and the `./browser` IIFE script.
With `false`, neither the branch nor its log string survives. With `true`, the
registry fetch is removed instead, since nothing after the `return` can run. No
plugin is needed: `transform.define` does what `@rollup/plugin-replace` does,
on the parsed code rather than its text.

A development build therefore accepts every issuer. That is deliberate: it
needs no configuration, and the registry exists to protect published builds.
The cost is that a development build never exercises the registry path, so an
issuer missing from the registry is first noticed against a published agent.

**Guards.** A development build always contains the branch's log string.
`scripts/check-packages.sh`, which CI runs, and `publish-packages.sh` both fail
when a `.js` or `.mjs` file in the agent archive's `dist/` contains the string
`without registry check`. They do not search the `.js.map` files: source maps
carry the original TypeScript, so a production build's maps contain the string
too. Both scripts call one shared check.

The check extracts the archive and searches the files, rather than piping `tar`
into `grep -q`. Under `pipefail`, that pipe can report a match as no match, which
would let a development build through (fixed in `publish-packages.sh` in
494fb8f). The existing forbidden-files check in `check-packages.sh` still has
that form and is fixed at the same time.

The guard catches the one route by which a development build could ship:
`./publish-packages.sh --no-build` run after `pnpm dev` left a watch build in
`dist/`. The agent-demo image is safe already: its Dockerfile runs
`pnpm build`.

**Using it.** The activity page used for testing must load the agent from this
workspace's `dist/`, as `apps/agent-demo` does, not a published copy. Running
`pnpm -F @modulus-learning/agent dev` is then enough.

**Tests.** `apps/agent/vitest.config.ts` defines the constant as `false`, so the
existing registry tests keep testing what ships. The development branch is two
lines, and the package guard covers its removal against a real build. The guard
has its own cases in `scripts/release-safety.test.mjs`: an archive with the
string only in a source map passes, and one with it in a `.js` or `.mjs` file
fails.

### Part 1: Partitioned Learner Cookies

`CookieSettings` (`packages/host-tanstack-start/src/lib/session/cookies.ts`)
gains `partitioned: boolean`. `optionsFor` passes it to the cookie serializer,
which already supports the attribute (`cookie-es`'s `partitioned` option). Every
write and every deletion of a cookie carries the same value, so the
attribute-matched deletions keep working: a partitioned cookie can only be
deleted by a `Set-Cookie` that is itself `Partitioned`.

Only the two learner cookies are configurable; see
[Configuration](#configuration). Admin and flash cookies are never partitioned:
admin pages are never framed.

**The state cookie.** `handleLtiLogin` writes `state-<state>` with
`partitioned: true`, and `handleLtiLaunch` deletes it with the same attribute.
It is always `Secure` and `SameSite=None` already. In Chrome this alone should
let the cookie path survive third-party cookie blocking, so the platform-storage
path is needed mainly for Safari and for Firefox set to reject third-party
cookies. Part 1 leaves the cookie's value alone; Part 2 changes it.

**Existing cookies.** Chrome treats a partitioned and an unpartitioned cookie
with the same name as two cookies. A browser that used Modulus before this
change can therefore send both on a top-level request. Nothing here cleans up
the old ones; clear them in test browsers before verifying this part.

**What changes for users.** The framed session lives in a jar keyed to the
LMS's site. A learner who follows a link out of the frame to Modulus, for
example the picker's "Go to the Modulus Dashboard" link, arrives signed out and
signs in there. Sign-out in a top-level tab does not delete the framed cookies,
but the framed session is a different session row, and sign-out everywhere ends
it on the server.

### Part 2: The Login Record and Platform Storage

This part has two halves. The first changes how every login proves its state,
with no visible effect. The second adds platform storage as another way to carry
that proof.

#### The Login Record

Today the state cookie's value is the issuer, its presence is the proof, and the
nonce is a separate `lti_nonces` row. All of this becomes one
`lti_login_states` row per login (see [Data and Migration](#data-and-migration)):

| Value | What it is | Who sees it |
| --- | --- | --- |
| `state` | A random identifier for the login, as today | The platform; it is in the authorization URL and the launch POST |
| `secret` | A second random value, 32 bytes in base64url | Modulus, the cookie or platform storage, and the two bridge pages |
| `nonce` | A random value the platform copies into the `id_token`, as today | The platform |
| `issuer` | The platform's issuer | Not secret |

The secret is never in the authorization URL. `handleLogin` always writes the
row and returns the secret, and the login handler sets the cookie
`state-<state>` to it. The row and the cookie both live for five minutes; the
cookie's `maxAge` rises from two minutes to match.

`state` alone proves nothing, because anyone who starts a login learns it. An
attacker could start a login and send their own `state` and `id_token` through a
victim's browser, signing the victim in as the attacker. The victim's browser
holds no secret for that state, so the launch stops.

Core stores `sha256(secret)`, never the secret itself. A leak would do little
harm, since the secret lasts five minutes, works once, and is useless without
the matching `id_token`. But Drizzle puts a failed query's parameters in its
error message, and `wrapDbErrorNew` logs that error, so an unhashed secret would
reach the logs.

**Claiming the record.** Core's `handleLaunch` takes `{ id_token, state, secret }`
instead of `{ id_token, issuer }`. It:

1. hashes the secret, then claims the row in one atomic update, as `claimNonce`
   does: `state` and `secret_hash` match, `used_at` is null, and `expires_at` is
   in the future;
2. verifies the `id_token` against the row's issuer, as today;
3. requires the token's nonce to equal the row's nonce.

Step 3 is stricter than today, when any unused nonce Modulus issued is accepted.
Now the token and the state must come from the same login. A wrong secret matches
no row, so it does not use the record up. A bad token does, and the user
relaunches from the LMS.

A failed claim is a new domain error that the host maps to `session_expired`,
the slug a missing cookie gives today. A replayed launch therefore reports
`session_expired` rather than `invalid_launch`. A nonce mismatch stays
`invalid_launch`.

#### Platform Storage

This implements 1EdTech's LTI Platform Storage and Client Side postMessages
specifications as Canvas documents them. The platform signals support with an
`lti_storage_target` parameter on both the login initiation and the
authentication response. Its value is the name of a frame, typically
`post_message_forwarding`, a sibling of the tool frame on the platform's origin.

#### Login

Core's login input schema accepts an optional `lti_storage_target`. When it is
present, `handleLogin` also returns the storage target origin: the origin of the
platform's `authorization_endpoint` (`https://sso.canvaslms.com` for hosted
Canvas, or a self-hosted Canvas's own origin).

The login handler always sets the state cookie. It then answers `303` to the
platform, as today, when any of these holds:

- there is no `lti_storage_target`;
- platform storage is switched off;
- the request is known to be top-level: `Sec-Fetch-Dest` is present and is not
  `iframe`.

Otherwise it answers `200` with a **login bridge** page. A missing
`Sec-Fetch-Dest` does not prove a launch is unframed, because older browsers do
not send it, so those browsers get the page. The page has:

- the headers in [Page and Response Headers](#page-and-response-headers);
- a `<script type="application/json">` data block holding the target frame
  name, the target origin, the key `state-<state>`, the secret, and the
  platform redirect URL;
- one external script, `/routes/lti/bridge.js`, served by a host server route
  as `text/javascript`, so the page needs no inline script.

**Writing the data block.** Some of these values come straight from the request.
Anyone can post a login with any `lti_storage_target`, and one containing
`</script>` would end the block and run an attacker's markup on Modulus's origin.
`JSON.stringify` does not prevent that. One shared helper writes every data block
in this specification, and it escapes each `<` in the JSON as `\u003c`. No page
writes a request value into its HTML any other way.

If the page is not framed, the script navigates straight on. Otherwise it sends
`{subject: 'lti.put_data', key, value: secret, message_id}` to
`window.parent.frames[target]`, or to `window.parent` when the target is
`_parent`, with the target origin as `targetOrigin`. It accepts only a reply
from that origin carrying the same `message_id`. It does not depend on the
reply's subject, because Canvas's documentation and the specification disagree
on it. On a reply, or after a two-second timeout, it navigates with
`location.replace(redirectUrl)`. A timeout is not an error: the cookie may still
arrive.

The bridge does not send `lti.capabilities` first. A missing or failed
`lti.put_data` reply already tells it everything a capabilities check would.

#### Launch

The launch body schema accepts an optional `lti_storage_target`. The handler
then has three paths:

| `state-<state>` cookie | `lti_storage_target` and a live login record | Result |
| --- | --- | --- |
| present | — | Launch with the cookie's secret |
| absent | yes | **Launch bridge** page |
| absent | no | `/lti/error?code=session_expired`, as today |

For the second row, a new core command, `resolveStorageTarget({ state })`,
returns the platform's storage origin when the record is live, and nothing
otherwise. It never returns the secret and does not claim the record. The token
is not validated yet either; that happens once the secret is known.

The launch bridge page has the same headers and script as the login bridge. Its
data block holds the target, the target origin, the key, `state` and the
`id_token`. The script:

1. sends `lti.get_data` for the key and waits for a matching reply, with the
   same origin and `message_id` rules and the same two-second timeout;
2. posts `{state, secret, id_token, framed}` as JSON to
   `/routes/lti/launch/complete` with `fetch`, where `framed` is
   `window.top !== window.self`;
3. navigates with `location.replace` to the `location` the response names.

If the reply is missing or carries no value, the script navigates to
`/lti/error?code=session_expired` without calling the completion endpoint.

#### The Completion Endpoint

`POST /routes/lti/launch/complete` is a host server route. It:

1. rejects a request whose `Origin` is not Modulus's own, or whose
   `Sec-Fetch-Site` is present and not `same-origin`;
2. runs the same continuation as the cookie path, with the posted secret in
   place of the cookie's;
3. answers `200` with `{ location }`, and with the learner cookies set on that
   response. A failure answers `{ location: '/lti/error?code=…' }` with the slug
   the launch handler would use.

It is separate from the launch handler because their rules are opposite: the
launch handler must accept cross-site POSTs from the platform, and this endpoint
accepts only Modulus's own pages.

The part of `handleLtiLaunch` after the state cookie is read moves into one
function. It takes the `id_token`, the state, the secret and the framed flag,
and returns the cookie writes and the destination. Both paths call it, so the
destination rules, the interstitial mode, and the deep-link and dashboard
branches cannot diverge.

#### Page and Response Headers

This covers the two bridge pages and Part 4's fallback and retry pages.

**Framing.** With `VITE_CSP_ENABLED=true`, only `/lti/*`, `/agent/*` and
`/auth/renew` are exempt from `frame-ancestors 'none'` (`isFramedPath` in
`packages/host-tanstack-start/src/lib/csp-policy.ts`). These pages are served
from `/routes/lti/`, so a browser would refuse to show them in the LMS frame.
`isFramedPath` therefore also matches exactly `/routes/lti/login`,
`/routes/lti/launch` and `/routes/lti/launch/continue`. CSP is off in both Fly
configurations, so only a test will catch a regression.

**Their own policy.** The pages always send this policy, whatever
`VITE_CSP_ENABLED` says. It has no `frame-ancestors`, so the LMS can frame them:

```
default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self';
img-src 'self'; base-uri 'none'; form-action 'none'
```

**Referrer.** The pages set no `Referrer-Policy` of their own. The gradebook's
nginx adds `strict-origin-when-cross-origin` to every page, which is also the
default in modern browsers. Other sites then see only Modulus's origin, and no
URL here holds a credential. A stricter header would be overridden by the one
nginx adds.

**Caching.** Every response from the login, launch, completion and continue
routes, and from the deep-link endpoints in Part 3, sends
`Cache-Control: no-store`, redirects and errors included. A custom header such as
the grant's does not stop a shared cache from storing a response, as
`Authorization` does. `/routes/lti/bridge.js` holds no user data and may be
cached.

#### What Platform Storage Does Not Cover

- **Canvas mobile apps** do not answer these messages. They use the cookie path.
- **Rich Content Editor launches** may have no sibling frame. Canvas suggests
  posting to `window.parent` with `'*'` as the target origin. This
  specification does not implement that fallback, because it would hand the
  secret to whatever page frames the tool; see
  [Honest Notes](#honest-notes--open-questions).
- **New-window launches** are first-party, so their cookie arrives and platform
  storage is never consulted.
- **A blocked cookie with no platform storage** still ends at
  `/lti/error?code=session_expired`. Nothing about the launch has been verified
  at that point, so Part 4's button cannot be offered.

### Part 3: The Deep-Link Grant

#### Issuing the Grant

`handleDeepLinkLaunch` (`packages/core/src/modules/app/lti/services/launch.ts`)
already writes a `pending_deep_links` row, valid for one hour, and issues a
session. It now also:

1. generates a grant secret, 32 random bytes in base64url;
2. stores `sha256(grant)` and the issued session's id on the row;
3. returns the grant beside `launch_id`.

The grant is hashed for the same reason as the login secret, and for a stronger
one: it works on its own for up to an hour, so anyone who could read the table
could otherwise act as the instructor in the picker.

The host's destination for a deep-link launch becomes:

```
/lti/deep-link?id=<launch_id>#grant=<grant>
```

A fragment is never sent to a server, never appears in a `Referer`, and is
never written to an access log. Both launch paths deliver it: browsers keep a
fragment from a `303`'s `Location`, and the bridge navigates to the `location`
it was given.

The launch still sets the learner cookies. The grant is bound to that session,
so the session has to exist, but the picker never reads the cookies.

#### Resolving the Grant

A new core command, `core.app.lti.resolveDeepLinkGrant({ launch_id, grant })`,
returns the `UserAuth` of the instructor who launched, or fails. It requires all
of:

- a `pending_deep_links` row for `launch_id` with `sha256(grant)` equal to its
  `grant_hash` under a constant-time comparison;
- `expires_at` in the future and `completed_at` null;
- the row's session live under the same rule access verification uses: not
  ended, unexpired, its `session_version` equal to the account's, and the
  account enabled.

Every existing core command the picker calls takes a `UserAuth`, so none of them
change. `handleDeepLink` already refuses a launch that belongs to a different
user.

#### The Picker's Requests

The picker makes three kinds of request, and each carries the grant in an
`X-Modulus-Deep-Link-Grant` header beside the launch id:

| Request | Endpoint | Replaces |
| --- | --- | --- |
| The instructor's activity codes | `GET /routes/lti/deep-link/activity-codes?launch_id=…` | `listActivityCodesFn` in the route loader |
| A code's activities | `GET /routes/lti/deep-link/activities?launch_id=…&id=…` | The same route, authenticated by the session |
| Submit the selection | `POST /routes/lti/deep-link/submit` | `deepLinkingFn` (`appSessionMiddleware`) |

All three are server routes, not server functions. Server functions here exist
to carry a cookie session through the renewal boundary. The grant needs neither
renewal nor the boundary, and a plain `fetch` can set the header without client
middleware.

All three answer failures the same way:

| Failure | Status | The picker shows |
| --- | --- | --- |
| The grant is missing, wrong, expired or already used, or its session has ended | `401` | The relaunch message |
| The database is unavailable, while resolving the grant or afterwards | `503` | Retry |
| Input the instructor can correct (submit only) | `200` with a failed form state | The form's errors, as today |

Today the activities route answers `500` when the database fails after the
session check; that becomes `503`. Other failures stay as they are.

The submit endpoint calls `runDeepLinking` (`.../actions/deep-linking.logic.ts`)
with the resolved context and returns its `DeepLinkingFormState` as JSON.
`runDeepLinking` changes in one respect. Today it turns every unmapped core error
into "An error occurred" and drops the code; it now reports an outage and an
unusable grant to its caller separately, so the endpoint can choose the status.
Core gives an unusable grant its own error code, because `ERR_DEEP_LINKING` also
covers failures such as an activity code that no longer exists.

**One submission per grant.** `handleDeepLink` registers the activity and adds it
to the activity code before it signs. Two submissions at once, for different
activities, could otherwise both make those changes. It therefore runs one
transaction that:

1. claims the grant, by setting `completed_at` where it is null, and refuses the
   submission if no row matched;
2. registers the activity, adds it to the code, and signs the response.

A second submission waits on the row until the first finishes. Any failure,
including a denied URL or a signing error, rolls everything back, so the
instructor can correct the form and send it again. A failure of the transaction
itself is reported as `ERR_DATABASE`, as `withSessionTransaction` does, so an
outage is still recognised as one.

The host has no logger redaction list, and nothing in it logs request headers
today. The new endpoints log neither the grant nor the request headers, and a
failed resolution logs the launch id alone.

#### The Picker Page

The `/lti/deep-link` loader no longer resolves a session. It validates `id` and
returns it. On mount, the page:

1. reads `grant` from `location.hash`;
2. removes the fragment with `history.replaceState`;
3. keeps the grant in memory and, when `sessionStorage` is usable, under a key
   naming the launch id, so a reload keeps working;
4. loads the activity codes, then renders `DeepLinkingForm` as today.

`DeepLinkingForm` takes a request function instead of calling `fetch` and the
server function itself. It keeps its error states: an outage offers Retry, and a
`401` shows the relaunch message. A grant cannot be renewed, so the
renew-and-retry on `401` added in 635ac5f is removed. Without a grant, the page
shows the relaunch view that `recoveryFor` gives a framed learner.

The page no longer renders `SessionIdentity`. The grant fixes whose submission
this is, so the expected-principal check the session needed (review R5) holds by
construction.

### Part 4: The Framed-Launch Fallback

This part applies to `start-activity` and `view-dashboard` launches only.
Deep-linking launches do not need it.

| Launch | Result |
| --- | --- |
| Not framed | Cookies set, then straight to the destination, as today |
| Framed activity, session kept | The activity, after one extra redirect |
| Framed activity, session lost | The fallback page |
| Framed activity, session check unavailable | A retry page |
| Framed dashboard | The fallback page, always |

#### The Continue Step

On the cookie path, `Sec-Fetch-Dest` on the launch POST says whether the launch
is framed: `iframe` means yes, and any other value means no. A missing header
means unknown, and is treated as framed; the fallback page settles it in the
browser. On the bridge path, the bridge reports `framed` itself.

A server cannot tell whether a browser kept a cookie until the next request, so
for a framed launch the shared continuation sets the cookies and redirects to:

```
/routes/lti/launch/continue?t=<handoff>
```

`<handoff>` is a JWT signed by the host with `SESSION_SECRET` (HS256), with the
audience `lti-continue` and a two-minute expiry. It carries the launch type, the
issued session's `sid`, the destination, and the relaunch data below. Core's
launch response gains `session_id` for these two launch types, since it returns
only the tokens today. The handoff confers nothing on its own: it names a
destination and holds no credential. An invalid or expired handoff gives
`/lti/error?code=session_expired`.

For a dashboard, the continue handler shows the fallback page without looking at
the session. For an activity, it reads the learner session the request carries:

- **The access cookie arrived and its `sid` matches the handoff:** `303` to the
  destination. That request already went through the same cookie checks the
  agent's `/authorize` request will face.
- **The session could not be checked**, because the database is unavailable:
  `503` with a page that says Modulus is temporarily unavailable and offers
  **Try again**, which reloads the same URL. An outage is never blamed on the
  browser's cookies.
- **Otherwise:** `200` with the fallback page.

The `sid` comparison matters. If the browser rejected the new cookies but still
holds older partitioned ones, possibly another learner's on a shared machine,
"some session arrived" is not enough. The agent would then authorize as the
wrong learner.

Every framed activity launch takes this step, including one whose state cookie
arrived. That cookie is always `SameSite=None`, while the session cookies'
`SameSite` is configurable, so one can survive when the others do not. Launches
known to be top-level skip the step.

**A fallback page that is not framed.** This can happen only when the header was
missing. The page's data block holds the destination, and its script goes
straight there with `location.replace` when `window.top === window.self`, for
activities and dashboards alike. That is what a top-level launch does today:
set the cookies and redirect without checking them. The page's message and
button stay hidden until the script has found that the page is framed.

#### Asking Canvas to Relaunch

`LmsAdapter` (`packages/lti`) gains an optional method:

```ts
fullWindowRelaunch?(launch: ResourceLinkLaunchRequest):
  | { url: string; placement: string; resource_link_id: string }
  | null
```

`canvasAdapter()` implements it from the `target_link_uri` claim, the
`https://www.instructure.com/placement` claim and the resource link claim's
`id`, and returns `null` when the placement is missing. The other two are
required by the schema, so a launch without them is refused earlier.
`platformMessageSchema` strips claims it does not list, and the placement claim
is one of them. The resource link schema in `packages/lti` therefore gains it, as
`z.string().optional().catch(undefined)`. A plain optional string would reject
the whole launch over a value of another type; this treats it as missing. The new
adapter method is optional, so `LMS_CONTRACT_VERSION` does not change. Core
includes the result in the launch response for `start-activity` and
`view-dashboard`, and the host puts it in the handoff.

The fallback page offers one button, **Open in a new tab**. For an activity, the
page says the browser blocked Modulus from keeping the learner signed in inside
Canvas. For a dashboard, it says the dashboard opens in its own tab, and does not
blame the browser. The button's script is served from `/routes/lti/bridge.js`
too. It posts:

```js
window.parent.postMessage(
  {
    subject: 'requestFullWindowLaunch',
    data: { url, placement, resource_link_id, launchType: 'new_window' },
  },
  '*'
)
```

Canvas then launches the tool again at top level, with a new login and a new
session. Every cookie there is first-party, so the existing flow works. A plain
link would not do: the framed session's cookies are partitioned to the LMS, so
the new tab would open signed out. The original frame keeps showing the fallback
page, and its unused session expires. The message carries no credential, so
the `'*'` target origin that Canvas's documentation uses is acceptable here.

Without relaunch data, for example on a platform other than Canvas, the page
shows no button. It tells a learner to ask their instructor to set the link to
open in a new tab. For a dashboard, it says to ask the LMS administrator.

## Data and Migration

One new table, which replaces `lti_nonces`, and three new columns:

```ts
// lti_login_states — one row per login, from its initiation until its launch.
state: varchar('state', { length: 40 }).primaryKey(),
secret_hash: text('secret_hash').notNull(),
nonce: varchar('nonce', { length: 40 }).notNull(),
issuer: text('issuer').notNull(),
created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
used_at: timestamp('used_at', { withTimezone: true }),

// pending_deep_links — added columns, nullable for rows written before them.
grant_hash: text('grant_hash'),
session_id: uuid('session_id').references(() => userSessions.id, { onDelete: 'cascade' }),
completed_at: timestamp('completed_at', { withTimezone: true }),
```

Each change ships as a Drizzle migration, a dated release script in
`packages/core/src/database/sql/`, and a regenerated baseline. The login-record
script drops `lti_nonces`.

This migration is incompatible with the previous application version. A brief
interruption to LTI launches during deployment is accepted while Modulus remains
pre-production. The release notes say so, since the packages are public.

A pending row without a `grant_hash` never resolves a grant. Such rows live for
an hour, so no backfill is needed: an instructor mid-picker at deploy time
relaunches.

The housekeeping worker prunes `lti_nonces` and expired pending deep links today.
`pruneExpiredLoginStates` replaces `pruneExpiredNonces` there, and `insertNonce`
and `claimNonce` give way to inserting and claiming the login record.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `USER_COOKIES_PARTITIONED` | `true` when both learner cookies are `Secure`, otherwise `false` | Write the learner session and refresh cookies with `Partitioned` |
| `LTI_PLATFORM_STORAGE` | `enabled` | `disabled` ignores `lti_storage_target`, leaving only the cookie path |

Browsers drop a `Partitioned` cookie that is not `Secure`, so config validation
rejects `USER_COOKIES_PARTITIONED=true` unless both cookies are `Secure`.
Deriving the default from `Secure` keeps a plain-HTTP development setup working
without a new setting.

Config validation also logs a startup warning when learner cookies are not
`SameSite=None`. Such cookies cannot work in a cross-site frame in any browser.
It is a warning, not an error, because a same-site deployment is legitimate.

Both `.env.example` files, in `apps/gradebook` and
`packages/host-tanstack-start`, set the learner cookies to `SameSite=None` and
`Secure`, with a comment explaining why. They use `lax` and insecure cookies
today.

`LTI_PLATFORM_STORAGE` exists because Canvas's documentation of the message
replies is inconsistent. If a Canvas release behaves differently, it is the
rollback lever that needs no deploy.

## Host Changes

New host routes. Each needs a route file in `apps/gradebook` and in every
downstream installation; the release notes list them, as the
[host route manifest spec](./2026-12-11-host-route-manifest-and-check-spec.md)
expects:

| Route | Kind |
| --- | --- |
| `/routes/lti/bridge.js` | Server route; the bridge script |
| `/routes/lti/launch/complete` | Server route; POST |
| `/routes/lti/launch/continue` | Server route; GET |
| `/routes/lti/deep-link/activity-codes` | Server route; GET |
| `/routes/lti/deep-link/submit` | Server route; POST |

Changed: the login and launch handlers, the shared launch continuation,
`/routes/lti/deep-link/activities` (grant instead of session), the
`/lti/deep-link` route and page, `DeepLinkingForm`, the cookie helpers,
`isFramedPath`, the LTI error slugs, and config. `deepLinkingFn` and
`listActivityCodesFn` are removed; the picker is the only user of each.

## Tests

### Unit and Integration

**Core** (`--mode=node` for unit tests, `--mode=integration` for repository
tests):

- `handleLogin`: every login writes one record with its state, secret hash, nonce
  and issuer; the secret is not in the redirect URL; the target origin is returned
  only with `lti_storage_target`.
- Login-record claim: success; an unknown state; an expired or used record; a
  wrong secret, which leaves the record claimable; two concurrent claims, of
  which exactly one succeeds.
- A failed insert or claim of the login record, and a failed grant lookup, log
  neither the secret nor the grant.
- `handleLaunch`: a token whose nonce belongs to a different login is refused.
- `resolveStorageTarget`: an origin for a live record, nothing for an expired,
  used or unknown one, and never the secret.
- `resolveDeepLinkGrant`: success; a wrong grant; an expired or completed row; a
  null `grant_hash`; an ended session; a changed `session_version`; a disabled
  account.
- `handleDeepLink` sets `completed_at`, and a second submission with the same
  grant fails. Of two concurrent submissions with different activity URLs, one
  succeeds and the other leaves no activity or association behind. A denied URL
  or a signing failure leaves no changes and a usable grant.
- The release scripts, applied to a database from the previous release, give the
  same schema as the baseline.

**`lms-canvas`:** `fullWindowRelaunch` from a full launch, and `null` when the
placement is missing. The claims pass through `platformMessageSchema` first, so a
stripped claim fails the test. A placement of the wrong type gives `null` and
does not fail the launch.

**Host:**

- Cookie helpers: `Partitioned` on writes and deletions; admin and flash cookies
  are never partitioned.
- Config: the derived default, the `Secure` rejection, and the `SameSite`
  warning.
- Login handler: `303` without a target, when platform storage is disabled, and
  when `Sec-Fetch-Dest` is `document`; the bridge page when it is `iframe` or
  missing. The cookie holds the secret in every case. The page has no inline
  script, its data block is complete, and it sends the headers in
  [Page and Response Headers](#page-and-response-headers).
- Data-block helper: values containing `</script>`, `<!--` and quotes stay inside
  the block and parse back unchanged.
- Bridge script (`jsdom`): the stored key and value; a reply with the wrong
  origin, the wrong `message_id` or no value; a missing target frame; a timeout;
  navigation in each case; an unframed page moves on at once; the relaunch
  message the button posts.
- Launch handler: all three rows of the table in
  [Launch](#launch).
- Completion endpoint: a cross-origin request is rejected; a wrong secret yields
  an error `location` with no cookies; success yields cookies and the same
  destination the cookie path gives, for each launch type and interstitial mode.
- Continue handler, for an activity: a matching `sid` gives `303`; a missing
  cookie, an unverifiable one, or a different `sid` gives the fallback page. For
  a dashboard: the fallback page even when the `sid` matches. Without relaunch
  data the page has no button. An outage gives the `503` retry page, and an
  invalid or expired handoff gives `session_expired`.
- Framing: `iframe` and a missing header go through the continue step, and
  `document` does not. An unframed fallback page navigates to the destination
  (`jsdom`).
- Deep-link endpoints, all three: a missing, wrong or used grant gives `401`; an
  outage gives `503`, both while resolving the grant and afterwards; a
  correctable form error gives `200` with its form state; success returns today's shapes; every response is `no-store`.
- Picker (`jsdom`): reads and strips the fragment; sends the header on all three
  requests; survives a reload with `sessionStorage`; shows the relaunch view with
  no grant; keeps its existing load-failure behaviour.

**HTTP session suite** (`test:session`, against the built server): the
`Set-Cookie` attributes for learner and state cookies; a replayed launch, now
`session_expired`; the bridge and fallback pages' own policy, without
`frame-ancestors`, with CSP enabled; `no-store` on the responses that need it; a
full platform-storage launch, with the test acting as the browser. It reads the
secret from the login bridge page's data block and posts it to the completion
endpoint. The bridge script itself is covered by the `jsdom` tests above.

The suite's `deepLinkingFn` cases (`lti-business.session.ts`) are replaced by
cases for the grant endpoints: no grant, a wrong grant, a grant whose session has
ended, and success with no cookies sent.

### Browser Matrix

Neither Canvas's frames nor browser cookie policy can be automated here, so each
part is verified by hand before release. **Canvas and Modulus must be served
from different registrable domains**, and the activity page must load a
development build of the agent (see [Development Setup](#development-setup)).

| Browser | Framed activity (agent authenticates) | Framed dashboard | Deep link | New-tab activity |
| --- | --- | --- | --- | --- |
| Chrome | | | | |
| Chrome Incognito | | | | |
| Firefox (default) | | | | |
| Firefox, `cookieBehavior=1` | | | | |
| Brave | | | | |
| Safari, macOS | | | | |
| Safari, iOS | | | | |

Expected: every cell works. A framed activity either works in the frame or shows
the fallback. A framed dashboard always shows the fallback. The relaunch from the
fallback works in both cases.

## Delivery

Each step is a separate pull request against `develop`.

1. **A cross-site development setup.** The agent's development bypass of the
   issuer check and its package guards
   ([Development Setup](#development-setup)). Update `AGENTS.md` (Running
   locally), `docs/22-testing.md` and `docs/15-agent.md`: the local Canvas and
   Modulus hostnames must be on different registrable domains, and the activity
   page loads a development build of the agent. Every later step is verified
   this way.
2. **Partitioned cookies** (Part 1). Small, and on its own it should fix Chrome
   with third-party cookies blocked. Verify that against the matrix before
   starting step 3.
3. **The login record** (Part 2, first half). Replaces `lti_nonces` and changes
   the state cookie's value. No visible change.
4. **Platform storage** (Part 2, second half), with the CSP exemption, the page
   headers and the data-block helper.
5. **The deep-link grant** (Part 3). After this step, deep linking works in
   every browser.
6. **The framed-launch fallback** (Part 4), with the CSP exemption for the
   continue page.

Documentation moves with each step:

- `docs/11-data-model.md`: `lti_login_states` in place of `lti_nonces`, and the
  new `pending_deep_links` columns.
- `docs/13-lti.md`: the login and launch flows, and the "Framed launches are not
  detected" note, which step 6 resolves.
- `docs/12-authn-authz.md`: issue #10, decided; the deep-link grant.
- `docs/19-deployment.md`: the new variables, the CSP-exempt paths, and the
  warning about a framed dashboard, which step 6 resolves.
- `docs/21-security-and-privacy.md`: the grant and platform storage, and the two
  open questions this settles: the framing policy and issue #10.

## Trade-Offs and Alternatives

- **The Storage Access API.** Rejected. It needs a click inside the frame and a
  browser prompt. Safari and Firefox also refuse it unless the user recently
  visited Modulus at top level, so learners would first be sent through a popup.
  It grants unpartitioned access, which Modulus does not need.
- **A cookieless agent.** Rejected. Agent tokens are bound to one activity, and
  each Ximera page authorizes again, so the frame would need a learner-level
  credential able to mint tokens for any activity. On Ximera's origin it would
  break the boundary that keeps learner credentials on Modulus's origin. In
  Modulus-origin storage it would turn `/authorize` into a script page, and that
  storage may itself be blocked. It amounts to reimplementing partitioned
  cookies by hand.
- **A general bearer session for every framed page.** Rejected. Only deep linking
  must work inside the frame. A grant limited to one launch and three endpoints
  can do far less harm than a session token, and everything else can fall back
  to a new window.
- **The grant in the query string.** Rejected. It would reach access logs and
  history, and a `Referer` on same-origin requests.
- **Rendering the picker in the response to the launch POST.** Rejected. Start
  renders routes, not server-route responses, and a reload would ask to resubmit
  the POST.
- **Holding the `id_token` on the server between the bridge and completion.**
  Rejected. It would put learner PII at rest for no gain: the page can hold it
  for the few seconds it takes.
- **Keeping the issuer in the state cookie.** Rejected. It is sound, because only
  the server sets that cookie, but platform storage needs a secret the server can
  check. Two kinds of proof would need two checks.
- **Keeping `lti_nonces` for one more release.** Rejected. It would let the old
  version keep serving launches during a rolling deploy, but there are no
  production users to protect.
- **Taking the continue step only after the launch bridge.** Rejected. A state
  cookie that arrives suggests the session cookies will too, but does not prove
  it. The step costs one redirect.
- **Allowing the dashboard in a frame.** Rejected. It means choosing which origins
  may frame learner pages, for a page Modulus's Canvas registration already opens
  in a new tab.
- **Other ways to bypass the registry in development.**
  - A runtime switch, such as a query parameter, a `localStorage` value or an
    option to `createModulusAgent`, would ship in the published agent, and a
    hostile page could set it. Rejected.
  - `process.env.NODE_ENV` would leave the decision to each consumer's bundler.
    The library build would ship the bypass to every downstream bundle, and the
    standalone `./browser` script has no `process` at all. Rejected.
  - Adding development hosts to the public registry publishes private hostnames
    and needs a registry change per developer. Rejected.
  - A configurable registry URL with a local registry would work, but it needs a
    service to run, and a configurable URL is itself a runtime switch unless it
    too is compiled out.
  - A development list of accepted issuers, also compiled out, would keep the
    registry path exercised for other issuers. It needs an environment variable
    and its parsing for little gain in local testing. Not adopted; it can be
    added later behind the same build-time mechanism.
  - A labeled `DEV:` block removed with rolldown's `dropLabels` would remove the
    code even if constant folding failed. Folding was verified to work, so the
    label, and the Biome `noConfusingLabels` exception it needs, add nothing.
- **Requiring "Load in a new tab".** Not enough on its own. Instructors cannot
  choose it for deep linking, and learners cannot choose it at all.

## Honest Notes & Open Questions

- **Canvas's own documentation is inconsistent.** It names the `put_data` reply
  `lti.fetchWindowSize.response`, the `get_data` reply `lti.get_data`, and uses
  an `http://` origin in an example. The bridge matches on origin and
  `message_id` only, which tolerates any subject. The origin must be checked
  against live Canvas.
- **Which Canvas sends `lti_storage_target`.** Hosted Canvas documents it. A
  self-hosted or development Canvas has to be checked; the target origin is
  taken from the registration's `authorization_endpoint`, so a registration
  still using `canvas.instructure.com` rather than `sso.canvaslms.com` will not
  match hosted Canvas's storage frame.
- **Safari and `Partitioned`.** caniuse lists support in Safari 18.4 and 26.2
  onward but not 18.5 to 26.1, while WebKit's tracking-prevention page says
  third-party cookies are blocked with no exceptions. Only the matrix will show
  which path Safari learners take. The design works either way: deep linking
  needs no cookie, and learners fall back to a new tab.
- **Chrome and `Partitioned` under blocking.** The spike recorded in issue #10
  found that, with third-party cookies blocked, headless Chrome returned
  partitioned cookies in a cross-site frame. Step 2 confirms it with real
  Canvas.
- **Firefox with `cookieBehavior=1`** may refuse partitioned cookies too. It is a
  rare, non-default setting, and the fallback covers it.
- **Popup blocking.** Whether Canvas's new window, opened in answer to a
  `postMessage`, counts as user-initiated is unknown. If the matrix shows it
  blocked in a supported browser, change the button to
  `launchType: 'same_window'`, which replaces the Canvas page. That should avoid
  popup blocking but is more disruptive. This is a choice made after testing, not
  a fallback at run time.
- **The agent's own storage.** The agent keeps its OAuth transaction in the
  activity origin's `sessionStorage`. Whether a cross-site frame still gets
  partitioned `sessionStorage` with third-party cookies blocked is unverified in
  Safari and Firefox; it worked in the issue #10 spike in Chrome. If not,
  the agent reports `storage_unavailable` even though Modulus's session is fine. The matrix's "agent authenticates" column checks it.
- **Rich Content Editor placements.** Without the sibling storage frame, those
  launches fall to the cookie path. Canvas's suggested `'*'` fallback is
  deliberately not implemented. Revisit if Modulus adds an editor placement.
- **Reloading the picker** depends on `sessionStorage`. Where it is unavailable,
  a reload ends at the relaunch view.

## Where to go next

- [LTI](../docs/13-lti.md) — the login, launch and deep-linking flows this
  changes.
- [AUTHN-AUTHZ](../docs/12-authn-authz.md) — learner sessions, the recovery
  decision, and the agent flow.
- [Revocable sessions spec](./2026-12-11-revocable-sessions-spec.md) — the
  session liveness rules the deep-link grant reuses.
- [Host route manifest spec](./2026-12-11-host-route-manifest-and-check-spec.md)
  — how downstream installations learn about new route files.
- External: Canvas
  [Window.postMessage](https://canvas.instructure.com/doc/api/file.lti_window_post_message.html)
  and [LTI launch overview](https://canvas.instructure.com/doc/api/file.lti_launch_overview.html);
  1EdTech [Client Side postMessages](https://www.imsglobal.org/spec/lti-cs-pm/v0p1),
  [Platform Storage](https://www.imsglobal.org/spec/lti-pm-s/v0p1), and the
  [OIDC implementation guide](https://www.imsglobal.org/spec/lti-cs-oidc/v0p1).
