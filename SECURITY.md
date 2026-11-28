# Security policy

We take the security of the dosya.dev n8n node, and of every file stored with
dosya.dev, seriously. Thank you for helping us keep our users safe.

## Reporting a vulnerability

Please do **not** open a public issue, pull request or discussion for a
security problem.

- **Preferred:** send a report through our bug bounty form at
  https://dosya.dev/bug-bounty/ (section "Submit a Report"). The form is served
  over HTTPS and only our security team can read what you send.
- **Questions about the program or this policy:** security@dosya.dev

Please include:

- the version of `n8n-nodes-dosya` (or the commit) and the n8n version you tested,
- clear steps to reproduce, ideally a minimal workflow export with no real keys,
- what an attacker could actually do with the issue.

## What to expect

- We acknowledge every report and give a triage decision within **14 days**,
  usually much sooner. This matches the response target on the bug bounty page.
- We keep you updated while we work on a fix and agree a disclosure date with
  you. Our default disclosure window is 90 days from the report.
- Valid, previously unknown issues are eligible for a reward as described on
  https://dosya.dev/bug-bounty/.
- When we release a fix for a vulnerability, the release notes in
  [CHANGELOG.md](CHANGELOG.md) and the GitHub release say so, with the CVE or
  GitHub Security Advisory ID when one is assigned.

## Scope

This repository (the n8n node and its credential type) is in scope, together
with the dosya.dev API it talks to. The full scope, rules of engagement and
safe harbor terms are on https://dosya.dev/bug-bounty/. Test only against your
own account and your own data.

Issues in n8n itself should go to the n8n project:
https://github.com/n8n-io/n8n/security.

## Supported versions

| Version | Supported |
|---|---|
| Latest release on npm | Yes |
| Older releases | No, please upgrade |

We fix security issues in the latest released version. Upgrade to it from
**Settings > Community Nodes** in n8n, or with your package manager
(`npm install n8n-nodes-dosya@latest`).
