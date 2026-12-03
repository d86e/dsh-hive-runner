# dsh-hive-runner

A DSH host plugin for [Hive](https://github.com/d86e/hive). It adds three tools to every agent:

| Tool | Does |
| --- | --- |
| `hive_run_round` | `hive-run --once`: triage, claim, spawn, verify, record |
| `hive_tasks_ready` | `hive-tasks ready --json` |
| `hive_board` | `hive board --json` |

## Install

```bash
dsh plugin --profile desktop add /path/to/dsh-hive-runner
# restart DSH, then ask an agent: "run a hive round"
```

Binaries come from PATH by default; override with `HIVE_RUN_BIN`, `HIVE_TASKS_BIN`, `HIVE_BIN`.

## License

MIT
