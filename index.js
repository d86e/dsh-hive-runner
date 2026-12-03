/**
 * DSH host half for Hive.
 *
 * Two tools, both thin wrappers over the hive CLIs:
 *   hive_run_round   -> hive-run --once (triage, claim, spawn, verify, record)
 *   hive_tasks_ready -> hive-tasks ready --json
 *
 * The heavy lifting stays in the CLI packages; this plugin only makes them reachable
 * from a DSH agent without leaving the harness.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defineTool } from "@deepseek-ai/dsh-tools";

const exec = promisify(execFile);

export const name = "hive-runner";
export const inject = ["tools"];

function bin(envName, fallback) {
  return process.env[envName] || fallback;
}

async function runJson(file, args, cwd) {
  const { stdout } = await exec(file, args, { cwd, timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export function apply(ctx, config = {}) {
  const cwd = config.cwd || process.cwd();

  ctx.tools.register(
    defineTool({
      name: "hive_run_round",
      description:
        "Run one round of Hive work in this repository: triage recorded conflicts, take ready task cards, spawn one agent per card, verify each commit, record done or fail, then stop. Returns the per-card result lines.",
      parameters: {
        concurrency: { type: "number", description: "How many agents may run at once. Default 3." },
        timeout: { type: "string", description: "Hard limit per agent, for example 15m. Default 15m." },
        agent: { type: "string", description: "Identity used for claims. Defaults to HIVE_AGENT or hive-runner." }
      },
      output: { schema: { type: "string" } },
      execute: async (args = {}) => {
        const argv = ["--once", "--agent", args.agent || process.env.HIVE_AGENT || "hive-runner"];
        if (args.concurrency) argv.push("--concurrency", String(args.concurrency));
        if (args.timeout) argv.push("--timeout", String(args.timeout));
        const { stdout } = await exec(bin("HIVE_RUN_BIN", "hive-run"), argv, {
          cwd,
          timeout: 30 * 60 * 1000,
          maxBuffer: 16 * 1024 * 1024,
        });
        return stdout.trim() || "round finished with no output";
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "hive_tasks_ready",
      description:
        "List the task cards that are ready to be claimed right now, best first (dependencies done, mode allows them). Returns the raw JSON array.",
      parameters: {},
      output: { schema: { type: "string" } },
      execute: async () => runJson(bin("HIVE_TASKS_BIN", "hive-tasks"), ["ready", "--json"], cwd),
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "hive_board",
      description: "Show which agents are on the board right now: who is working, on which card, with which paths.",
      parameters: {},
      output: { schema: { type: "string" } },
      execute: async () => runJson(bin("HIVE_BIN", "hive"), ["board", "--json"], cwd),
    }),
  );
}
