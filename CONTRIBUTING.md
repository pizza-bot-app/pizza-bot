# Contributing

Thanks for your interest in improving Pizza Bot. This is a TypeScript monorepo
(npm workspaces + Turborepo) for a stateful DeepAgents/LangGraph inbox. Start
with the [README](README.md) for layout and how to run, and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the seams and design decisions.

## Getting started

```bash
node -v            # need >= 24 (.nvmrc: `nvm use` / `fnm use`)
npm install        # installs workspaces; better-sqlite3 uses a shipped prebuild
npm run build      # required before running an app from a fresh clone
npm run typecheck  # tsc across the whole project-reference graph
npm test           # scripts/*.test.mjs, then capped Turbo tests
npm run lint       # eslint flat config
npm run dev        # downloads Playwright's browser revision if it is not cached
cp .env.example .env   # then fill in credentials for a model provider (see below)
```

On Windows, `npm install` does not require Visual Studio C++ build tools.
`better-sqlite3` ships a prebuilt binary, and the root `allowScripts` policy
disables its unused implicit `node-gyp rebuild`.

The root `npm run dev` command runs `npm run browser:install` first. On a fresh
machine this downloads Chrome for Testing for the bundled Playwright Plugin, so
it needs network access even when the rest of the workspace is already
installed. Playwright does not perform this download from an npm install or
postinstall script; `allowScripts` and `--ignore-scripts` do not affect it.

`@pizza-bot/core`, `@pizza-bot/logging`, and `@pizza-bot/plugin-api` resolve to
built `dist/` output at runtime; the other workspace packages export their
TypeScript source. Run
`npm run build` once after a fresh clone or clean before starting an app directly
from source. Every workspace build replaces its own `dist/` directory before
emitting, so files for deleted or renamed sources cannot survive a pull or branch
switch.

`npm run clean` cascades through the workspaces and removes generated outputs
without removing installed dependencies or the root Turbo cache. Use
`npm run clean:all` only when dependencies or cached build artifacts must also be
discarded; run `npm install` afterward.

A running api-server needs access to at least one model provider; the CLI and a
desktop app connected to a remote backend do not. The supported providers are
listed under [Model providers](README.md#model-providers), and
[`packages/inference-providers`](packages/inference-providers/README.md) covers
adding one. See [`.env.example`](.env.example). Without credentials for a selected provider,
the code builds and tests pass, but live runs fail at the first model call.

## How code ships

Five workflows ship code: [`release.yml`](.github/workflows/release.yml)
publishes releases, and [`next-image.yml`](.github/workflows/next-image.yml)
publishes pre-release container images for `next`. Three more review code and
publish nothing — see [Claude review](#claude-review).

```
PULL REQUEST ────────────────────────────────────────────────────────────────
  ci.yml
    ├── code            build · typecheck · lint · test · audit
    ├── code-windows    build · typecheck · test
    ├── backend         bundle · smoke the standalone artifact
    ├── image           2 container images · 3 smokes         no push
    └── desktop         make --arch x64 · verify the payload  no signing
    all five required by branch protection

  claude-code-review.yml
       agent-review     Claude reviews, runs the code, screenshots UI   required
                        same-repo branches only

  agent-review-fork.yml
       agent-review     the same review of a fork, once a maintainer
                        adds the safe-to-review label; no screenshots

@claude MENTION ─────────────────────────────────────────────────────────────
  claude.yml            in a comment, a review, or a new issue. Answers in a
                        comment

MERGE TO main ───────────────────────────────────────────────────────────────
  ci.yml, again. Nothing is published: no installers, no image, no release.

MERGE TO next ───────────────────────────────────────────────────────────────
  ci.yml, then on success:
       next-image.yml        also runnable on demand via workflow_dispatch
         resolve             tip of next (skips stale CI completions)
               ▼
         image               amd64 · arm64 runners, push by digest
               ▼
         publish             ghcr.io :next :next-<sha>
                               one index for linux/amd64 · linux/arm64

CUT A RELEASE ───────────────────────────────────────────────────────────────
  ① npm run release:prepare -- 1.1.0    bumps every manifest + both lockfiles
  ② open it as a PR and merge it        ci.yml runs on it as normal
  ③ push a signed tag                   git tag -s v1.1.0 && git push
       release.yml
         validate-release    tag on main? numeric? every version agrees?
               ▼
         ci                  the whole of ci.yml again
               ▼
         package             ⏸ waits for a reviewer, then signs
                               macos x64 · arm64    .dmg .zip  notarized
                               windows x64          Setup.exe  UNSIGNED
                               linux x64 · arm64    .deb .rpm   unsigned
               ▼
         draft-release       SHA256SUMS + a DRAFT release
               ▼
         image               amd64 · arm64 runners, push by digest
               ▼
         publish             ghcr.io :latest :1.1.0 :1.1 :sha-<sha>
                               one index for linux/amd64 · linux/arm64
               ▼
  ④ publish the draft

BUILD SOMETHING TO TEST ─────────────────────────────────────────────────────
  Actions ▸ Build on demand ▸ any branch
       build-on-demand.yml   version 0.0.<commits>, unsigned
                             5 installers as run artifacts, nothing published
```

The two reused pieces are [`package.yml`](.github/workflows/package.yml) (desktop
installers, called by a release and by an on-demand build) and the
[`backend-image`](.github/actions/backend-image/action.yml) composite action
(container images, used by CI, releases, and `next`). Each artifact is therefore
defined once, and published images ship what CI already exercised.

## CI checks

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs for pushes to
`main` and `next`, and for pull requests, as five jobs named for what they cover:

| Job | Covers | Reproduce locally |
| --- | --- | --- |
| `code` | compilation, types, lint, tests | `npm run build && npm run typecheck && npm run lint && npm test` |
| `code-windows` | the same build, types, and tests on Windows | as above, minus lint and audit |
| `backend` | the standalone artifact of [STANDALONE_BACKEND.md](docs/STANDALONE_BACKEND.md) | `npm run backend:bundle && npm run backend:smoke` |
| `image` | both container images and their three smokes | see [`backend-image`](.github/actions/backend-image/action.yml); needs BuildKit for `COPY --parents` |
| `desktop` | Forge packaging, the makers, and the payload | `npm run desktop:make -- --arch x64` (needs `fakeroot` and `rpm`) |

`image` and the release both run the
[`backend-image`](.github/actions/backend-image/action.yml) composite action, so
what ships is what CI exercised. The
Dockerfile installs from the manifests before copying source, so a source-only
change keeps the `npm ci` layer cached; only `main` and releases write the Buildx
cache, because a pull request's entry is scoped to its own ref and evicted with it.

`desktop` is what keeps `main` releasable: a broken `forge.config.ts` would
otherwise merge green and surface only when someone cuts a release. It runs `make`
rather than `package` so it exercises the DEB and RPM makers a release depends on,
and it asserts the stamped version reaches the manifest inside `app.asar`
alongside every expected entry under `resources/`. Signing is not involved, so it
needs no certificates.

`code`, `code-windows`, `backend`, `image`, and `desktop` are required by branch
protection, alongside `agent-review` from [Claude review](#claude-review). Renaming one means updating that setting in the same change, or merges
block on a check that no longer reports.

Dependency advisories live in [`audit.yml`](.github/workflows/audit.yml) rather
than in `code`, because an advisory is published against dependencies already
pinned here — a code change cannot cause one, so it should not be blocked by one.
It runs weekly, on demand, and on a pull request only when that pull request
touches a manifest or lockfile, which is the case where the change itself is the
cause. `code-windows` retries its test step once: nested `cmd.exe` processes
intermittently die with `STATUS_DLL_INIT_FAILED`, and a real failure still fails
both attempts.

For a tight loop while iterating, run one workspace:

```bash
npx vitest run --dir packages/<pkg>        # or --dir apps/web
npx tsc --noEmit -p packages/<pkg>/tsconfig.json
```

> **Why `npm test` caps concurrency at 2:** uncapped, the parallel vitest+esbuild
> workers can exhaust file descriptors/memory and fail en masse — that's a
> resource limit, not real failures. The cap is baked into the root script.

## Claude review

Claude reviews pull requests through Amazon Bedrock, so inference is billed to our
own AWS account and no model credential is stored here: each run exchanges its
GitHub OIDC token for a short-lived IAM role session. `agent-review` is a required
check: it reviews every push to a pull request, can build and run the code and
screenshot UI changes, and ends in a `ship` or `block` verdict that fails the
check on `block` or when the review could not finish. Findings arrive as inline
comments; the verdict and the reviewer's summary go in a single comment that each
push rewrites.

A `ship` must account for every changed file except tests, snapshots, lockfiles,
and images. `agent-review-verdict.sh` gives the reviewer that list and checks the
answer against it. If files are missing, the same session is sent back once to
read them; if any are still missing, the check fails as "incomplete" rather than
"blocked".

Three workflows, split by what GitHub is willing to hand a run:

| Workflow | Fires on | Reaches a fork's pull request |
| --- | --- | --- |
| [`claude-code-review.yml`](.github/workflows/claude-code-review.yml) (`agent-review`) | a pull request opening, a push to it, or a draft marked ready | no, skips it |
| [`agent-review-fork.yml`](.github/workflows/agent-review-fork.yml) (`agent-review`) | a fork's pull request opening or a push to it (blocks), and a maintainer adding the `safe-to-review` label (reviews) | yes, by design |
| [`claude.yml`](.github/workflows/claude.yml) | `@claude` in a comment, a review, or an issue | reads it, never runs it |

That split is forced rather than chosen. GitHub withholds secrets and the OIDC
token from a run triggered by a fork's pull request, so the automatic review
cannot authenticate to Bedrock there. `claude-code-review.yml` skips a fork,
which on its own would report success, so `agent-review-fork.yml` puts a
blocking `agent-review` on every fork commit until a labeled review passes;
branch protection fails the check if any `agent-review` on the commit fails. See
[Pull requests from forks](#pull-requests-from-forks) for how those land. Comment,
review, and `pull_request_target` events fire in this repository's context and
keep full access, so `@claude` can still read and comment on an outside
contributor's branch, and a label can start the full review.
Dependabot pull requests fail `agent-review`, because Dependabot gets its own
secret store; `audit.yml` already covers a lockfile bump, so a maintainer
admin-merges them once the CI checks pass.

Both workflows pin `global.anthropic.claude-sonnet-5-6`. Pinning the full model ID
matters: left unpinned, Claude Code derives a region-prefixed profile from
`AWS_REGION` and would call a `us.` one instead. Pinning does not confine a run
to that one model, though — a review also invokes other models for background
tasks, which is why the invocation policy covers every inference profile rather
than naming the pinned model alone. `claude.yml` also verifies the
commenting actor has write access before the credentials step, because the action
enforces that itself only afterwards — on a public repository any comment carrying
the trigger phrase otherwise mints a role session first.

Two things about `claude_args` cost a run before they were understood, and neither
is visible in the workflow file:

- **`--allowedTools` replaces the action's default tool set, it does not extend
  it.** A mention-triggered run gets a curated default — the read tools, the
  comment and CI tools, and scoped `git` writes — but naming a single tool
  discards all of it. `claude-code-review.yml` therefore has to list `Read` and
  friends itself; without them the review can only see the diff and cannot open a
  file to check what it suspects.
- **Overshooting `--max-turns` fails the job even when the review succeeded.** The
  action compares the turn count afterwards, so a finished, posted review still
  ends in a red check and a comment reading "Claude encountered an error". A real
  review of five files took 31 turns. `timeout-minutes` is the honest runaway
  guard; the turn cap is only a backstop and belongs well above what a review
  costs.

`agent-review` installs dependencies, builds, and may run tests and the app, all
inside a job that holds the Bedrock role. That is why it admits only branches a
collaborator pushed to this repository: running a branch's code there is a
decision a collaborator makes.

### Pull requests from forks

An outside contributor's pull request is merged as-is: it shows as merged, and its
commits land on `main` under the contributor's own authorship. Because the
automatic `agent-review` cannot run on a fork, a maintainer vouches for the
branch with a label:

1. Read the whole diff, `.github/` first. Every outside contributor's workflow
   runs wait for approval, and an approved run uses the fork's own copy of the
   workflows: a fork that edits them could report passing CI checks itself.
   Then look hardest at what executes on its own: `package.json` scripts and
   lockfiles, new dependencies, and test or build setup.
2. Approve the pull request's workflow runs and wait for the CI checks.
   Meanwhile its `agent-review` reads "Waiting for the safe-to-review label".
3. Add the `safe-to-review` label. [`agent-review-fork.yml`](.github/workflows/agent-review-fork.yml)
   installs, builds, and reviews the exact commit the label was added to, with
   the action's `restrict_untrusted_prs` turned off so the review can run tests,
   then sets that same `agent-review` to its verdict, with the verdict comment
   and inline findings as on any other pull request. A push to the branch,
   including updating it from `main`, removes the label and cancels a review
   still running, so each new commit needs a fresh read and label.
4. Check that the commit will credit the contributor:
   ```bash
   gh api repos/pizza-bot-app/pizza-bot/commits/<sha> --jq .author.login
   ```
   An empty result means the author email is not a verified address on any
   GitHub account. The commit then lands under their name but without a link to
   their profile, and they don't appear in the contributor list. Ask them to add
   that address to their GitHub account, which links past commits too, or to
   recommit with an address it already has.
5. Merge with a merge commit once the checks pass.

Only someone with write access can start a review: triage access can add a
label, and the workflow refuses it. The fork's code runs with the Bedrock role,
the same exposure as any collaborator's branch. The job that runs it holds no
token that can write code or checks; a separate job that never runs it reports
the verdict.

If a maintainer adds commits, push them to the contributor's branch first (with
"Allow edits by maintainers" on), then label that head; rebasing keeps the
contributor as the author of their commits.

### Bedrock trust setup

One IAM role serves both workflows, dedicated to this purpose so its policy stays
scoped to model invocation and its CloudTrail history is only GitHub Actions.

1. Grant the account access to the Anthropic models in the Bedrock console under
   **Model catalog**. A `global.` inference profile routes across regions, so
   confirm what the account can actually invoke:

   ```bash
   aws bedrock list-inference-profiles --region us-west-2 \
     --query "inferenceProfileSummaries[?starts_with(inferenceProfileId,'global.anthropic')].inferenceProfileId"
   ```

2. Add a GitHub OIDC identity provider, once per account, with provider URL
   `https://token.actions.githubusercontent.com` and audience `sts.amazonaws.com`.

3. Create a role named `pizza-bot-github-actions-bedrock` with the two policies
   below, substituting the account ID.

4. Add its ARN as the repository Actions secret `AWS_ROLE_TO_ASSUME`. The account
   ID appears only in the trust policy and inside that secret, keeping it out of
   this public repository.

The subject wildcard is load-bearing: an automatic or labeled review presents
`repo:pizza-bot-app/pizza-bot:pull_request` while a comment-triggered run presents
`repo:pizza-bot-app/pizza-bot:ref:refs/heads/main`. Narrowing it to either one
alone breaks the other workflow.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        },
        "StringLike": {
          "token.actions.githubusercontent.com:sub": "repo:pizza-bot-app/pizza-bot:*"
        }
      }
    }
  ]
}
```

The invocation policy grants only what Claude Code needs. `aws-marketplace` is
conditioned on being called via Bedrock, so the role cannot subscribe to anything
on its own:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowModelAndInferenceProfileAccess",
      "Effect": "Allow",
      "Action": [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
        "bedrock:ListInferenceProfiles",
        "bedrock:GetInferenceProfile"
      ],
      "Resource": [
        "arn:aws:bedrock:*:*:inference-profile/*",
        "arn:aws:bedrock:*:*:application-inference-profile/*",
        "arn:aws:bedrock:*:*:foundation-model/*"
      ]
    },
    {
      "Sid": "AllowMarketplaceSubscription",
      "Effect": "Allow",
      "Action": ["aws-marketplace:ViewSubscriptions", "aws-marketplace:Subscribe"],
      "Resource": "*",
      "Condition": {
        "StringEquals": { "aws:CalledViaLast": "bedrock.amazonaws.com" }
      }
    }
  ]
}
```

## Releases

A release is a pushed `v*` tag. Nothing is published on a merge to `main`: a
downloaded installer cannot be recalled, so a person decides when a commit
becomes a release. `main` is kept releasable instead — CI packages the desktop
app on every pull request, so a packaging break cannot reach it.

### Cutting a release

1. Bump every workspace and both lockfiles, which a release tag is rejected over
   if any of them disagree. The script refuses a version that is not
   `major.minor.patch`, is `0.x`, already exists as a tag, or does not come after
   the newest release:

   ```bash
   npm run release:prepare -- 1.1.0
   ```

2. Open that as a pull request and merge it, so the version change passes normal
   CI. The script prints these commands:

   ```bash
   git switch -c release/v1.1.0
   git commit -am "chore: release v1.1.0"
   git push -u origin release/v1.1.0
   ```

   It is a local script rather than a workflow on purpose: GitHub creates no
   workflow runs for events a `GITHUB_TOKEN` produces, so a pull request opened by
   a bot could never satisfy the checks that protect `main`.

3. Tag the merge commit and push only the tag. Read the version back from the
   manifest rather than retyping it, so the tag cannot disagree with the bump:

   ```bash
   git switch main && git pull
   version="v$(node -p "require('./package.json').version")"
   git tag -s "$version" && git push origin "$version"
   ```

   Signing the tag by hand is the intent of this step: it is the maintainer's
   attestation that this commit is the release, and a workflow-created tag cannot
   carry one. Use an annotated tag (`-a`) if signing is unavailable.

   Nothing currently enforces the signature — `release.yml` checks that the tag
   points at a commit on `main`, not who signed it, so anyone with push access can
   release from an unsigned tag. Making the attestation real means requiring
   GitHub to report the tag as verified, which in turn requires every maintainer
   who cuts a release to register a signing key on their account.

That tag starts [`release.yml`](.github/workflows/release.yml), which verifies
the tag points at a commit on `main`, that the version is three numeric fields,
and that every workspace agrees, runs the complete CI workflow, and then, in
order:

1. [`package.yml`](.github/workflows/package.yml) — notarized macOS DMG and ZIP
   files for Intel and Apple silicon, a Windows Squirrel installer, and DEB and RPM
   packages for Linux x64 and arm64. It pauses for a reviewer before any
   certificate is used. Signing is per platform: `sign-macos` is on and the job
   fails rather than emit an unsigned macOS app, while `sign-windows` is off until
   an Authenticode certificate exists. Linux packages are never signed here.
2. `draft-release` — SHA-256 checksums and a **draft** GitHub Release for a
   maintainer to inspect and publish.
3. the [`backend-image`](.github/actions/backend-image/action.yml) action again
   on an amd64 and an arm64 runner, each pushing its smoked image by digest, then
   `publish`, which tags one multi-architecture index of
   `ghcr.io/pizza-bot-app/pizza-bot` as `latest`, `1.1.0`, `1.1`, and `sha-<sha>`.
   Nothing is tagged unless both architectures pass. CI builds amd64 only, so an
   arm64 regression surfaces here rather than on the pull request. The package is
   public and needs no credentials to pull; `1.0.0` is `linux/amd64` only, see
   [STANDALONE_BACKEND.md](docs/STANDALONE_BACKEND.md#registry-images).

The registry push is last because it is the one step that cannot be undone:
nothing reaches GHCR until signing has succeeded, its reviewer has approved, and
the draft exists. Only a release moves `latest` or publishes release tags and
installers; [`next-image.yml`](.github/workflows/next-image.yml) publishes only
`:next` and `:next-<sha>` from the `next` branch after CI succeeds.

Do not move a release tag after pushing it; fix the release in a new version.

### Builds for testing

**Build on demand** in the Actions tab packages any branch and attaches the
installers to the run, publishing nothing.
[`build-on-demand.yml`](.github/workflows/build-on-demand.yml) runs in an
`unsigned` environment that holds no secrets, so these builds cannot reach a
certificate. That means macOS refuses them under Gatekeeper — right-click **Open**
or `xattr -d com.apple.quarantine <app>` — and Windows shows a SmartScreen
warning. They are for testing, never for handing to a user.

Signing without notarizing would not help: since macOS 10.15 Gatekeeper blocks a
downloaded app that is not notarized, signed or not.

These builds are versioned **`0.0.<build>`**, where `<build>` is the commit count
(`git rev-list --count HEAD`), so `0.x` is reserved for them and any other
version is a release. The commit count is used rather than a CI run number so the
version is reproducible from a checkout. Every field stays numeric because macOS
`CFBundleVersion` accepts only numbers, RPM forbids `-` in a version, and Squirrel
does not order a prerelease label the way semver does — so neither a `b123` label
nor a `1.0.0-b123` suffix is a version this pipeline can carry. `release.yml`
rejects one in a tag for the same reason.

`scripts/build-version.mjs` derives the version and stamps it into
`apps/desktop-shell/package.json` — the manifest Forge reads for the bundle
version, the Squirrel/DEB/RPM metadata, and `app.getVersion()`:

```bash
node scripts/build-version.mjs           # print the version for this checkout
node scripts/build-version.mjs --write   # print it and stamp the manifest
```

### Signing environment

Create an environment named `release` under **Settings > Environments**. Limit
its deployment tags to `v*`, require a maintainer reviewer, and keep
administrator bypass disabled. Self-review is deliberately allowed, so one
maintainer can cut a release alone; with bypass off, every release still records
an approval. Add these as **environment secrets**, not files in the repository:

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE_BASE64` | Base64-encoded Developer ID Application `.p12` export |
| `APPLE_CERTIFICATE_PASSWORD` | Password used when exporting that `.p12` |
| `APPLE_SIGNING_IDENTITY` | Full identity, such as `Developer ID Application: Name (TEAMID)` |
| `APPLE_ID` | Apple Developer account email used for notarization |
| `APPLE_ID_PASSWORD` | App-specific password generated for that Apple ID |
| `APPLE_TEAM_ID` | 10-character Apple Developer Team ID |
| `WINDOWS_CERTIFICATE_BASE64` | Base64-encoded Authenticode code-signing `.pfx` |
| `WINDOWS_CERTIFICATE_PASSWORD` | Password protecting the Windows `.pfx` |

Encode the certificate without committing either form:

```bash
base64 < DeveloperIDApplication.p12 | tr -d '\n'
```

Encode the Windows PFX the same way, substituting its filename. The workflow
writes both certificates only to runner-temporary storage and removes them after
packaging. GitHub repository-level Actions secrets work technically, but
environment secrets are preferred because the approval and tag restrictions guard
access to the signing identities, and because only the release path selects that
environment. Each packaging job receives only its platform's secrets.

The current Forge configuration supports notarization with an Apple ID and
app-specific password. It does not pass App Store Connect API key options to
`@electron/notarize`; adding API-key secrets alone has no effect. Supporting
that authentication method requires a separate `forge.config.ts` change and
should define secret names only when the workflow consumes them.

With `sign-windows: true` the release verifies Authenticode signatures and
timestamps before upload, and fails rather than emit an unsigned installer. Linux
packages are not repository-signed. Automatic application updates are also not
configured; GitHub Releases are the download channel, not an update feed.

No Authenticode certificate is configured yet. Both routes worth considering
avoid an EV certificate and its hardware token — verify current terms before
committing to either:

- **SignPath Foundation** issues free certificates to open-source projects and
  has a GitHub Action that submits an artifact and returns it signed. This repo's
  Apache-2.0 license and public history should qualify; expect a review step.
- **Azure Trusted Signing** costs roughly ten dollars a month, needs no hardware
  token, and has a first-party action. It requires identity validation, with
  separate paths for organizations and individuals.

Wire either one through `windowsSign` in
[`forge.config.ts`](apps/desktop-shell/forge.config.ts) rather than signing after
`make`: Squirrel packages the app executable *into* `Setup.exe`, so the inner
binary has to be signed before the maker runs.

## Layering discipline (enforced)

The value of this codebase is one clean seam: the runtime streams each run as
LangGraph `graph.stream()` stream-mode chunks, the server serves them on the
LangGraph standard runs wire, and every frontend consumes them through the
`@langchain/langgraph-sdk` `Client`/`StreamOrchestrator` over HTTP/SSE. React
code stays outside that transport boundary. Please keep it intact:

- **`packages/core`** is nearly pure but may reference
  `@langchain/core` model/agent **types** (`BaseChatModel`) — the app is coupled to
  LangGraph by design, so the model seam is typed rather than laundered through
  `unknown`; core also owns the pure protocol/wire types. ESLint enforces the split
  via `no-restricted-imports`; a violating import fails `npm run lint`.
- **`packages/runtime-langgraph` is the only production package that may import
  `deepagents`.** The `tests/langgraph-compat` workspace is the test-only
  exception because it pins DeepAgents' public exports. Storage may use
  LangGraph checkpoint/store primitives; the api-server imports nothing from
  `@langchain/langgraph`, and runtime graph construction stays in one package.
- The frontend (`apps/web`) never imports a runtime or a model
  binding. It MAY import the transport SDK (`@langchain/langgraph-sdk`) — but not
  the runtime graph engine. Its pure projection helpers live in
  `apps/web/src/projection`.

See AGENTS.md → "Layering discipline" and ARCHITECTURE §2/§11 for the rationale.

## Commits & PRs

- Work on a branch off `main`; keep each commit a coherent, self-contained step
  with a clear message.
- Commit with an email address verified on your GitHub account (or its
  `noreply` address), so the merged commits are credited to your profile.
- Keep the tree green — run the CI checks (or at least the affected workspaces'
  `vitest` + `tsc`) before pushing.
- For changes at a seam (the run stream, the protocol types, the UI
  folding), keep comments focused on current, non-obvious constraints. Put
  system-level design decisions in ARCHITECTURE.md instead of source-file essays.
- Verify UI/runtime-seam changes in the browser, not just via tests: the tests
  inject fakes and have missed real cross-environment bugs. See AGENTS.md →
  "Verify in the browser".

## Working in a git worktree

If you develop in a `git worktree`, run `npm install` **inside the worktree**
first. A fresh worktree starts with an empty `node_modules`, and without a local
install the `@pizza-bot/*` workspace symlinks resolve against the main checkout — so
your cross-package edits appear to have no effect and tests can pass against stale
code. After installing, `npx tsc -b <pkg>` builds a package's project-reference
dependencies before typechecking it.

## License

By contributing, you agree that your contributions are licensed under the
project's [Apache-2.0](LICENSE) license. The pull request template asks you to
confirm this on each contribution.

You keep the copyright in what you write — that statement licenses it, it does
not transfer ownership. If you want a copyright notice on your work, put a
`Portions Copyright <year> <you>` line in [NOTICE](NOTICE) so downstream
redistributors have one place to look.
