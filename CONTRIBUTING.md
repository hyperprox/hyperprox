# Contributing to HyperProx

- **Report a bug:** see [docs/reporting-bugs.md](docs/reporting-bugs.md). Include the HyperProx and Proxmox VE
  versions, steps, logs and a screenshot, and redact host names and IP addresses first.
- **Suggest a feature:** open a "Request a feature" issue.
- **Send a change:** open an issue first for anything large. Branch from `main`, keep changes focused, run the
  tests in CI, and add a plain-English entry to [CHANGELOG.md](CHANGELOG.md).
- **Security problems:** do not open a public issue; use the repository's private security advisory.

## Quality gate

`pnpm quality` runs the same check as the `quality` job in CI, in about a minute. It needs `pnpm install` and
`pnpm --filter @hyperprox/api exec prisma generate` first. It fails on:

- **Dead code:** files, exports and packages nothing uses (knip).
- **Duplicated code:** the same 10 lines or more in two places in product code; tests are left out (jscpd).
- **Exact copies:** the same 15 lines of code or more in two places, shell scripts included (`scripts/quality/copies.mjs`; jscpd misses
  some). Comments, blank lines and spacing do not count.
- **Common mistakes:** promises nobody waits for, empty `catch` blocks, unused variables, `any`, broken React hook rules, and
  a check switched off without a reason (ESLint). There are no style rules.
- **File size:** a warning over 1,000 lines, a failure over 1,500.

Problems that were there before the gate are recorded in `scripts/quality/baseline/` and do not fail it. That list may only
shrink. Moving or renaming code does not make an old problem new; making a long file longer does.

- **You fixed old problems:** run `pnpm quality:shrink` and commit the baseline, so they cannot come back.
- **You fixed more than half of a list:** the gate takes that for a check that did not work. Run `pnpm quality:shrink --many-fixed`.
- **It is wrong about dead code:** something outside the code uses it (a script, a service file). Add that file as an entry in
  `scripts/quality/knip.json`, or put `/** @public used by <what> */` above the export.
- **It has to stay:** run `pnpm quality:accept "the reason"`. This adds today's new problems to the baseline and writes each
  one, with the reason, to `baseline/accepted.json`; the reviewer sees both. CI fails if the baseline grows any other way.
