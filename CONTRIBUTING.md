# Contributing to n8n-nodes-dosya

Thanks for helping improve the dosya.dev node for n8n. Bug reports, ideas and
pull requests are all welcome.

## Ways to contribute

- **Report a bug or ask for a feature:** open an issue at
  https://github.com/dosya-dev/n8n-nodes-dosya/issues. Tell us your n8n version,
  the node version, what you did, what you expected and what happened. Please
  remove API keys, IDs and personal data from anything you paste.
- **Send a change:** open a pull request (see below). For anything larger than a
  small fix, open an issue first so we can agree on the approach before you
  spend time on it.
- **Security problems:** do not open a public issue. Follow
  [SECURITY.md](SECURITY.md) and report through https://dosya.dev/bug-bounty/.

## Set up, build, test and lint

You need Node.js 20.15 or later (we use the current LTS) and npm.

```bash
npm ci                  # install the exact versions in package-lock.json
npm run build           # compile to dist/ with n8n-node build
npm run typecheck       # TypeScript in strict mode, no output
npm run lint            # n8n's community node ESLint rules
npm run lint:strict     # the same rules, failing on any warning (what CI runs)
npm test                # unit tests with vitest, all HTTP mocked
npm run dev             # start n8n with this node, with hot reloading
```

`npm run test:live` runs the operations against the real dosya.dev API. It is
optional for contributors. It needs `DOSYA_LIVE_API_KEY` (a full-access key on
a **test** account, never your real one) and `DOSYA_LIVE_WORKSPACE`, and it
creates and then removes a folder named `n8n-live-<timestamp>`. Keep the key in
your environment, never in a file in this repository.

## Requirements for a change to be accepted

1. **CI is green.** Every pull request runs `npm run lint`, `npm run lint:strict`,
   `npm run typecheck`, `npm run build` and `npm test`
   ([.github/workflows/ci.yml](.github/workflows/ci.yml)), plus CodeQL static
   analysis. We treat compiler and lint warnings as errors: a change that adds a
   warning is not merged.
2. **Tests come with the change.** New features and new operations must add
   automated tests in `test/` that cover them. A bug fix must add a test that
   fails without the fix and passes with it. We follow this policy for our own
   changes too. Tests must not call the real API; use the fake context in
   `test/fake-context.mts`.
3. **Coding standard.**
   - TypeScript in `strict` mode (see `tsconfig.json`), no `any` unless there is
     no other way, and no new runtime dependencies. The package ships with zero
     runtime dependencies on purpose, which n8n's verified node rules expect.
   - Follow n8n's community node rules, which `npm run lint` enforces through
     `@n8n/node-cli/eslint`. Do not edit `eslint.config.mjs`: n8n's strict mode
     requires the default configuration.
   - Format the code you change with the Prettier settings in `.prettierrc.js`
     (tabs, single quotes, 100 columns).
   - Read and write binary data only through n8n's helpers. The node must not
     read environment variables, touch the file system or send telemetry.
   - Errors shown to users say what went wrong and what to do next.
4. **Docs are updated.** If you change what an operation does, its inputs or its
   outputs, update `README.md`. User-visible changes get a line in
   `CHANGELOG.md` under the next version.
5. **No secrets.** No API keys, tokens, real IDs or personal data in code, tests,
   examples or fixtures.

## Submitting a pull request

1. Fork the repository and create a branch from `main`.
2. Make your change with its tests, and run the commands above locally.
3. Write commit messages that say what changed and why, for example
   `fix: retry upload parts after a dropped connection`.
4. Open a pull request against `main` and describe the change and how you
   tested it. Link the issue it fixes, if there is one.
5. A maintainer reviews every pull request. We may ask for changes. We aim to
   give a first response within 14 days.

We develop the node alongside the rest of dosya.dev in our main codebase and
publish each release to this repository. When we merge your pull request, we
apply it there as well, so it stays in every later release with your
authorship kept.

## Sign-off and license

We do not require a Developer Certificate of Origin sign-off or a contributor
license agreement. By submitting a contribution you agree that it is licensed
under the [MIT License](LICENSE.md), the same license as the rest of this
project, and that you have the right to submit it.

## Releases

Maintainers release by pushing a version tag. The
[publish workflow](.github/workflows/publish.yml) runs the tests and publishes
to npm with a provenance statement, so anyone can check that a published
version was built from this repository.
