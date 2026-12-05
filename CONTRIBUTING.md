# Contributing

Thanks for taking the time to contribute.

## Ground rules

- No runtime dependencies other than the DSH packages that the host already provides.
  `@deepseek-ai/dsh-tools` is a peer dependency.
- Never spawn a process directly: every command goes through `ctx.shell`, every task
  agent through `ctx.subagents`. `test/architecture.test.js` enforces both.
- User documentation (README.md, README.zh-CN.md) is for users: no transport route, op
  name or request/response shape. The protocol is [SPEC.md](SPEC.md); implementation
  notes are [docs/DESIGN.md](docs/DESIGN.md).
- Keep the two READMEs in sync: a user-facing change lands in both languages.
- Every behavior change needs a test; `npm test` must stay green.

## Setup

```bash
git clone https://github.com/d86e/dsh-hive-runner
cd dsh-hive-runner
npm test
```

Node 22.19 or newer. There is nothing to install: the only dependency is the DSH peer.

Layout: `index.js` is the Cordis plugin entry (config, supervisor service, route,
tools); `lib/` holds discovery, limits, queue, round, shell and the supervisor state
machine; `docs/DESIGN.md` is the maintainer document.

## Trying it inside DSH

1. Run `npm install` in the checkout (the committed `package-lock.json` pins the
   host-provided `@deepseek-ai/dsh-tools` peer; without it the entry import fails and
   DSH skips the plugin), then link the checkout into a DSH profile, add repositories to
   the `hive-runner` config entry and restart DSH (see [README.md](README.md#install)).
2. Add a ready task to a repository with `hive-tasks` and watch the Hive panel.
3. Tests and checks must not start or restart DSH and must not touch `~/.dsh`.

## Protocol changes

The HTTP route, tool contracts, limits precedence and supervisor state machine are
specified in [SPEC.md](SPEC.md). Update it in the same pull request as a protocol change,
and say which DSH version the change was verified against.

## Releasing

Publishing is manual because npm needs a human login; CI only runs tests.

1. Bump `version` in `package.json` and add the CHANGELOG section for the release.
2. Run the release checks:

   ```bash
   npm test
   npm run check
   npm pack --dry-run
   ```

   Confirm the packed list contains `index.js`, `lib/`, `docs/`,
   `cordis.patch.yml`, `SPEC.md`, both READMEs, CHANGELOG and LICENSE, and nothing
   from `test/`, `.github/` or the editor config.
3. Commit (`chore: release <version>`), tag it and push:

   ```bash
   git tag -a v<version> -m v<version>
   git push origin main v<version>
   ```

4. Log in to npm **as `d86e`** (`npm login`; 2FA prompt) and publish:

   ```bash
   npm publish --access public
   ```

   `publishConfig.access` is already `public`. Never publish from a machine whose npm
   login is not the intended account, and do not add `npm publish` to CI without a token
   or trusted publishing configured.
5. Verify `npm view dsh-hive-runner version` and the GitHub release page.

## Reporting bugs

Include: DSH version, Node version, profile, configured repositories, the panel state
(including `lastError`), and whether `roleConcurrency`/`.hive/limits.json` were in
play. Do not paste tokens or private repository paths.
