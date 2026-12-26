# Swift Package Registry

[![Node.js CI](https://github.com/twodayslate/swift-package-registry/actions/workflows/nodejs.yml/badge.svg)](https://github.com/twodayslate/swift-package-registry/actions/workflows/nodejs.yml)

The [Swift Package Registry](https://swiftpackageregistry.com/) is a collection of Swift Packages. Since the [GitHub Swift Package Registry](https://github.blog/2019-06-03-github-package-registry-will-support-swift-packages/) is not currently released and the [IBM Swift Package Catalog](https://developer.ibm.com/swift/2016/02/22/introducing-swift-package-catalog/) is has been killed, the [Swift Package Registry](https://swiftpackageregistry.com/) fills the current gap for easier searching and discoverability of Swift Packages.

## Technical

This [GitHub App](https://developer.github.com/apps/about-apps/) is a [Node.js](https://nodejs.org/en/) application built with [Probot](https://github.com/probot/probot). It parses all Swift packages using [Docker](https://github.com/apocas/dockerode). You can help contribue to this project by visiting the [GitHub page](https://github.com/twodayslate/swift-package-registry/). Issues and pull requests are welcomed!

Only public repositories are supported. When adding packages manually, a personal access token is used to fetch information about the package. 

Repository lookups on package pages, manual submissions, and processing use stored
GitHub ETags for conditional requests. A `304 Not Modified` response reuses the
database record. Manual submissions skip parsing when that version has already
processed successfully; changed, unprocessed, and failed packages can be queued.
Successful parsing also records the selected ref and the cloned commit. When
repository metadata changes, submissions reuse parser output if that source
commit is unchanged or GitHub's comparison shows only README file changes.
Code changes, a new selected version, incomplete or missing comparisons, and
older records without a known parsed commit retain normal processing behavior.
Other comparison API failures remain retryable without queueing a rebuild.
Metadata updates from webhooks invalidate the cached ETag. The nullable validator
columns are added by the application's normal schema synchronization at startup.

All package processing, including package pages, manual submissions, moderator
actions and GitHub webhooks, uses the same in-memory queue within each app
process. `PROCESS_QUEUE_SIZE` sets the maximum number of packages processed
simultaneously and defaults to `1` when unset or invalid. Duplicate website
submissions are skipped. Webhooks for a waiting package share its queued job;
webhooks received during processing are combined into one follow-up job at the
back of the queue, which reloads the package and fetches the latest release.
The waiting queue has no explicit capacity limit and is not persisted across
restarts; multiple app processes each have their own queue and concurrency limit.

Processing discovers versions from Git tags using SwiftPM's
[tag parser](https://github.com/swiftlang/swift-package-manager/blob/main/Sources/Basics/Version%2BExtensions.swift)
and [ordering and tag preferences](https://github.com/swiftlang/swift-package-manager/blob/main/Sources/Workspace/PackageContainer/SourceControlPackageContainer.swift).
It selects the greatest eligible version, accepts a `v` prefix and two-component
versions such as `1.2`, and prefers more specific tags and then tags without a `v`
prefix for equivalent versions. GitHub releases marked prerelease are excluded,
including equivalent version tags pointing to the same commit. Other prerelease
tags remain discoverable. Toolchain-specific tags such as `1.2.0@swift-6` are
ignored, following Swift Package Index's
[tag filtering](https://github.com/SwiftPackageIndex/SwiftPackageIndex-Server/blob/e087146b9b1139e842b58dcde595c6e9b470d83b/Sources/App/Core/Git.swift).
The registry's latest version is independent of the installed compiler;
processing uses only the
`swift:latest` Docker image. Published GitHub releases provide names, notes, links
and dates for the selected tag. Draft release details are never published.
Tags without a published release use the tagged commit's date. If no eligible
version remains, the registry uses the default branch. This discovers a package's
latest version; resolving dependencies still uses SwiftPM inside Docker.

README image paths and file links resolve against the selected tag or commit.
Relative paths use the README's directory, including READMEs in `docs/`
or `.github/`; leading `/` paths use the repository root. Branch-relative links
such as `../gh-pages/image.png` are supported. Images and responsive image
sources use raw assets, and local fragment links stay on the page.

Existing package pages and successful repeat submissions check the rendered
README using its own ETag, separately from repository metadata. A `304` reuses
the stored HTML without writing to the database; a `200` updates only the README
cache. Checks use the saved release tag, or the saved source commit for tagless
packages. Legacy tagless records without a saved commit use the default branch.
Refreshing a saved version renews GitHub's rendered HTML and image URLs;
source-version updates remain in the package update flow.
Concurrent checks share one request within each process. A normalization version forces legacy cached
HTML to refresh on its next visit, so deploying URL fixes requires no package
reprocessing. Missing READMEs are retried after an hour. Temporary API failures
leave the previous HTML available on package pages and never start Docker as a
fallback. The nullable cache columns are added by normal startup schema sync.

HTTPS original URLs supplied in GitHub's `data-canonical-src` replace Camo URLs;
HTTP originals retain GitHub's HTTPS proxy. When rendered HTML includes signed
attachment downloads, the original README is fetched at the same ref to recover
stable `github.com/user-attachments/assets/` links. Only the normalized HTML is
stored; refreshing documentation does not run Swift package processing.

Docker is used to help validate packages. Just parsing <samp>Package.swift</samp> is not always enough. It is also an additional check for Swift version compatability.

You can access the [Swift Package Registry](https://swiftpackageregistry.com/) via [swiftpackageregistry.com](https://swiftpackageregistry.com/) (main site), [swift-packages.com](https://swift-packages.com), [swiftpkg.dev](https://swiftpkg.dev), [SVVlFT.com](https://svvlft.com), and [swiftdependencies.com](https://swiftdependencies.com).

## JSON API

`GET /search.json?term=markdown` returns an array of package records using the same
advanced search syntax and ordering as `/search`. Both routes return **50 results
per page** by default. Results are sorted by star count descending, repository
name descending, then package ID ascending to break ties. URL-encode the `term`
value when combining filters, for example `markdown stars:>100 -beta topic:swiftui`.

Use `page` (starting at 1) and `per_page` (1–100) to request a specific page,
for example `/search.json?term=markdown&page=2&per_page=25`. Invalid or repeated
pagination parameters return HTTP 400. A page beyond the results returns an
empty array. The website shows **Previous** and **Next** below the results.

JSON clients that previously expected every match in one response should follow
the `rel="next"` URL in the HTTP `Link` header until it is absent. The header
also includes `rel="prev"` after the first page. These relative URLs preserve
the search filters and page size. `X-Page` and `X-Per-Page` report the current
page and requested page size.

Search supports phrases, negation, parentheses, `OR`, topic/tag filters, star
counts, commit dates (`before:`, `after:`, `date:`), processing state and errors.
The optional `topic` query parameter also accepts repeated values. An empty or
omitted term pages through matching public packages. Private and excluded
repositories are always hidden; packages with errors or still being processed
are hidden unless the query explicitly filters those states.

Public package JSON endpoints run before sessions, OAuth, GitHub calls and the
package count used by HTML pages. Search responses are cached for five minutes,
with separate entries for each search, page and page size. `/all.json` is cached for one day,
the top collection for twelve hours, and owner collections for six hours.

These cached JSON endpoints use disk storage plus a bounded memory cache for
small responses. By default, up to 32 MiB of response bodies are retained in
memory, with a 1 MiB limit per response and at most 256 memory entries. Larger
responses stream from disk. Concurrent misses for the same response share a
build within each process. The cache publishes complete files atomically,
preserves their expiration across restarts and prunes expired files and
abandoned generation directories during builds.

`GET /all.json` returns the full JSON array and bypasses the memory cache.
On a cache miss, the server sends the opening bracket immediately and streams
records as it reads batches of 100 from PostgreSQL. The server asks nginx to
disable response buffering with `X-Accel-Buffering: no`. Concurrent downloads
share the initial file lookup and can read the beginning of the export from
the temporary file while the same database scan continues. Downloads finish
without waiting for the final cache generation check. The server discards the
temporary file if packages changed during the scan or the check fails. The
check has a 30-second deadline, and PostgreSQL enforces the remaining time
on the validation query without changing the timeout for other requests.
`HEAD /all.json` checks the route without starting a database scan.

Set `JSON_CACHE_DIR` to a persistent directory or mounted volume to retain cached
files across deployments; the default is `.cache/json`. Set
`JSON_CACHE_MEMORY_BYTES` and `JSON_CACHE_MEMORY_ENTRY_BYTES` to adjust the memory
limits, or use zero to disable memory caching. Search queries fetch one page
plus one row to determine whether another page exists. The memory limits apply
to retained responses. They do not limit total process memory.

Successful package model creates, updates and deletions invalidate all cached
JSON responses after the write commits, including processing results and
visibility changes. A singleton `JsonCacheGenerations` row in PostgreSQL stores
the current generation. Startup installs statement triggers that advance this
token in the same transaction as each package change. If advancing the token
fails, the package statement rolls back; statements affecting no rows leave the
token unchanged. Memory and disk cleanup run after commit. Cached requests check
that row by primary key before serving memory or disk entries, so invalidation
reaches all workers using the
same database, including workers with separate cache volumes. Advancing that
token does not require a writable cache disk. Invalidation removes obsolete
generation directories, and periodic pruning retries cleanup after disk failures
or interrupted invalidations. Cached HTML pages continue using the process-local
`apicache` store and are also cleared on local package writes. Clients receive
`Cache-Control: no-cache` so they revalidate responses rather than retaining an
outdated result until its server-side TTL expires. If the cache disk is
unavailable, requests fall back to uncached generation.

## Repository denylist

Repositories in `repository-denylist.json` are excluded from ingestion and processing.
Add an exact `owner/repository` name to the JSON array; matching is case-insensitive.

The denylist applies to manual submissions, package URLs, GitHub events, and
processing of existing records. Canonical names returned by GitHub are checked too.
Existing records remain visible to moderators and are excluded from public listings.

## Moderation

The moderator dashboard has **All** (`/mod`), **Processing** (`/mod/processing`)
and **Duplicates** (`/mod/duplicates`) tabs. Each supports the same advanced
search, and switching tabs preserves the search term. Bulk processing and
admin-only deletion stay scoped to the active tab and search. To reprocess
all eligible packages, open **All**, clear the search, choose **Select All**
and then **Process Selected**.

The Duplicates tab groups records by GitHub repository ID, including IDs stored
only in legacy repository metadata, or by repository name (ignoring case and
surrounding whitespace). It includes private, excluded, processing and failed
records for review, with record IDs, errors and timestamps.
Searching keeps the full group visible when any member matches. Viewing the
page does not change any records.

## Development

### Setup

#### Install dependencies

Use the Node version in `.nvmrc` and the dependencies in `package-lock.json`.
Node 24.24.0 or newer is required. Keep install scripts enabled so
`patch-package` applies the committed search parser fix; installation fails if
that patch no longer applies.

The website and GitHub webhook bot share one HTTP listener. `npm start`
uses the programmatic runner in `app.js`, which does not install Probot's default
homepage redirect. The old Probot patch is therefore no longer necessary. Use
`npm start` rather than `probot run ./index.js`, which would claim `/` for Probot.
The listener defaults to `0.0.0.0` for containers and reverse proxies; set `HOST`
to override it. GitHub webhook deliveries default to `POST /`, preserving existing
GitHub App settings while the website serves `GET /`. Set `WEBHOOK_PATH` to use a
custom webhook path. Browser libraries are installed from npm and served under `/vendor/`.

For Plesk/Passenger, keep `app.js` as the Application Startup File. It starts when
Passenger loads it and lets Passenger manage its Unix socket, using Probot's
public application and webhook APIs. Supply the GitHub App credentials through
Plesk or `.env`; runtime environment values take precedence over `.env` values.
Configure GitHub to deliver webhooks directly to the application URL under
Passenger. `WEBHOOK_PROXY_URL` is supported by the standalone runner for development.

The security overrides in `package.json` update Sequelize's UUID implementation,
Jest's glob and minimatch dependencies, and the linter cache's rimraf dependency.
Remove them when upstream dependencies include the fixes.

```sh
nvm use
npm ci
```

Setup <samp>.env</samp>. You can use <samp>.env.example</samp> as a base.

#### Run the bot
```
npm start
```

*GitHub Action*

```sh
npm run build:action
```

Commit the generated `action/` files after rebuilding. CI checks that the bundle
matches the source and lockfile. The Action runs on Node 24.

Run `npm test` with PostgreSQL available (set `POSTGRESQL_SERVER` if needed).
The tests cover signed webhooks, website routes and assets, OAuth, package
processing and JSON APIs. Jest uses Node's VM modules to test ESM dependencies.
`npm audit` checks both production and development dependencies.

`test/routes.test.js` checks every registered Express method/path through the
standalone and Passenger listeners, including HTML and JSON responses, OAuth,
authorized moderator actions, access restrictions, and HEAD requests. Database
and GitHub responses use fixtures; the server, logger, middleware and templates
are real. Its route inventory assertion requires a successful HTTP example
whenever a route is added. Keep the route examples in that file up to date.

For local Swift Package Collection testing, put an HTTPS reverse proxy in front
of the server.

### Contributing

If you have suggestions for how Swift Package Registry could be improved, or want to report a bug, open an issue! We'd love all and any contributions.

For more, check out the [Contributing Guide](https://github.com/twodayslate/swift-package-registry/blob/master/CONTRIBUTING.md).
