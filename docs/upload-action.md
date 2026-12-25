# Upload Action

`action.yml` at the repository root is a JavaScript action (`src/action/main.ts`, run on the
`node24` Actions runtime, which runs the TypeScript sources directly). After your tests run, it
finds the job's JUnit XML reports, adds run metadata and posts them to a FlakeHound ingest
server.

> **Planned:** the ingest server (FH-012) is not built yet, so today the Action can only post
> to a server you write yourself that accepts the payload below.

## Workflow example

The job needs `id-token: write`: the Action authenticates with a GitHub Actions OIDC token, and
GitHub only issues one when the workflow or job grants that permission.

```yaml
name: ci
on: [push, pull_request]
permissions:
  contents: read
  id-token: write # lets the upload ask for an OIDC token
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm test # writes junit.xml
      - name: Upload test results to FlakeHound
        if: always() # also after failed tests: those are the runs that matter
        uses: GaganBhayana/flakehound@main # pin a commit SHA in real use
        with:
          ingest-url: https://<your-server>/v1/uploads
```

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `ingest-url` | (required) | Endpoint to post to. Must be `https://` (plain `http://` only for `localhost`) and carry no user name or password. |
| `audience` | `flakehound` | Audience of the OIDC token. |
| `paths` | `**/junit*.xml` and `**/TEST-*.xml` | Workspace-relative glob patterns, one per line. `**` matches any folders, `*` and `?` match within one name. Absolute paths, `..`, `!` and `\` are refused. |
| `max-files` | `100` | Most reports sent (1 to 100). |
| `max-bytes` | `50000000` | Most bytes sent across all reports. |
| `fail-on-error` | `false` | When `true`, a failed upload fails the job. Otherwise it is a warning and the job's result is unchanged. |

## What is sent

One JSON `POST` with `Authorization: Bearer <OIDC token>` and the body checked by `parseUpload`
(`src/model.ts`): `meta` (`GITHUB_REPOSITORY`, `GITHUB_WORKFLOW`, `GITHUB_JOB`, `GITHUB_RUN_ID`,
`GITHUB_RUN_ATTEMPT`, `GITHUB_SHA`, `GITHUB_REF_NAME`, `RUNNER_OS`) and `reports`, each with its
workspace path and XML text. Actions exposes no job start time, so `startedAt` is the time of
the upload. Nothing else from the workspace or the environment is sent.

## Which files are read

- Only files found by walking down from `GITHUB_WORKSPACE`; `.git` and `node_modules` are not searched.
- Symbolic links are never followed: a matching link is skipped, a linked folder is not entered.
- Files over 10,000,000 bytes, empty or whitespace-only files, files that are not UTF-8, and names
  with control characters are skipped.
- Files are taken in path order until `max-files` or `max-bytes` is reached; the rest are skipped.
- The search stops after 100,000 directory entries or 32 folder levels.

Each skipped file is printed as a warning with the reason. The tokens and report contents are
never printed.
