# shared-deploy

A small kit for apps that run on **Railway**, keep their settings and secrets
in **Doppler**, and build and deploy from **GitHub Actions**:

- a GitHub Action that signs a job in to Doppler by OIDC and hands it the
  secrets it names,
- a start wrapper that runs a service under `doppler run`, and refuses to
  start when the platform holds settings that belong in Doppler,
- the Doppler CLI that wrapper runs, pinned to one release with its checksums,
- a Node module that deploys an image to a Railway service **by digest**, and
  puts the old image back when the deploy definitely failed.

Nothing here belongs to any one app: no service names, no settings, no
secrets, no Doppler project. Apps take it **by reference at a pinned commit**,
never by copy. Owlwatch and Barnaby are its first consumers.

| Path | |
|---|---|
| `actions/doppler/` | the Doppler action: a job's GitHub OIDC token (or a Doppler service token) exchanged for a short-lived Doppler token, the named secrets of one config read, every value masked, each handed on as a step output |
| `doppler/doppler-run.sh` | an image's entrypoint: no `DOPPLER_TOKEN`, no start; a setting the platform holds beside it refused by name; then `doppler run` with nothing written to disk, signals forwarded, the token dropped |
| `doppler/install-cli.sh` | the Doppler CLI that wrapper runs: one release's version and its SHA-256 per architecture, downloaded and checked in an image's build stage |
| `railway/railway.mjs` | Railway from a deploy job, through the `railway` CLI: a service's source set to an image by digest, a deployment requested and waited for by its ID (`deploy`), the old source put back when the deploy definitely failed (`deployImage`), deploy only while a commit is main's head (`deployIfHead`), the last successful image (`successfulImage`), a deployment's log (`deploymentLogs`), a service's public hostname (`publicDomain`) |
| `railway/deploy.mjs` | `node deploy.mjs <commit> ghcr.io/…@sha256:…`: deploy-if-head of one image to the service `RAILWAY_SERVICE_ID` names |

## The consumer contract

What an app provides, and nothing else:

| The app provides | Used by |
|---|---|
| **its Doppler project**, one per app, named on every use of the action | the action (`project`) |
| **a Doppler identity per GitHub environment** (and one for `ci`), its ID in a GitHub variable | the action (`identity`) |
| **the names of the secrets each job reads** | the action (`secrets`); each becomes a step output of that name |
| **the prefixes and names its services refuse** from the platform (its own settings' prefixes, and any name the platform must not set) | the start wrapper (`--refuse`, `--refuse-name`, `--allow`) |
| **one `DOPPLER_TOKEN` per Railway service**: a read-only service token for that service's config | the start wrapper |
| **its Railway project, environment and service IDs**, and a `RAILWAY_TOKEN` (a project token for one environment) in its deploy config | the Railway module |
| **an image in GHCR, by digest** | the Railway module |

And what it pins: **one full commit SHA of this repository** (with the tag as
a comment), plus the SHA-256 of each file it downloads. A new kit release is
a new SHA and new checksums in one change of the app's.

GitHub Actions does not follow a renamed or transferred repository's redirect
for `uses:`, so every reference names `brightshore/shared-deploy` as it is.

### The Doppler action

```yaml
permissions:
  contents: read
  id-token: write # the Doppler sign-in
steps:
  - id: doppler
    uses: brightshore/shared-deploy/actions/doppler@<full commit sha> # v1.0.0
    with:
      identity: ${{ vars.DOPPLER_IDENTITY }}
      project: my-app
      config: production_deploy
      secrets: RAILWAY_TOKEN
  - run: …
    env:
      RAILWAY_TOKEN: ${{ steps.doppler.outputs.RAILWAY_TOKEN }}
```

- `identity` signs in by OIDC (the job needs `permissions: id-token: write`);
  `service-token` instead uses a Doppler service token for one config. One of
  the two.
- `project` is required and has no default: the action serves every app.
- Only the named secrets are read. A missing or empty one fails the step by
  name, unless `allow-missing: 'true'`, which makes it an empty output.
- **Each name in `secrets` is an output of that name.** The action does not
  declare them in its `action.yml`, since every app reads different ones; a
  JavaScript action may set outputs it does not declare, and a workflow reads
  them as usual. So a misspelt `steps.doppler.outputs.NAME` reads as empty,
  not as an error: a step that needs a value should check it is set.
- Every value, and each line of a multi-line one, is masked before anything
  is written. Doppler's own `DOPPLER_PROJECT`, `DOPPLER_CONFIG` and
  `DOPPLER_ENVIRONMENT` are names, not secrets, and are not masked unless a
  job asks for them.
- `expose-token: 'true'` also outputs the short-lived Doppler token as
  `token`, for a later step that writes to the identity's environment.
- Inside a composite action of the app's own, the same `uses:` line works.

### The start wrapper and the Doppler CLI

Both are downloaded in the image's build at the pinned commit, with their
SHA-256 checked by BuildKit (`ADD --checksum`, Dockerfile syntax 1.6 or later):

```dockerfile
# syntax=docker/dockerfile:1
FROM debian:bookworm-slim AS doppler
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:<install-cli.sh's SHA-256> \
  https://raw.githubusercontent.com/brightshore/shared-deploy/<full commit sha>/doppler/install-cli.sh /tmp/install-cli.sh
RUN sh /tmp/install-cli.sh "$TARGETARCH" /out/doppler

FROM debian:bookworm-slim
COPY --from=doppler /out/doppler /usr/local/bin/doppler
ADD --checksum=sha256:<doppler-run.sh's SHA-256> --chmod=0755 \
  https://raw.githubusercontent.com/brightshore/shared-deploy/<full commit sha>/doppler/doppler-run.sh /usr/local/bin/doppler-run
ENTRYPOINT ["/bin/sh", "/usr/local/bin/doppler-run", "--refuse", "MY_APP_", "--refuse-name", "DATABASE_URL", "--", "/usr/local/bin/my-app"]
```

A file's SHA-256 at a commit: `git show <commit>:doppler/doppler-run.sh | sha256sum`
in a clone, or the same of its `raw.githubusercontent.com` URL.

The wrapper:

- `--refuse PREFIX_`: any variable whose name starts with it stops the start.
- `--refuse-name NAME`: that exact name does.
- `--allow NAME`: a name the image sets itself, exempt from the refusals.
- At least one refusal; names are upper-case variable names. Bad usage exits 2
  and starts nothing.
- Names are read from awk's `ENVIRON`, never from `env`'s text, so a line
  inside a multi-line value cannot pass for a variable. Values are never
  printed.

The CLI pin (`install-cli.sh ARCH DEST`):

- Downloads the pinned release's `linux/<arch>` tarball (amd64 or arm64) from
  GitHub, checks it against the SHA-256 that release's `checksums.txt` gives,
  and installs `doppler` at DEST. Anything else (another architecture, a
  download that does not match) installs nothing and fails the build. It
  needs curl or wget, `sha256sum`, `tar` and `install`.
- `install-cli.sh --version` prints the pinned version, for an app's test that
  its image's `doppler --version` is the kit's.

### The Railway deploy

`railway.mjs` and `deploy.mjs` use only Node's own modules. A deploy job
fetches both at the pinned commit and checks them:

```bash
kit=https://raw.githubusercontent.com/brightshore/shared-deploy/<full commit sha>
dir="$RUNNER_TEMP/shared-deploy"
mkdir -p "$dir"
for f in railway.mjs deploy.mjs; do curl -fsSL --retry 3 -o "$dir/$f" "$kit/railway/$f"; done
(cd "$dir" && sha256sum -c) <<'EOF'
<railway.mjs's SHA-256>  railway.mjs
<deploy.mjs's SHA-256>  deploy.mjs
EOF
npm install --global @railway/cli@5.41.0
RAILWAY_TOKEN=… RAILWAY_PROJECT_ID=… RAILWAY_ENVIRONMENT_ID=… RAILWAY_SERVICE_ID=… \
GH_TOKEN=… GITHUB_REPOSITORY=owner/repo \
node "$dir/deploy.mjs" "$GITHUB_SHA" "ghcr.io/owner/image@sha256:…"
```

- `RAILWAY_TOKEN` is a Railway **project token** for one environment. It
  reaches every service in that environment, so it belongs in a deploy-only
  Doppler config, read by one GitHub environment's job.
- The `railway` CLI is the only program it runs, with `RAILWAY_TOKEN` and
  nothing else of the job's environment.
- No error's message quotes the CLI's output, which can hold service
  variables. A failed command's error carries `command` (the program and its
  subcommand, never its arguments), `exitCode`, `signal`, `code` and
  `stderr`, and a Railway API error's carries `details` (the answer's error
  messages): for a caller that redacts before printing them. `deploy.mjs`
  prints only the message.
- Only a GHCR reference by digest is deployed. Run every deploy of a service
  in one concurrency group, never cancelled midway: a run main has moved past
  skips, and the newer run deploys.
- A deploy whose state is unknown (status unreadable, a time-out, another
  deployment beside it) fails without touching the source: the new image may
  yet be live.

An app with a release flow of its own (promotion between environments, say)
fetches `railway.mjs` the same way and imports `image`, `deploy`,
`deployments`, `successfulImage`, `deploymentLogs` and `publicDomain` from it.

## Doppler: one naming scheme

The scheme the kit assumes; each app documents its own configs and secrets.

- **One Doppler project per app**: a branch config inherits its root, so two
  apps sharing a project would share secrets.
- **A Doppler environment, its root config and the GitHub environment that
  reads it share one name**, hyphens in GitHub becoming underscores in
  Doppler. Doppler grants access per environment, so environments are drawn
  where access has to stop.
- **Runtime configs** are `<env>` (root) and `<env>_<service>`, each Railway
  service holding one variable, `DOPPLER_TOKEN`, a read-only service token
  for its own config. **The deploy config** is `<env>_deploy`: `RAILWAY_TOKEN`
  and whatever else only the deploy reads.
- **One identity per GitHub environment**, trusting that environment's exact
  immutable subject (`repo:<org>@<org id>/<repo>@<repo id>:environment:<name>`),
  named `<project>-gha-<github environment>`. Its ID is the GitHub variable
  `DOPPLER_IDENTITY` in that environment. **`ci`'s** is the repository
  variable `DOPPLER_CI_IDENTITY`; `ci` is read-only and holds only what any
  branch may see.
- **A deploy identity is read-only** unless the release writes settings to the
  services' configs, and the app's own documentation says why.

## Tests

```bash
node --test 'railway/*.test.mjs' actions/doppler/index.test.mjs
python3 doppler/doppler_run_test.py
python3 doppler/install_cli_test.py
shellcheck -s sh doppler/doppler-run.sh doppler/install-cli.sh
```

All run in seconds with fakes for `railway`, `doppler`, `curl`, `wget`,
Doppler's API and GitHub: no network, no Docker, no secrets. The CLI's real
download is checked where it runs, in each image's build. CI runs them.

## Releases

Tags `vMAJOR.MINOR.PATCH`. A change in what a function accepts or returns,
in what the wrapper refuses, or in what the action reads or outputs, is a new
minor version (a new major once it breaks a consumer) and says so in its tag
message. Moving the Doppler CLI pin is a release: the new version and both
architectures' SHA-256s from that release's `checksums.txt`.

v1.0.0 is the first release here, and the first taken by reference rather
than copied.

## License

MIT; see `LICENSE`.
