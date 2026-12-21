---
title: "Data Model"
path: "data-model"
summary: "The Modulus Postgres schema: identity and RBAC, revocable learner and admin sessions with their session versions, the activity and unscoped cohort graph, canonical activity URL identity and the per-code URL prefix, the sitewide activity URL allowlist, academic scopes, scope-partitioned learner signals, LTI passback, agent OAuth storage, and the conventions shared across them."
---

# Data Model

This is the canonical reference for the Modulus database schema. It is the shared
vocabulary the subsystem docs build on, so it is worth reading before
[LTI](./13-lti.md), [AGENT](./15-agent.md), or [AUTHN-AUTHZ](./12-authn-authz.md).

The schema is defined with [Drizzle ORM](https://orm.drizzle.team) in
`packages/core/src/database/schema/source/`, re-exported through
`schema/index.js`, and is the *only* thing the repository layer touches — all SQL
lives in `*Queries`/`*Mutations` classes (see
[CORE-COMPOSITION → Anatomy of a Module](./10-core-composition.md#anatomy-of-a-module)).
Postgres is the only supported database.

## Conventions

A few patterns recur across nearly every table:

- **UUID primary keys.** Entities use `uuid` primary keys, generated as
  time-ordered **UUIDv7** in the service layer (`uuid`'s `v7`). Time-ordered ids
  keep inserts index-friendly and make ids roughly sortable by creation time.
- **Version counter (`vid`).** Mutable first-class entities (`users`, `roles`,
  `permissions`, the `admin_*` set) carry an `integer` `vid` defaulting to `1`.
  It is an optimistic-concurrency token: an update asserts the `vid` it read and
  bumps it, so a stale writer is detected rather than silently clobbering.
- **Timestamps.** `created_at` / `updated_at` come from a shared `timestamps`
  helper (`schema/common.ts`): `TIMESTAMPTZ` at microsecond precision, stored in
  UTC. Where a table needs only creation time it declares `created_at` alone.
- **Join tables use composite primary keys.** Many-to-many links
  (`role_user`, `enrollment`, `activity_activity_code`, …) are keyed by the
  columns they join, so the link itself enforces uniqueness.
- **Cascade with intent.** Foreign keys generally `ON DELETE cascade`, with
  deliberate exceptions called out in the schema (e.g. `activity_activity_code`
  does *not* cascade from the activity-code side because an activity may be shared
  by several codes; `activity_codes.created_by` is `set null`).

## Entity Groups

The tables fall into nine groups.

### 1. Identity & access — learners

The learner-facing actor (`app` domain). `users` is the spine; a user may
authenticate through any of several providers, which is why the table carries
`password`, `github_id`, `google_id`, and the LTI pair `lti_iss` / `lti_sub`
side by side, plus lifecycle flags (`is_enabled`, `is_email_verified`,
`agreed_to_terms`, `failed_login_attempts`, `last_login*`). Its
`session_version` (`integer`, default `1`) is the account's **session version**:
every account-wide revocation increments it, and a session or agent token whose
version differs is no longer usable (see [Sessions](#9-sessions)). The
`remember_me` column no longer controls sessions: whether a session's refresh
cookie persists is recorded on the session, from the sign-in that created it.

Authorization is role-based:

- **`roles`** — named roles with a unique `machine_name` and an `order`.
- **`permissions`** — one row per `ability` string (e.g. `account:read_own`)
  belonging to a role. Abilities are the strings asserted by commands; see
  [AUTHN-AUTHZ](./12-authn-authz.md).
- **`role_user`** — the user ⇄ role assignment (composite PK).

Two supporting flows hang off identity:

- **`registrations`** — a pending self-registration (name, email, a
  `verification_code`, `attempts`, `ip`) that exists *before* a `users` row, until
  email verification promotes it.
- **`email_change_requests`** — a pending email change awaiting its
  `verification_code`.

And one audit table:

- **`user_logins`** — an **insert-only** login audit (`time`, `user_id`,
  `provider`, `ip_address`, and a `user_login_outcome` enum:
  `success` / `failed_no_password` / `failed_bad_password` / `failed_disabled`).
  `user_id` is deliberately **not** a foreign key: the table is meant to be
  append-only and pruned by age, and is a candidate for conversion to a
  TimescaleDB hypertable — a foreign key's `ON DELETE` behaviour would conflict
  with both goals. Indexed by `time DESC` and by outcome.

### 2. Identity & access — administrators

A **parallel, separate** RBAC set for the `admin` domain — the schema-level
expression of the actor separation in
[ARCHITECTURE → Three Actor Domains](./09-architecture.md#4-three-separate-actor-domains).
`admin_users` (with an `is_super_admin` flag), `admin_roles`,
`admin_permissions`, and the `admin_role_admin_user` assignment table mirror the
learner tables but are entirely distinct — an admin is not a `users` row, and the
two ability namespaces never mix. `admin_users.session_version` works as
`users.session_version` does.

### 3. Activities & grouping

This is the graph that connects learners to Ximera content.

```
        activity_codes ──< activity_activity_code >── activities
              │  │
              │  └──< activity_code_member >── users
              │                                  │
              └──────────< enrollment >──────────┘
                          (code, user)
```

- **`activities`** — a Ximera activity/page, identified by a unique `url` (plus
  optional `name`). The column is `varchar(255) not null unique`, and what it
  holds is a **canonical activity URL**.

  A canonical activity URL is the [WHATWG `URL`](https://url.spec.whatwg.org/)
  serialization of the submitted string with query and fragment removed. One
  pure function produces it, and every reader and the single writer use it:

  Removing the query and fragment is a **Modulus authoring contract**, not a
  claim that URLs differing only in those components serve the same content.
  An activity is addressed by its path, which is how the agent already reports
  it. A page that needs distinct activities authors distinct paths. That is
  why instructor input carrying a query or fragment is rejected rather than
  stripped: silently dropping it would merge content the instructor meant to
  keep apart.

  ```ts
  // packages/core/src/modules/activity-registration/activity-url.ts
  export const normalizeActivityUrl = (value: string): string | null => {
    const url = parseUrl(value)
    return url === null ? null : serializeWithoutComponents(url)
  }
  ```

  It is idempotent — normalizing a canonical URL returns it unchanged — and it
  returns `null` for a string the platform parser rejects. A value with no
  canonical form cannot name an activity, so every lookup treats it as "not
  found" without touching the database.

  **The canonical form is the identity, and the identity is deliberately
  narrow.** These spellings all resolve to one `activities` row:

  | Submitted | Stored / looked up | Why |
  | --- | --- | --- |
  | `HTTPS://CONTENT.TEST:443/lesson` | `https://content.test/lesson` | Scheme and host are lowercased; an explicit default port is dropped |
  | `https://content.test` | `https://content.test/` | The root path is supplied |
  | `https://content.test/a/../lesson` | `https://content.test/lesson` | Dot segments are resolved |
  | `https://bücher.example/` | `https://xn--bcher-kva.example/` | An internationalised domain serialises as ASCII |
  | `https://content.test/lesson?x=1#top` | `https://content.test/lesson` | Query and fragment are excluded from identity — including an empty `?` or `#` |

  **Everything else stays significant**, because merging two activities that are
  genuinely different would combine the learner progress and page state stored
  against them:

  | These remain distinct | Why |
  | --- | --- |
  | `/Lesson` and `/lesson` | Path case can identify different resources |
  | `/lesson` and `/lesson/` | A non-root trailing slash can change routing and relative-link resolution |
  | `/a//b` and `/a/b` | Repeated path separators can carry application meaning |
  | `/lesson` and `/lesson/index.html` | An index-document alias is a server convention |
  | `content.test`, `www.content.test`, and `content.test.` | Host aliases are not inferred and a trailing domain dot is not stripped |
  | `/a%2Fb` and `/a/b` | A reserved separator is never decoded into path structure |
  | `/%7euser`, `/%7Euser`, and `/~user` | See the percent-encoding limit below |

  :::note[Percent-encoding is a deliberate limit]
  `URL` serialization is not a complete implementation of
  [RFC 3986 §6.2.2](https://www.rfc-editor.org/rfc/rfc3986.html#section-6.2.2).
  It preserves the case of an existing percent escape and does not decode
  escapes for unreserved characters, so `/%7euser`, `/%7Euser`, and `/~user`
  are three activities. Adding those equivalences would need component-aware
  processing and matching changes to allowlist paths and rule collisions, and
  was deliberately left out. Modulus resolves equivalent *spellings* of a URL;
  it does not claim to merge every standards-equivalent URL.
  :::

  Modulus also never establishes equivalence over the network. It follows no
  redirects, resolves no DNS aliases, and reads no HTML canonical link, because
  those answers depend on a publisher's routing and can change under it.

  **The unique key and the length bound are both measured on the canonical
  form.** `insertActivity` inserts the canonical key with
  `ON CONFLICT (url) DO NOTHING`, so two concurrent registrations of two
  spellings of one page contend on the same value and resolve to one row. The
  255-character bound is checked on the key that would be stored, not on the
  submitted string — a default port or dot segment can shrink a URL into range,
  and percent-encoding or punycode can grow one out of it. Only a previously
  unseen activity is measured against it — the lookup-before-admission order is
  described in
  [AUTHN-AUTHZ → Admitting the Activity URL](./12-authn-authz.md#admitting-the-activity-url).

- **`activity_codes`** — the institutional grouping/whitelist mechanism described
  in the summary doc: a public `code` and a `private_code`, an optional
  `url_prefix` that scopes which activity URLs the code covers, a `description`,
  and `created_by`. Activity codes are what let an institution control which
  activities are accessible and reuse a set across courses/semesters.

  `url_prefix` is `varchar(255)` and nullable, where `null` or empty means "no
  constraint". Unlike an activity URL, a submitted prefix is **canonicalized on
  the way in**: `urlPrefixSchema`
  (`packages/core/src/modules/app/activities/schemas.ts`) stores the canonical
  form, and its 255-character bound is measured on that output. Storing the
  prefix canonically is what lets the comparison against a canonical activity
  URL be an ordinary string `startsWith()`:

  ```ts
  // packages/core/src/modules/activity-registration/activity-url.ts
  export const matchesActivityUrlPrefix = (value: string, prefix: string): boolean => {
    const candidate = validateInstructorActivityUrl(value)
    const base = validateInstructorActivityUrl(prefix)
    return candidate.ok && base.ok && candidate.url.startsWith(base.url)
  }
  ```

  Those `startsWith()` semantics are retained on purpose, so an authored
  non-root trailing slash keeps narrowing the prefix. The activity URL
  `https://content.test/coursework` matches the prefix
  `https://content.test/course`, because the comparison does not stop at a path
  segment boundary; it does not match the prefix
  `https://content.test/course/`. An instructor who means the subtree alone
  writes the trailing slash.
  This is **not** the allowlist rule matcher, which strips trailing slashes
  and matches at path-segment boundaries — the two comparisons are separate by
  design. Rows written before prefixes were canonicalized may still hold a
  query, fragment, or literal space; deep linking reports such a prefix against
  the activity code rather than treating it as no constraint.
- **`activity_activity_code`** — which activities belong to which code (M:N).
- **`activity_code_member`** — which users administer a code (M:N). This is the
  instructor-facing access relation: membership is what lets a user open a code's
  dashboard and reports.
- **`enrollment`** — the two-column relation `(activity_code_id, user_id)`, which
  is the primary key, plus an immutable `created_at`. It answers exactly one
  question: which activity codes a learner is enrolled under. It carries no
  activity, no scope, and no lifecycle flag, so a learner has at most one
  enrollment per code however many of the code's activities they open, and a
  repeated launch neither inserts a second row nor rewrites `created_at`. Which
  activities appear for an enrolled learner comes from `activity_activity_code`,
  not from the enrollment itself.

  Enrollment is the learner-reporting cohort; `activity_code_member` is
  instructor access. The two are separate relations and a user may appear in
  either, both, or neither. Both deliberately remain broad and unscoped — scope
  is applied only when learner state is read or written — and that independence
  from scope is a design choice, not an omission: a cohort that survives across
  terms is what makes the relation reusable.

  Enrollment is written by one shared operation
  (`packages/core/src/modules/app/activities/services/enrollment.ts`), which both
  a verified LTI resource-link launch and `startActivity` call. It writes only
  when core's own records show the activity is associated with the code. Under
  current policy an instructor who performs a resource-link launch is enrolled
  alongside learners. Nothing else creates an enrollment — not cumulative
  progress, not agent authorization, not activity auto-creation, and not
  navigation between authored pages.

- **`activity_url_allowlist_rules`** — the **sitewide activity URL allowlist**:
  which previously unseen activity URLs Modulus will admit as new `activities`
  rows. This is site trust policy owned by administrators, not curriculum
  structure, so it sits beside the graph above rather than in it, and instructors
  and learners never see it.

  | Column | Type | Meaning |
  | --- | --- | --- |
  | `id` | `uuid` PK | UUIDv7, as everywhere else |
  | `origin` | `varchar(255)` not null | The normalized origin the rule admits, e.g. `https://ximera.example.edu` |
  | `path_prefix` | `varchar(255)` not null, default `'/'` | The normalized subtree root within that origin. `/` admits the whole origin |
  | `description` | `varchar(1024)` | An administrator's note explaining why the rule exists |
  | `is_enabled` | `boolean` not null, default `true` | A disabled rule admits nothing and keeps its description and provenance |
  | `created_by` / `updated_by` | `uuid` → `admin_users.id`, `on delete set null` | Provenance |
  | `created_at` / `updated_at` | `timestamps` | As everywhere else |

  A **`unique (origin, path_prefix)`** constraint
  (`activity_url_allowlist_rules_origin_path_prefix_idx`) makes each normalized
  base URL a single row. `path_prefix` defaults to `'/'` rather than being
  nullable so that constraint needs no `NULLS NOT DISTINCT` reasoning. Because
  normalization collapses `https://example.edu`, `https://example.edu/` and
  `https://example.edu:443/?x=1` onto one pair, creating a rule reports a
  collision with an existing row — including a disabled one, which can be
  re-enabled with its description and provenance intact — rather than raising a
  constraint error at the administrator.

  **The table holds no learner or instructor data.** Provenance references
  `admin_users`, never `users`, and `on delete set null` keeps a rule alive when
  the administrator who wrote it is removed.

  With **no enabled rows**, every URL that passes admission syntax and length
  validation is allowed. An empty table and a table containing only disabled
  rules have the same behaviour. Once a rule is enabled, new URLs must match an
  enabled rule. The table governs **admission only** — no query joins `activities` to it, and no
  operation re-checks a URL that already has an `activities` row, so editing,
  disabling or deleting a rule never withdraws access to existing content.
  Because the lookup that decides "already seen" is on the canonical URL, that
  grandfathering covers every spelling of an activity Modulus has accepted, not
  only the one an instructor first typed. The
  rules are read by `ActivityRegistrationService`
  (`packages/core/src/modules/activity-registration/`), the only writer of
  `activities` rows outside seeds and fixtures, and managed through the admin
  commands gated by `activity-url-allowlist:list` / `:manage`
  ([AUTHN-AUTHZ → The Activity URL Allowlist Abilities](./12-authn-authz.md#the-activity-url-allowlist-abilities)).

### 4. Academic scopes

**`scopes`** defines opaque buckets that partition learner state and score
passback. A non-default row is identified by the platform-qualified pair
`(platform_id, external_id)` and may carry a nullable display `name`, nullable
descriptive `starts_at` / `ends_at`, and `last_verified_launch_at`. The external
id is retained inside Modulus and never sent to activity content.

The global fallback row has the fixed id
`00000000-0000-0000-0000-000000000000`, with null `platform_id` and
`external_id`. A check constraint permits that null identity only for the
fallback row; every other scope must have both identity columns. Existing or
unscoped data therefore remains explicit rather than relying on nullable foreign
keys.

### 5. Learner signals

The current learner state is partitioned by the token-bound
`(user_id, activity_id, scope_id)` tuple:

- **`progress`** — a `real` high-water mark normalized **0–1.0**, with
  `timestamps`. Its composite primary key is
  `(activity_id, user_id, scope_id)`.
- **`page_state`** — a `state` blob (currently `text`, defaulting to `'{}'`) that
  lets a learner resume an activity where they left off. Its composite primary
  key is `(user_id, activity_id, scope_id)`.
- **`progress_events`** — an append-only event stream recording each direct
  high-water-mark advance and cumulative contribution. Events carry the same
  scope and an optional `source_activity_id` for contributions.

`progress` and `page_state` are latest-state tables within a scope;
`progress_events` is progress history, not page-state history. All five tables
that gained `scope_id` use a non-null foreign key with the sentinel default.

### 6. LTI integration

Everything needed to be an LTI 1.3 tool and to passback grades (see [LTI](./13-lti.md)):

- **`lti_platforms`** — a registered LMS platform: `issuer` (unique), `name`,
  `client_id`, and the platform's `authorization_endpoint`, `token_endpoint`,
  `jwks_uri`, and `authorization_server`. Managed via the admin `ltiPlatforms`
  commands. The four endpoint columns are administrator-entered: the LMS
  adapter only suggests defaults, and an administrator holding
  `lti-platforms:edit` can correct them later. `issuer` is immutable after
  creation. The table has no version column, so concurrent edits resolve as
  last save wins (see [LTI → Editing a Registration](./13-lti.md#editing-a-registration)).
- **`lti_platform_deployments`** — `(platform_issuer, deployment_id)` pairs; a
  platform may have several deployments.
- **`lti_launches`** — short-lived storage of an in-flight launch (`launch` blob
  + `expires_at`).
- **`lti_nonces`** — one-time-use nonces (`used` flag) for **replay protection**
  on launches.
- **`lti_lineitems`** — the AGS passback ledger and durable work queue. Beyond
  the identity columns (`user_id`, `activity_id`, `scope_id`, `lineitem_url`,
  `platform_issuer`, `deployment_id`, `lti_user_id`) it tracks both what has been
  sent and the retry machinery the background worker relies on:

  ```ts
  submittable_progress          // scoped target value eligible for passback
  submitted_progress            // last value successfully submitted
  submission_eligible_at        // throttle/backoff schedule
  submission_lease_token        // fencing token for the active worker
  submission_lease_expires_at   // when another worker may reclaim it
  submission_error_*            // consecutive failure diagnostics
  ```

  These columns make passback **reliable at scale** — workers claim with
  lease-fenced updates, back off on failure, and recover expired leases after a
  crash. The flow is documented in
  [LTI Score Submission](./14-lti-score-submission.md), and worker config lives under
  `config.lti.score_submission`. Unique on `(user_id, activity_id, lineitem_url)`.
  Scope is deliberately absent from that unique key: a verified term change
  rebinds and resets the existing row instead of creating a second line item.

### 7. Agent authorization (OAuth 2.0 + PKCE)

Storage for the browser agent's authorization (see [AGENT](./15-agent.md)):

- **`agent_auth_codes`** — short-lived authorization codes for the OAuth
  Authorization Code flow. The `code_challenge` column is the **PKCE** challenge,
  bound to a `client_id`, `redirect_uri`, `user_id`, and `scope_id`. The scope is
  fixed before redirect and cannot be substituted at token exchange.
  `session_version` (`integer not null`) records the session version of the
  learner session that authorized the code; the exchange refuses a code whose
  version no longer matches the user's, and the issued token carries it as `sv`.

There is no agent refresh-token table: the agent renews its single access token
in-band, and the former `agent_refresh_tokens` table, which nothing used, has
been dropped.

Note the boundary this enforces, consistent with the
[data-isolation rule](./09-architecture.md#system-context-three-tiers): the agent's
authorization is tied to an opaque `users.id`, not to any LMS identity.

### 8. Reporting

- **`admin_reports_mau`** — a small precomputed rollup of monthly active users,
  keyed `(year, month)` with a `total`. The basis for the admin reports surface
  ([REPORTS](./18-reports.md)).

Instructor activity-code reports deliberately remain scope-agnostic. The query
first projects all scoped progress to one row per `(user_id, activity_id)` using
maximum progress, earliest creation, and latest update. It then intersects that
aggregate with two independent memberships of the selected code: the learner must
appear in `enrollment` for the code, and the activity must appear in
`activity_activity_code` for the same code. Because aggregation happens before
either join, no `scope_id` is exposed in the report, and an activity outside the
selected code cannot appear in it.

A report row is therefore a learner × associated-activity pair, and totals and
offset pagination operate on those pairs — not on enrollments, of which there is
now only one per learner and code. Ordering places nulls last with stable
ascending activity and user tie-breakers. A null `progress`, `created_at`, or
`updated_at` means the learner has no progress for that activity in any scope.

:::note[Status]
This view is a placeholder. Its row shape, its treatment of null progress, its
pagination contract, and whether configuration membership should be distinguished
from participation are all deferred to the long-term reporting and analytics
model.
:::

### 9. Sessions

Every learner or admin sign-in creates one row in **`user_sessions`** or
**`admin_sessions`**, and the session's tokens name it by id (`sid`). The two
tables have the same shape; they are named so as not to be confused with
`user_logins`, the sign-in audit. How sessions are issued, rotated, verified,
and ended is described in
[AUTHN-AUTHZ → Sessions & Token Refresh](./12-authn-authz.md#sessions--token-refresh).

| Column | Type | Meaning |
| --- | --- | --- |
| `id` | `uuid` primary key | The session id, `sid`. A UUIDv7. |
| `user_id` / `admin_user_id` | `uuid not null`, `ON DELETE cascade` | The account. Deleting the account deletes its sessions. |
| `origin` | `session_origin` | How the session started: `lti`, `password`, `google`, `github`, or `registration`. Admin sessions are always `password`. |
| `remember_me` | `boolean not null` | Whether the refresh cookie outlives the browser session. |
| `session_version` | `integer not null` | The account's session version when the session was created. |
| `generation` | `integer not null`, default `1` | The current refresh generation. Each rotation increments it. |
| `rotated_at` | `timestamptz` | When the generation last advanced. Null until the first rotation. |
| `grace_used` | `boolean not null`, default `false` | Whether the current generation has used its one grace issuance. |
| `created_at` | `timestamptz not null` | Creation time. |
| `expires_at` | `timestamptz not null` | The absolute deadline: creation plus the lifetime for the domain and origin. |
| `refresh_expires_at` | `timestamptz not null` | Expiry of the most recently issued refresh token. Used for cleanup. |
| `ended_at` | `timestamptz` | When the session ended. Null while it has not. |
| `end_reason` | `session_end_reason` | Why it ended: `sign_out`, `replay`, `account_revoked`, `replaced`, or `expired`. |

A session is **live** while `ended_at` is null, `expires_at` has not passed, its
`session_version` equals the account's, and the account exists and is enabled.
The version comparison makes an account-wide revocation take effect even before
the revoked rows are marked ended.

Each table has a partial index on the account id `WHERE ended_at IS NULL`, used
to end every live session on an account, and indexes on `ended_at` and
`expires_at` for cleanup. The housekeeping worker deletes a session once it has
ended or passed the earlier of `expires_at` and `refresh_expires_at`, and has
stayed that way for longer than `SESSION_RETENTION_SECONDS` (7 days by default).
Every LTI launch creates a learner session, so `user_sessions` grows with the
launch rate.

## The Data-Isolation Boundary, in Schema Terms

The Tier 2 ↔ Tier 3 rule — activities never receive learner PII — maps onto the
schema as a split between columns that live on `users` / LTI tables and the
minimal projection the agent is allowed to see:

| Stays in Modulus (Tier 2) | May reach an activity (Tier 3) |
| --- | --- |
| `users.email`, `username`, provider ids | opaque `users.id` (UUID) |
| `lti_*` issuer/sub/lineitem/platform data | display name |
| course / context identity | activity context / `activities.url` |
| raw scope external id and term dates | opaque `scope_id` and nullable display name |
| — | normalized `progress` (0–1.0) |
| — | `page_state` (activity-specific) |

The agent's access token payload is built to carry only the right-hand column set;
see [AGENT](./15-agent.md) and [SECURITY-AND-PRIVACY](./21-security-and-privacy.md).

## Migrations & Seeds

Core owns the schema and keeps it in two forms, one for development and one for
installations. Both live in `packages/core`, and Modulus supports PostgreSQL only.

- **The Drizzle schema is the development source of truth.** It lives in
  `packages/core/src/database/schema/`. `pnpm drizzle:generate` turns a change
  into a journal migration under `database/migrations/` (`0000_…`–`0017_…` plus
  the `meta/` journal), and `pnpm drizzle:migrate` applies the journal. Local
  and test databases — including the integration harness — are built this way.
- **Installations use reviewed SQL.** Every schema change also gets a dated
  release script in `database/sql/`, named `YYYY-MM-DD-NNN-<slug>.sql`, which
  mirrors one or more Drizzle migrations. Release scripts run in one
  transaction, are idempotent, and are never edited once released: an
  installation records each script's SHA-256 checksum and refuses a changed one.
- **The baseline** (`database/sql/baseline.sql`) creates the complete current
  schema in an empty database. It is generated from the Drizzle schema with
  `pnpm -F @modulus-learning/core schema:baseline`, reviewed, and committed. A
  database built from the baseline has the same tables, constraints, and
  indexes as one built from the journal; only column order differs.
- **The ledger** is the `modulus.schema_scripts` table — name, checksum, and
  time applied — in its own `modulus` schema, which Drizzle tooling does not
  manage. `modulus db init` creates it; `modulus db upgrade` adds to it.
- **The manifest** (`database/schema-scripts/manifest.gen.ts`) lists the name and
  checksum of every release script, so the boot-time check can run inside a host
  that bundles core and cannot read the SQL files. A unit test fails when it is
  stale; `pnpm -F @modulus-learning/core schema:manifest` regenerates it.

Only the baseline and the dated release scripts ship in the published package.
The `modulus-deploy-YYYY-MM-DD.sql` files in the same directory are `pg_dump`
snapshots of this repository's own installation, and `refresh-collation.sql` is
a maintenance script; neither is a migration. How the scripts are applied at
deploy time, and what the boot check does with the ledger, is described in
[Deployment](./19-deployment.md#database-schema-at-release).

- **The production bootstrap** (`database/bootstrap/`) creates the default
  scope row, which the baseline, being schema only, does not, and the reference
  roles and their permissions — the admin roles Manager, User, and Guest, and
  the app roles Everyone, Instructor, and Learner — from
  `database/bootstrap/reference-data.ts`. It inserts only missing rows, grants
  permissions only to roles it creates, and never changes or deletes a row, so
  it is safe to run repeatedly. `modulus db init` runs it; `modulus bootstrap`
  runs it on its own. `modulus admin create` adds an administrator with the
  Manager role, because admin abilities come only from roles.
- **Development seeds** in `database/seeds/` run in numbered order via `index.ts`
  (`pnpm drizzle:seed`). They **delete existing data first**, so they are for
  local and test databases only. They read the same reference data as the
  bootstrap, and the ordering encodes the dependency chain: admin identity
  (`01`–`04`) → learner identity (`05`–`08`) → activity codes and activities
  (`09`–`10`) → enrollment (`11`) → progress (`12`). Activity/code associations
  are seeded alongside the activities at step `10`, because the reporting
  intersection is empty without them.
- **Seeds deliberately create no `activity_url_allowlist_rules` rows.** A seeded
  database therefore allows all valid new activity URLs — activity codes, deep
  links, agent authorization and cumulative targets alike. An administrator can
  restrict new registrations by adding an enabled rule at `/admin/activities`.
  The seeded Manager role holds both allowlist abilities.

## Open Questions

These are flagged in the code or implied by the design, and are worth resolving
in a future revision:

- **`page_state.state` type.** Currently `text`; a `TODO` in the schema asks
  whether `jsonb` would be better (queryability, indexing) — relevant if
  page-state ever needs to be inspected server-side.
- **Page-state history.** `progress_events` records progress advances, but
  `page_state` remains latest-only. Whether page-state needs history, and whether
  event/audit tables move to TimescaleDB, remains open.
- **`user_logins.provider`.** A `TODO` asks whether this free-text column should
  become an enum like `outcome`.

---

## Where to go next

- [AUTHN-AUTHZ](./12-authn-authz.md) — how `users`/`roles`/`permissions` (and the
  `admin_*` mirror) become the three actor contexts and ability checks.
- [LTI](./13-lti.md) — how the `lti_*` tables drive launch, deep linking, and AGS
  passback.
- [AGENT](./15-agent.md) — how `agent_auth_codes` and the learner-signal tables
  are written from instrumented content.
