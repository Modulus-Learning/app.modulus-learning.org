# AGENTS.md

The shared repository guide for every coding agent. `CLAUDE.md` imports this
file, so Claude Code and agents that read `AGENTS.md` see the same facts. Put
repository rules here; keep only Claude-specific details in `CLAUDE.md`.

## What this is

Modulus is an **LTI 1.3 tool** that connects an institutional LMS (OSU Canvas,
"Carmen") to Ximera, OSU's open interactive-textbook platform. It owns LMS
connectivity, authenticated grade processing, and analytics so that Ximera can
stay focused on delivering open content. Activity pages instrumented with the
published agent library report normalized progress back to Modulus, which passes
scores to Canvas over LTI Assignment & Grade Services (AGS).

A hard constraint runs through the design: **no learner PII crosses the boundary
into activities.** Activities receive an opaque user UUID, a display name, the
activity context, and normalized scores — never an email, institutional student
ID, or LMS gradebook data. Read `docs/09-architecture.md` before making structural
changes.

## Repo map

pnpm + Turborepo monorepo. Node 26 locally, pnpm 12.16.1, TypeScript 7.0.2.
CI uses Node 22; supported Node versions are declared in `package.json`.

| Path | Package | Published? | What it is |
|---|---|---|---|
| `packages/core` | `@modulus-learning/core` | **public on npm** | All business logic, data access, and services behind class contracts, plus the schema scripts and the `modulus` command (`db`, `bootstrap`, `admin create`, `keys generate`). |
| `packages/lti` | `@modulus-learning/lti` | **public on npm** | Shared LTI 1.3 vocabulary (claims, messages, access tokens, score results) and the `LmsAdapter` contract. |
| `packages/lms-canvas` | `@modulus-learning/lms-canvas` | **public on npm** | The Canvas LMS adapter, `canvasAdapter()`: roles, term fields, deep-link variables, registration defaults, the AGS client and quota governor. Core uses it only in tests. |
| `packages/host-tanstack-start` | `@modulus-learning/host-tanstack-start` | **public on npm** | The TanStack Start host layer: route factories, server functions and their gates, server-entry/start/router helpers, the admin and learner UI, the Vite preset, and styles. |
| `apps/gradebook` | `@modulus-learning/gradebook` | private | This repository's own installation and the reference host: route files that call packaged factories, plus its public pages. It imports the packages only through their public exports. |
| `apps/agent` | `@modulus-learning/agent` | **public on npm** | The browser instrumentation library embedded in Ximera pages. |
| `apps/agent-demo` | — | — | `react/` and `vanilla/` demo consumers of the agent. |
| `fixtures/host-minimal` | — | — | A minimal downstream host used by `scripts/packed-install.sh`; outside the workspace. |

Core exposes a single **commands facade** (`CoreCommands`, with `app` / `admin` /
`agent` branches) assembled by a compile-time-checked DI registry. Consumers never
touch services or repositories directly. See `docs/10-core-composition.md`.

## Running locally

```sh
pnpm install
cd postgres && ./postgres.sh up        # Postgres on 5432 (docker compose wrapper)
./postgres.sh --profile adminer up     # optional: Adminer on 9000
pnpm dev                               # all packages via turbo
```

`apps/gradebook/.env` is committed and holds only public `VITE_*` values. Put
everything secret in a gitignored `apps/gradebook/.env.local` (copy the
variables from `.env.example`); never add a secret to `.env`. Core's integration
tests load `packages/core/.env.test`; its database development commands use
`packages/core/.env`. Core's unit test scripts do not load `.env`. The gradebook
runs on port 3000; `pnpm --filter @modulus-learning/gradebook start` serves the built
`.output/` with `.env` and then `.env.local` loaded, as `vite dev` does.

For LTI work, serve HTTPS instead — Canvas will not launch against plain HTTP.
`vite.config.ts` reads `DEV_HTTPS`, `DEV_HOST`, `DEV_HTTPS_KEY`, and
`DEV_HTTPS_CERT` from `apps/gradebook/.env.local` (see `.env.example`), so
`pnpm dev` serves HTTPS only on a machine that sets them. The key and
certificate default to `apps/gradebook/certs/local.key` and `local.crt`; that
directory is not in the repo, so generate the certs and add the host (for
example `modulus.local`) to `/etc/hosts` first. If the certs come
from a local certificate authority, export `NODE_EXTRA_CA_CERTS` pointing at
its certificate so the server trusts its own URL; `turbo.json` passes that
variable through.

## Commands

Root scripts run through turbo across all packages:

```sh
pnpm build        pnpm lint        pnpm typecheck        pnpm test
```

`pnpm lint` runs Biome with `--write` (safe fixes only, never `--unsafe`), so it
**modifies files**. A `lint-staged` pre-commit hook runs `biome check --write` on
staged files. `pnpm lint:check` is the read-only lint gate used by CI.

`pnpm run ci` runs the main CI job locally: `lint:check`, release-script safety
tests (`pnpm test:release`), typechecking, all unit tests, the database integration
suite, the gradebook's session HTTP suite
(`pnpm test:session`, which builds the gradebook first), the built-CSS layer
check (`pnpm check:css`, against that build), and `pnpm check:packages` (packs each lockstep package and checks the tarball with
publint and arethetypeswrong; expects the packages to be built).

GitHub CI also runs a separate `pnpm test:packed` job. To reproduce all CI
coverage locally, run that command too, with `FIXTURE_DATABASE_URL` pointing
to a fresh, empty PostgreSQL database whose name ends in `_test`. Without the
variable, the packed-install check skips real database startup.

### Tests differ per package — check before you run

| Package | Runner |
|---|---|
| `packages/core` | vitest: `--mode=node` for unit (`*.test.node.ts`), `--mode=integration` for the database suite (`src/**/tests/*.test.ts`) |
| `packages/lms-canvas` | vitest `--mode=node` (`*.test.node.ts`) |
| `packages/lti` | no tests |
| `packages/host-tanstack-start` | vitest (jsdom and node modes, both in `pnpm test`) |
| `apps/gradebook` | vitest (jsdom and node modes, both in `pnpm test`); plus the HTTP suites below |
| `apps/agent` | vitest (jsdom and node modes, both in `pnpm test`) |

```sh
pnpm -F @modulus-learning/core test                         # *.test.node.ts, no database
pnpm -F @modulus-learning/core test:integration             # src/**/tests/*.test.ts — needs modulus_test
pnpm -F @modulus-learning/core test:one <path>              # one unit file
pnpm -F @modulus-learning/core test:integration:one <path>  # one integration file
pnpm -F @modulus-learning/gradebook exec vitest run --mode=jsdom <path>
pnpm -F @modulus-learning/gradebook test:session   # built server over HTTP; needs modulus_test
pnpm -F @modulus-learning/gradebook test:contract  # against a server you start (CONTRACT_BASE_URL, CONTRACT_MODE)
pnpm -F @modulus-learning/agent exec vitest run <path>
```

`pnpm test` does **not** cover core's integration tests (`src/**/tests/*.test.ts`).
Run them from the root with `pnpm test:integration`, or run the main CI job with
`pnpm run ci`. See `docs/22-testing.md` for test database setup and file naming
conventions.

### Database

Drizzle lives in `packages/core`:

```sh
pnpm -F @modulus-learning/core drizzle:generate   # after schema changes
pnpm -F @modulus-learning/core drizzle:migrate
pnpm -F @modulus-learning/core drizzle:seed
```

For integration tests, copy `packages/core/.env.test.example` to
`packages/core/.env.test`, start the local Postgres 18 service, and run
`pnpm db:init:test`. The lifecycle scripts and the TypeScript harness both
refuse a database name that does not end in `_test`.

## Conventions

- **Licensing.** Project-owned source uses MPL-2.0 except `apps/agent` and
  `apps/agent-demo`, which remain MIT. Preserve third-party asset licences.
  See `LICENSING.md`; do not add named project ownership statements.
- **Conventional commits**, lowercase, past tense: `feat(lti): added …`. The full
  reference is `.agents/rules/conventional-commits.md`.
- **No commit trailers of any kind.** No `Co-Authored-By`, no AI attribution, no
  DCO `Signed-off-by` — this repo has no DCO gate, so don't pass `-s`. The same
  applies to PR descriptions: no AI attribution footer.
- **Publication and production changes require explicit authorisation.** This
  includes publishing to npm, pushing release tags, deploying, and changing
  production data. Existing explicit authorisation in the conversation counts;
  do not ask again for the same agreed action. If approval is missing, prepare
  the concrete result for review first and ask before executing that action.
- **`develop` is the integration branch.** `main` is the default branch and only
  advances at stable release time; prereleases stay on `develop`. Open PRs
  against `develop`; branches are named
  `<type>/<short-slug>` (e.g. `feat/score-submission`).
- **Biome** handles lint and format for JS/TS/JSON/CSS, and is what the hook and
  `pnpm lint` run. A separate `pnpm format` runs Prettier over `**/*.{ts,tsx,md}`
  — it overlaps with Biome on TypeScript, so prefer `pnpm lint` and reach for
  `pnpm format` only when you actually mean to reformat Markdown.
- Documentation in `docs/` has its own house standard — front matter
  (`title`/`path`/`summary`), Title Case headings, a closing `## Where to go next`
  — encoded in the `writing-docs` skill.
  Files use `NN-topic.md` names to control CMS import order; keep frontmatter
  paths stable when reordering and update repository references after renaming.

## Things that bite

- **The published packages release in lockstep.** `agent`, `core`,
  `host-tanstack-start`, `lms-canvas`, and `lti` form `fixed[0]` in
  `.changeset/config.json` and always share one version; `gradebook` and the
  demos are `ignore`d. Read the set from that file rather than trusting this
  list. The root `VERSION` (the gradebook image tag) follows the lockstep version.
- **Releases are published locally**, not by CI. `RELEASE-INSTRUCTIONS.md` is
  authoritative: `pnpm changeset` → `pnpm version-packages` →
  `./publish-packages.sh`, driven end to end by the `release` workflow. The
  legacy auto-publish workflow is archived as
  `.github/workflows/release.yml.disabled`; this takes effect on GitHub when
  the change reaches `main`. Missing npm credentials alone do not disable a
  workflow. `changeset publish` /
  `pnpm release:npm` **cannot** publish under passkey-only 2FA — that is why the
  shell script exists.
- **CI runs on pull requests and pushes to `develop` / `main`.** The workflow
  calls the same `pnpm run ci` aggregate available locally and provisions a
  PostgreSQL 18 `modulus_test` service for integration tests.
- **`pnpm dev:seed` is declared in `turbo.json` but no package implements it.**
  Use `pnpm -F @modulus-learning/core drizzle:seed`.
- **`DEPLOYMENT_MODE`** selects `all-in-one` (default), `frontend`, or `admin`.
  A `frontend` instance must never run background jobs — config validation
  rejects `DEPLOYMENT_MODE=frontend` with `JOB_QUEUE_ENABLED=true`, because the
  LTI score-passback worker may only run on `admin` or `all-in-one`.
- **Every server function's first middleware is its gate.** Server functions run
  at opaque `/_serverFn/<id>` URLs that the path-based mode gate cannot classify,
  so each `createServerFn(...)` starts with one of the gate middlewares exported
  from `packages/host-tanstack-start/src/lib/server-fn.ts`;
  `server-fn-convention.test.node.ts` beside it enforces this. Start's compiler
  only recognises a literal `createServerFn(...).handler(...)`, so do not wrap it
  in a factory. Keep server-only imports in `*.server.ts` modules loaded with a
  dynamic `import()` from the handler.
- **No Next.js.** The gradebook was migrated from Next.js 16; Biome rejects any
  `next` or `next/*` import.
- **This repository is public.** OSU, Canvas, and Ximera are named openly in the
  docs and are not secrets. Never commit or publish learner or instructor PII,
  LTI client/deployment IDs, keys or tokens, internal OSU hostnames, or
  unannounced institutional plans — in code, commit messages, PR text, or docs.

## Where to look

| Question | Read |
|---|---|
| Where should a new installation start? | `docs/02-getting-started.md` (draft; downstream validation pending) |
| What does each published package own? | `docs/03-packages.md` |
| Where is the `modulus` CLI? | `packages/core`, `docs/06-cli.md` |
| Which licence applies? | `LICENSING.md` |
| How is the system shaped? | `docs/09-architecture.md` |
| How is core assembled? | `docs/10-core-composition.md` |
| How is CSS layered, and how does an installation theme it? | `docs/26-styling-and-themes.md` |
| Database schema | `docs/11-data-model.md` |
| Auth for learners, admins, agents | `docs/12-authn-authz.md` |
| LTI flows and score passback | `docs/13-lti.md`, `docs/14-lti-score-submission.md` |
| The agent library and ingestion | `docs/15-agent.md` |
| Deployment modes and Fly.io | `docs/19-deployment.md`, `scripts/fly-deploy-*.sh` |
| Privacy posture and threat model | `docs/21-security-and-privacy.md` |
| The full doc index | `docs/00-documentation-plan.md` |

## Agent workflows

Reusable workflows live in `.agents/skills/`. Before performing one of these
tasks, read the matching `SKILL.md` completely and follow it:

| Task | Skill |
|---|---|
| Commit changes | `.agents/skills/git-commit/SKILL.md` |
| Push commits | `.agents/skills/git-push/SKILL.md` |
| Create or update a PR | `.agents/skills/github-pr/SKILL.md` |
| Release the lockstep packages | `.agents/skills/release/SKILL.md` |
| Create or revise documentation | `.agents/skills/writing-docs/SKILL.md` |
| Run tests | `.agents/skills/test/SKILL.md` |
| Run type checking | `.agents/skills/typecheck/SKILL.md` |
| Apply lint fixes | `.agents/skills/lint-fix/SKILL.md` |

These skills are the canonical workflow bodies for every agent. Claude Code's
entry points under `.claude/` delegate to them; `CLAUDE.md` maps the commands.
