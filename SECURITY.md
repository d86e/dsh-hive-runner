# Security policy

## Supported versions

Only the latest release receives fixes. The plugin targets DSH 0.2.2-rc.5 and is
tested on Node 22.19.

## Reporting a vulnerability

Open a private security advisory on GitHub (Security -> Advisories -> Report a
vulnerability) or email thf85@qq.com. Please do not open a public issue for a
vulnerability.

## Threat model

The supervisor runs inside the DSH host process with the privileges of the user who
started DSH. The repositories it drives are trusted input:

- every shell call goes through DSH's shell seam (`ctx.shell`): the deployment or
  Session sandbox policy, credential scrubbing, timeout and output cap apply. The
  plugin never imports `node:child_process`;
- task agents are DSH subagents started through `ctx.subagents`; they inherit the
  calling Session's policy, or the deployment default with the repository pinned as the
  workspace root when the supervisor runs agentless;
- task ids, roles, agents, TTLs and shas are validated against fixed patterns before
  they enter a command; free text is POSIX-quoted, never interpolated;
- a task's `acceptance` command is repository-controlled shell under the same policy:
  treat the repository as trusted input;
- `<repo>/.hive/limits.json` is read from the workspace and, like the rest of the
  repository state, is trusted input: a valid entry overrides the configured cap for that
  role (0..999). A malformed file is ignored and reported;
- an auto-paused repository never resumes on its own: resuming is an explicit action;
- the control surface is same-origin and authenticated by DSH's connection layer; the
  plugin opens no port.

If you expose DSH Web to an untrusted network, add authentication or a reverse proxy at
the DSH layer.
