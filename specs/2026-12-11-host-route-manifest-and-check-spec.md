# Host Route Manifest and Check

Date: 2026-12-11

Status: Proposed. Revised on 2026-12-11 after an independent review: `vite dev`
warns instead of failing, omissions can no longer detach a layout's guards, the
routes directory is fixed at TanStack's default, and the release gate derives
its baseline from the previous tag's sources.

Document type: Explanation and implementation specification.

This specification adds a route manifest to `@modulus-learning/host-tanstack-start`
and a check that compares an installation's route files against it. The
`modulus()` Vite preset runs the check. `vite build` fails when a packaged
route has no route file in the host, and `vite dev` prints the same report as a
warning when it starts. The check reads the host's files and never writes to
them.

It implements the route manifest and host diagnostic planned in
[Modulus Packaging and Distribution](./2026-10-28-modulus-packaging-and-distribution-spec.md),
which named `@modulus-learning/host-tanstack-start/routes/manifest` as the
export.

## Why

Release 0.13.0 (tagged 2026-11-20) added an LTI platform edit page. The host
package gained the factory
`routes/$lng/_admin/admin/_authed/lti-platforms/$id/edit.route`, the gradebook
gained the matching three-line route file, and the packaged details page gained
an Edit button linking to `/admin/lti-platforms/$id/edit`.

The OSU installation upgraded through 0.13.0 to 0.13.2 without adding the
route file. Its build passed, its typecheck passed, and the Edit button
rendered. Clicking it showed the not-found page, because TanStack Router had no
route at that path. The gap was found by hand on 2026-12-09, and OSU fixed it
in its own repository.

Nothing in the release process could have caught it:

- The changeset described the feature and its URL. It didn't say that hosts
  must add a route file, and nothing required it to.
- The installation guide's instruction for the route set is "copy
  `apps/gradebook/src/routes`" ([Installation](../docs/04-installation.md)). It
  says nothing about upgrades.
- `fixtures/host-minimal`, the downstream host in the packed-install check,
  carries 6 of the 73 route files by design, so a missing route is normal
  there.
- The typecheck doesn't help: a host type-checks against its own generated
  route tree, which simply lacks the route.

The reference host can't show the problem either. The gradebook gets its route
file in the same commit as the factory, so it is always complete.

The goal of this work is narrow: when a release adds, removes or moves a
packaged route, every installation finds out before it deploys. Checks that go
beyond that goal are judged by what they cost (see
[Trade-Offs and Alternatives](#trade-offs-and-alternatives)).

### Why Hosts Keep Route Files

The packaging spec chose one route file per packaged route, each calling a
factory, over TanStack's virtual file routes. It said to revisit the choice if
maintaining the route files became a real cost. This incident is that cost, so
the choice was reviewed against the TanStack source before this spec was
written. The versions read were this repository's lockfile pins
(`@tanstack/router-generator` 1.168.0, `@tanstack/start-plugin-core` 1.172.0)
and the OSU installation's (1.169.0 and 1.173.0). The points below hold in
both.

- **The generator only knows files.** It scans the routes directory, and a
  route exists only if a file there exports `Route`. An empty file is filled
  with TanStack's generic `createFileRoute` template, not a Modulus factory. A
  package can't add a route to the tree on its own.
- **Start depends on the generator.** Start runs the generator with its own
  generator plugins: the routes manifest the dev server uses for each route's
  assets, server-only subtree pruning, and the `routeTree.gen.ts` footer that
  registers Start's types. A route tree built in code loses all of these.
- **Virtual file routes still need files.** `virtualRouteConfig` builds the
  tree from nodes that each name a file, resolved against the routes
  directory. Packaged route files would therefore be referenced through
  `node_modules`, with the risks listed under
  [Trade-Offs and Alternatives](#trade-offs-and-alternatives).

Route files stay. The cost to remove is not the files themselves, which are
three lines each and fully determined by their path. It is that no tool tells
a host when its set is incomplete.

## Outcome

After this work:

1. The host package exports a manifest listing every route it provides. For
   each one it records the host file path, the packaged module, the route id
   and the exact contents of the route file.
2. `vite build` fails in a host that is missing a packaged route, has one at
   the wrong path, or has one that doesn't declare the expected route. The
   error names each file and shows the contents to create. `vite dev` prints
   the same report as a warning when it starts.
3. A host can leave a packaged route out, or replace one with its own
   implementation, by declaring it in `modulus()`. The check rejects anything
   undeclared, and it rejects an omission that would detach a layout's guards
   from the routes beneath it.
4. The gradebook is tested to match the manifest exactly, and the
   packed-install fixture carries the full route set and proves that a missing
   file fails the build.
5. A release that adds, removes or moves a packaged route says so in its
   changeset. A release gate lists the changes by comparing the previous tag's
   sources with `HEAD`, so nobody has to remember to.

## Non-Negotiable Contracts

- **The check never writes to the host's source tree,** in `vite dev` or
  `vite build`. Only a command that a person runs on purpose may create route
  files (see [The Command](#the-command)).
- **`vite build` is the gate.** A failing check fails `vite build`, which every
  deployment of an installation passes through. `vite dev` reports the same
  failures as a warning at startup and keeps running, because dev is where an
  upgrade is worked on. There is no setting that turns the check off as a
  whole. A host leaves out specific routes by declaring them.
- **Every departure is declared.** A host route file that doesn't call its
  packaged factory is an error unless it is listed as an override. A packaged
  route with no file is an error unless it is listed as omitted. A declaration
  that names a route the manifest doesn't contain is also an error, so typos
  and declarations for routes a release removed are caught.
- **An omission never detaches a guard.** The root route can't be omitted. A
  layout route can be omitted only together with every route beneath it.
  Layouts such as `$lng/_admin/admin/_authed` carry session and ability checks
  in `beforeLoad`, and the pages beneath them rely on those checks.
- **Paths under `/routes` stay fixed.** LMS registrations and activity pages
  store these URLs. A host can omit a server route, or replace its handlers at
  the same path, but a file that imports a packaged handler module from any
  other path fails the check, and no declaration allows it.
- **The manifest is generated, committed and verified.** Nobody edits it by
  hand. A test fails when it doesn't match the package's source.
- **No new runtime dependency, and nothing reaches the browser.** The check
  runs in Node when Vite resolves its config. It reads files with `node:fs` and
  compares text.

## Design

### The Manifest

The manifest is a committed, generated module,
`packages/host-tanstack-start/src/routes/manifest.ts`. It is built to
`dist/routes/manifest.js`, so the existing `./*` export publishes it as
`@modulus-learning/host-tanstack-start/routes/manifest`, the specifier the
packaging spec named.

```ts
export type RouteManifestEntry = {
  /** 'page' calls a route factory; 'server' imports packaged handlers;
   * 'root' calls createModulusRootRoute with host-specific options. */
  kind: 'page' | 'server' | 'root'
  /** The TanStack route id, e.g. '/$lng/_admin/admin/_authed/lti-platforms/$id/edit'. */
  routeId: string
  /** The host file, relative to src/routes, without its extension. */
  file: string
  /** The packaged module the host file imports. */
  module: string
  /** The route file to create, or for 'root' a minimal example. */
  stub: string
}

export const routeManifest: readonly RouteManifestEntry[] = [
  // generated
]
```

A script, `scripts/route-manifest.mjs`, generates it from the package's
source, and `pnpm -F @modulus-learning/host-tanstack-start routes:manifest`
runs it. Every value comes from a file's path:

| Source | Kind | Host file | Route id |
|---|---|---|---|
| `src/routes/__root.route.tsx` | `root` | `__root` | `__root__` |
| `src/routes/<p>/index.route.tsx` | `page` | `<p>/index` | `/<p>/` |
| `src/routes/<p>/route.route.tsx` | `page` (layout) | `<p>/route` | `/<p>` |
| `src/routes/<p>.route.tsx` (any other name) | `page` | `<p>` | `/<p>` |
| `src/server-routes/<p>.ts` that exports `handlers` | `server` | `routes/<p>` | `/routes/<p>` |

Test files are excluded. A server-routes module that doesn't export `handlers`
is not a route, so helper modules can live beside the handlers.

The generator takes a list of source paths and a function that reads a file,
rather than reading the working tree itself. The freshness test passes it the
working tree. The release gate passes it a git tree (see
[Release Notes](#release-notes)).

Today the generator would produce 68 entries: 55 page factories, the root and
12 server routes. These rules reproduce every route file in the gradebook
exactly: all 55 page files and all 12 server-route files match their generated
stubs character for character, checked on 2026-12-11 and confirmed by the
independent review. The gradebook's other five files are its own public pages
under `$lng/_public/`, which are outside the manifest.

Each stub is the reference host's file. For a page:

```tsx
import { createRoute } from '@modulus-learning/host-tanstack-start/routes/$lng/_admin/admin/_authed/lti-platforms/$id/edit.route'

export const Route = createRoute('/$lng/_admin/admin/_authed/lti-platforms/$id/edit')
```

For a server route, the literal `createFileRoute` that Start needs to strip
the handlers from the browser bundle:

```ts
import { createFileRoute } from '@tanstack/react-router'

import { handlers } from '@modulus-learning/host-tanstack-start/server-routes/lti/jwks'

export const Route = createFileRoute('/routes/lti/jwks')({
  server: { handlers },
})
```

Because the manifest is committed, a pull request that adds, removes or moves
a packaged route shows the change in `manifest.ts` for its reviewer.

### Statuses

The check (`checkHostRoutes`, exported from
`@modulus-learning/host-tanstack-start/routes/check`) reads `src/routes` and
gives each manifest entry, and each host file that imports a packaged route
module, one status:

| Status | Meaning | Result |
|---|---|---|
| `ok` | The file exists, imports `module`, and declares the expected route (see [How a File Is Read](#how-a-file-is-read)) | pass |
| `missing` | No file at `file`, and the route isn't declared omitted | **fail** |
| `omitted` | No file, and the route is declared omitted | pass |
| `omitted-but-present` | Declared omitted, but the file exists | **fail** |
| `mismatched` | The file imports `module` but doesn't declare the expected route, for example because it names another route id | **fail** |
| `overridden` | The file exists, doesn't import `module`, and is declared an override | pass |
| `diverged` | The file exists and doesn't import `module`, and isn't declared | **fail** |
| `misplaced` | A file imports a packaged route module but isn't at that entry's `file` | **fail** |
| `unknown` | A file imports a `routes/**.route` or `server-routes/**` module the manifest doesn't list | **fail** |

`unknown` usually means a release removed or renamed a route. The build would
fail anyway on a missing module, but the check says why.

A wrong route id is worth its own status because the typecheck leaves it open.
A factory's path parameter is typed as `keyof FileRoutesByPath`, so a route id
copied from the wrong file still type-checks as long as that other route
exists.

### How a File Is Read

The check compares text and doesn't parse or run code:

- A file matches an entry's path if it is `<file>` with a `.tsx`, `.ts`, `.jsx`
  or `.js` extension. Two such files at one path fail as ambiguous.
- A file imports `module` if its source contains that specifier in a `from`
  clause.
- A file declares the expected route if its source contains the stub's export
  statement, ignoring whitespace and quote style:
  - page: `export const Route = createRoute('<routeId>')`;
  - server: `export const Route = createFileRoute('<routeId>')(`, and
    `server: { handlers }` in the same file;
  - root: `export const Route = createModulusRootRoute(`, whose options belong
    to the installation.
- Files and directories whose names start with `-` are skipped, matching the
  generator's default `routeFileIgnorePrefix`.

Matching the whole export statement, not just the call, means a stub that
calls the factory without exporting `Route`, or that imports server handlers
without attaching them, doesn't pass. Text can still be fooled, for example by
a statement inside a comment. That is an acceptable limit for a guard whose
job is to notice files a release added or moved, and the stubs are copied, not
written by hand.

### Host Options

The preset gains an optional argument:

```ts
modulus({
  routes: {
    // Packaged routes this installation leaves out on purpose.
    omit: ['/routes/oauth/github'],
    // Packaged routes this installation implements itself, at the same path.
    overrides: ['/$lng/_auth/account'],
  },
})
```

Entries are route ids, which are easier to read than file paths. The options
are validated before any file is read:

- Every id in `omit` and `overrides` must exist in the manifest.
- One id can't be in both lists.
- `__root__` can't be omitted.
- A layout id (an entry whose `file` ends in `/route`) can be in `omit` only if
  every entry whose `file` lies under that layout's directory is also in
  `omit`. The error lists the routes that would lose the layout.

Calling `modulus()` with no argument keeps working, with no omissions and no
overrides.

The check reads `src/routes` under Vite's root, which is TanStack Start's
default (`srcDirectory` `src`, `router.routesDirectory` `routes`). Start
resolves the real directory inside its own plugin and doesn't expose it to
other plugins, so a separate `modulus()` option could disagree with what Start
compiles. Rather than add a second setting that has to be kept in step, the
check supports the default only. If `src/routes` has no `__root` file, the
check fails and says that a non-default routes directory isn't supported.
Both current installations use the default.

### The Vite Check

`modulus()` runs the check in its `configResolved` hook:

- **When.** Each time `vite build` or `vite dev` starts (`config.command` is
  `build` or `serve`), including a dev server restart. It is skipped for
  `vite preview` (`config.isPreview`), which compiles nothing, and under Vitest
  (`process.env.VITEST`), whose config may reuse the host's plugins without
  building routes.
- **`vite build`.** Any failing status throws, which stops the build. A
  build that resolves its config more than once, for its client, server and
  Nitro environments, stops at the first.
- **`vite dev`.** Failing statuses are printed as one warning through Vite's
  logger, and the server starts as usual. If one startup resolves its config
  more than once, the warning prints once for that startup. The check doesn't
  watch the routes directory and doesn't run again until the next start.
- **Departures.** When everything passes, the check prints one line counting
  omitted and overridden routes, if there are any, so departures stay visible.
- **No writes.** The check never creates, edits or deletes a file.

Start's router plugin also runs the TanStack generator from `configResolved`,
and Vite runs plugins' `configResolved` hooks concurrently, so the two can
overlap. That doesn't affect the result. The check reads route files, not
`routeTree.gen.ts`. The generator writes a route file only when the file is
empty or a literal `createFileRoute` path doesn't match its location. An empty
file is `diverged` either way, because neither it nor TanStack's generic
template imports the packaged module. A server-route literal the generator
corrects can be read as `mismatched` or `ok`, depending on which the check
sees first. The build's own result is the same on its next run.

The report shows exactly what to do:

```text
[modulus:host] 1 packaged route has no route file in src/routes.

  missing  /$lng/_admin/admin/_authed/lti-platforms/$id/edit
           create src/routes/$lng/_admin/admin/_authed/lti-platforms/$id/edit.tsx:

             import { createRoute } from '@modulus-learning/host-tanstack-start/routes/$lng/_admin/admin/_authed/lti-platforms/$id/edit.route'

             export const Route = createRoute('/$lng/_admin/admin/_authed/lti-platforms/$id/edit')

To leave a packaged route out on purpose, add its id to
modulus({ routes: { omit: [...] } }) in vite.config.ts.
```

### The Command

A second, separable step adds a `modulus-host` bin to the host package:

- `modulus-host routes check` runs the same check outside Vite, for a CI job or
  a pre-commit hook that shouldn't start a build. It exits non-zero on any
  failure.
- `modulus-host routes sync` creates the stub for each `missing` entry and
  prints each path it wrote. It never overwrites an existing file, never
  touches a declared omission or override, and doesn't write the root route.
  A person runs it on purpose after an upgrade, and the new files appear in
  `git status` for review.

Both commands take the host's options from its Vite config, so they are
declared once:

- `modulus(options)` sets the plugin's `api` field to `{ routes: options }`
  when the plugin is created, not in a hook. Vite's `loadConfigFromFile`
  evaluates the config module without running plugin hooks, so only values
  set at creation are visible to the command.
- The command loads `vite.config.*` from the current directory, or from
  `--root <dir>` and `--config <file>`. It calls `loadConfigFromFile` with
  command `build` and mode `production`, or `--mode <mode>`, so a config
  written as a function sees the same values a production build does.
- It flattens the config's `plugins` value as Vite does (nested arrays,
  promises, and falsy entries) and reads the first plugin named
  `modulus:host`. If there isn't one, it uses no omissions or overrides and
  says so.

This follows the packaging spec: route checks belong to the host package's own
command, and core's `modulus` command never learns about TanStack.

The Vite check covers the incident without this step. The command makes the
fix quicker and gives CI a gate without a build.

### Release Notes

A new release gate, `scripts/check-release-routes.sh "$PREV_TAG"`, joins the
gates in [Release Instructions](../RELEASE-INSTRUCTIONS.md), next to
`scripts/check-release-sql.sh "$PREV_TAG"`. The release workflow
(`.agents/skills/release/SKILL.md`) follows those instructions and gains no
separate step.

The gate doesn't read a manifest from the previous tag, because the tags
before this work have none. It runs the manifest generator twice: once on the
previous tag's `packages/host-tanstack-start/src` tree, read with
`git ls-tree` and `git show`, and once on `HEAD`. Every manifest value comes
from paths, plus the `handlers` export check, so the generator gives the same
result for an old tag as it would have when that tag was cut. The first release
with this gate therefore compares 68 routes with 68 routes, not 68 with none.

Entries are compared by route id and by file:

- **added**: a route id at `HEAD` that the tag didn't have;
- **removed**: a route id the tag had that `HEAD` doesn't;
- **changed**: the same route id whose `file`, `module` or `stub` differs, so a
  stub that moves or imports a renamed factory is reported even when its route
  id is unchanged.

Each reported route must be named in a pending changeset for
`@modulus-learning/host-tanstack-start` under a "Host action" line, for
example:

```md
- Host action: add `src/routes/$lng/_admin/admin/_authed/lti-platforms/$id/edit.tsx`
  (the build reports it as missing until you do).
```

A missing line fails the gate, like the release's other gates.

### Documentation

- [Installation](../docs/04-installation.md), "Add the Route Files": the
  manifest is the authoritative list, the gradebook remains the example. Show
  the check's output, the `omit` and `overrides` options with the layout rule,
  the fixed `src/routes` directory and (once it exists)
  `modulus-host routes sync`. Remove the honest note "No route manifest or
  doctor yet".
- [Host TanStack Start](../docs/07-host-tanstack-start.md): the manifest
  export, `checkHostRoutes`, and the preset's new option.
- [Release Instructions](../RELEASE-INSTRUCTIONS.md): the new gate.
- `AGENTS.md`, "Things that bite": adding, renaming or removing a packaged
  route means regenerating the manifest and updating the gradebook's route
  file. The tests fail otherwise.
- [Modulus Packaging and Distribution](./2026-10-28-modulus-packaging-and-distribution-spec.md):
  a one-line pointer from its route-manifest section to this spec.

## Tests

Host package (vitest `--mode=node`):

- `manifest.test.node.ts`: running the generator in memory produces the
  committed `manifest.ts` exactly. The failure message names the command to
  run.
- `check.test.node.ts`, against temporary directories: one case for each
  status in [Statuses](#statuses), including both quote styles, an ambiguous
  `.ts`/`.tsx` pair, a `-`-prefixed file being skipped, and the root entry
  passing with custom options. It also covers the export-statement rule: a
  page file that imports its factory and calls it without exporting `Route`,
  and a server file that imports `handlers` without attaching them, are both
  `mismatched`. A missing `src/routes/__root` fails with the
  unsupported-directory message.
- Option validation: an unknown id, one id in both lists, an omitted
  `__root__`, and an omitted layout with a descendant still present each fail
  with the ids named. A layout omitted together with all its descendants
  passes.
- The preset: `configResolved` throws on a missing route for `build`, logs one
  warning and doesn't throw for `serve`, does nothing for preview or under
  Vitest, prints once when one startup resolves twice, and checks again on a
  second startup in the same process.

Gradebook (vitest `--mode=node`):

- `routes-manifest.test.node.ts`: `checkHostRoutes` on
  `apps/gradebook/src/routes`, with no omissions or overrides, returns only
  `ok`. It imports the checker through the package's public export, as a
  downstream host would. This keeps the reference host complete and catches a
  factory added without its gradebook file.

Release scripts (`pnpm test:release`):

- Against a temporary repository: a tag without `manifest.ts` and an unchanged
  `HEAD` report nothing; an added factory is reported as added; a removed one
  as removed; a factory moved to a new module with the same route id as
  changed; and a reported route with no "Host action" line fails the gate.

Packed install (`scripts/packed-install.sh`):

- `fixtures/host-minimal` carries every manifest route file, generated once
  from the manifest and committed, alongside its own `$lng/index.tsx`. The
  fixture build then compiles every packaged factory from the tarball, which
  also catches a factory that is broken only in `dist`.
- A new step removes one page route file and one server route file, runs
  `pnpm build`, expects it to fail with both route ids in the output, and
  restores the files.
- Once the command exists: delete a route file, run `modulus-host routes sync`,
  and expect the file restored byte for byte and a passing build.

## Delivery

One branch, `feat/host-route-check`, opened against `develop`, in this order:

1. The manifest generator, the committed `manifest.ts`, and its freshness
   test.
2. `checkHostRoutes`, the option validation and their tests, plus the
   gradebook test.
3. The preset option and the Vite check.
4. The fixture's full route set and the packed-install failure step.
5. The release gate, its tests, and the release instructions.
6. Docs and a changeset. The changeset itself needs a host action: from this
   release, `vite build` fails in a host whose route set is incomplete or
   diverges, and `vite dev` warns. OSU passes as of its commit `e3553e1`, which
   added the missing edit route: its 76 files are the 68 manifest routes plus
   8 public pages of its own.
7. Separately, and optional: the `modulus-host` command.

This changes what a host must do to build, so it is a minor release in the
lockstep set, not a patch.

## Trade-Offs and Alternatives

- **Write missing stubs automatically in `vite dev`.** Rejected. Dev would
  quietly change a host's source tree while build refused, and a person might
  commit files they never looked at. Creating files stays an explicit step:
  either the person creates them, or the person runs
  `modulus-host routes sync`.
- **Fail `vite dev` as well as `vite build`.** Rejected. Dev is where an
  upgrade is worked on, sometimes with routes deliberately unfinished. A
  warning at startup tells the developer, and the build, which every
  deployment passes through, is the gate.
- **Re-check during a dev session.** Rejected. Watching the routes directory
  and tracking add, change and delete events adds work for little benefit,
  since the developer who just edited a route file knows they did. The check
  runs again at the next start and in every build.
- **A switch that turns the check off.** Rejected. `omit` covers every real
  case one route at a time, and it keeps a record of what was left out.
- **Prove that each file's exported `Route` is the factory's result.** The
  review suggested checking that the expected factory produces the exported
  `Route`. Doing that properly means parsing or running each route module at
  config time, for mistakes in files that are copied, not written by hand. The
  generator already warns when a route file exports no `Route`. Matching the
  stub's whole export statement closes the cases the review raised at no extra
  cost, and nothing further is planned.
- **A configurable routes directory.** Deferred. A `modulus()` option would be
  a second copy of a value Start resolves privately, and the two could
  disagree, so the check could pass on a directory Start doesn't compile.
  Supporting a non-default directory, when a host needs one, means finding a
  way to read Start's resolved value or to pass one value to both plugins.
- **Virtual file routes from the package.** The package would export a
  `virtualRouteConfig` tree and the host would compose it with `physical()`
  for its own pages. Each node still names a file, resolved against the routes
  directory, so packaged files would be addressed through
  `node_modules/@modulus-learning/...`. The generator rewrites a route file
  whose `createFileRoute` literal doesn't match its location. Version 1.168
  does so unconditionally, and 1.169 can turn it off only through a generator
  option Start doesn't set. Under pnpm a file in `node_modules` is a hard link
  into the store shared by every project on the machine. `routeTree.gen.ts`
  would import through paths that depend on pnpm's layout. Overriding one
  route would mean editing a tree the host doesn't own. TanStack doesn't
  document or test any of this, and it wouldn't remove the need for a check,
  because the host's own config could still fall out of step. Not pursued,
  but worth a spike if the number of installations grows.
- **Code-based routing.** Rejected. See
  [Why Hosts Keep Route Files](#why-hosts-keep-route-files).
- **A runtime check.** The server could compare the router's routes with the
  manifest at boot. It would report the problem later than a build failure,
  and only in an environment where the server already runs.

## Honest Notes & Open Questions

- **Is the command worth building?** The Vite check alone would have caught
  the incident, and the report shows the file to create. The command saves
  typing when a release adds several routes, and gives CI a gate without a
  build. Decide before step 7.
- **A dev warning can be missed.** Someone who ignores the startup warning
  finds out at `vite build`. That is the intended trade, and OSU's deployment
  builds with `vite build`.
- **The layout rule rests on the review's account of TanStack.** The review
  reported that pages under an omitted layout attach to the next ancestor and
  lose its `beforeLoad` guards. That wasn't reproduced for this spec. The rule
  is cheap and right either way, and the data stays protected regardless,
  because every server function's first middleware is its own gate.
- **A `since` field.** The report could say "added in 0.13.0". The generator
  can't know a route's first release from paths alone. The release gate could
  record it in a future version.
- **Customised generator settings.** The check honours only the default `-`
  ignore prefix. A host that sets `routeFileIgnorePattern` or a different
  prefix in TanStack's config isn't supported. Neither current installation
  does.
- **Fixture build time.** Building every route in the packed-install fixture
  makes that job slower. It wasn't measured for this spec.
- **What the check doesn't prove.** It confirms that each route file exists
  and declares the right packaged route. It doesn't confirm that the page
  renders, that a server route's handlers work, or that an override behaves
  like the packaged route. The session and contract suites remain the evidence
  for those.
- **Generator facts were read from the installed source,** not from TanStack's
  documentation. Recheck them before revisiting virtual file routes on a later
  TanStack version.

## Where to go next

- [Installation](../docs/04-installation.md): the route files a host adds and
  how this check reports them.
- [Host TanStack Start](../docs/07-host-tanstack-start.md): what the host
  package exports.
- [Modulus Packaging and Distribution](./2026-10-28-modulus-packaging-and-distribution-spec.md):
  the route factory design and the planned manifest this spec implements.
- [Release Instructions](../RELEASE-INSTRUCTIONS.md): the gates the new route
  gate joins.
