/**
 * DSH-native Hive runner.
 *
 * One round = read ready cards, claim each, run it as a DSH subagent through
 * ctx.subagents (no child process for the agent), then verify the commit and record it.
 * The hive CLIs are used only for state (ready/claim/show/done/fail).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defineTool } from "@deepseek-ai/dsh-tools";

const exec = promisify(execFile);

export const name = "hive-runner";
export const inject = ["tools", "subagents"];

const bin = (envName, fallback) => process.env[envName] || fallback;

async function cli(file, args, cwd) {
  const { stdout } = await exec(file, args, { cwd, timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

async function jsonCli(file, args, cwd) {
  try { return JSON.parse(await cli(file, args, cwd)); } catch { return null; }
}

function renderPrompt(card) {
  const lines = [
    "# Task " + card.id + ": " + card.title,
    "",
    "You are working as: " + (card.role || "worker") + ".",
    "",
  ];
  if (card.goal) lines.push("## Goal", card.goal, "");
  if (card.scope && card.scope.length) {
    lines.push("## Scope (edit only these paths)");
    for (const entry of card.scope) lines.push("- " + entry);
    lines.push("");
  }
  if (card.acceptance) lines.push("## Acceptance (the runner will run this)", "    " + card.acceptance, "");
  if (card.reason) lines.push("## Previous attempt failed with", card.reason, "");
  lines.push("## How to finish");
  lines.push("1. Edit only the scope paths.");
  lines.push("2. Commit before you exit: the runner checks that HEAD moved.");
  lines.push("3. Do not run hive-tasks done; the runner records it.");
  return lines.join("\n");
}

async function verify({ cwd, before, acceptance }) {
  const head = (await cli("git", ["rev-parse", "HEAD"], cwd)).trim();
  if (head === before) return { ok: false, reason: "no commit produced" };
  if (!acceptance) return { ok: true, head };
  try {
    await exec("sh", ["-c", acceptance], { cwd, timeout: 15 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
    return { ok: true, head };
  } catch (error) {
    return { ok: false, reason: "acceptance failed: " + String(error.stderr || error.message).slice(-300) };
  }
}

function apply(ctx, config = {}) {
  const cwd = config.cwd || process.cwd();
  const providerName = config.provider || "native";

  async function runRound(args = {}) {
    const concurrency = Math.max(1, args.concurrency || 3);
    const ttl = args.ttl || "5m";
    const agent = args.agent || process.env.HIVE_AGENT || "dsh";
    const provider = ctx.subagents.getProvider(providerName);
    if (!provider || typeof provider.start !== "function") {
      throw new Error("subagent provider " + providerName + " cannot start runs");
    }

    const ready = (await jsonCli(bin("HIVE_TASKS_BIN", "hive-tasks"), ["ready", "--json", "--limit", String(concurrency)], cwd)) || [];
    const results = [];

    for (const card of ready) {
      const claim = await exec(bin("HIVE_TASKS_BIN", "hive-tasks"), ["claim", card.id, "--agent", agent, "--ttl", ttl], { cwd, timeout: 60000 }).catch(() => null);
      if (!claim) { results.push({ id: card.id, state: "skipped" }); continue; }

      const before = (await cli("git", ["rev-parse", "HEAD"], cwd)).trim();
      const run = await provider.start({
        prompt: [{ type: "text", text: renderPrompt(card) }],
        cwd,
        signal: ctx.signal,
      });
      const outcome = await run.result;
      await run.dispose();

      const verdict = await verify({ cwd, before, acceptance: card.acceptance });
      const state = outcome.stopReason === "completed" && verdict.ok ? "done" : "failed";
      const record = state === "done"
        ? ["done", card.id, "--sha", verdict.head, "--verdict", "pass"]
        : ["fail", card.id, "--reason", (verdict.reason || "subagent stopped: " + outcome.stopReason).slice(0, 300)];
      await exec(bin("HIVE_TASKS_BIN", "hive-tasks"), record, { cwd, timeout: 60000 }).catch(() => null);
      results.push({ id: card.id, state, record: verdict.head });
    }
    return results;
  }

  ctx.tools.register(defineTool({
    name: "hive_run_round",
    description: "Run one Hive round inside DSH: take ready cards, run each as a DSH subagent, verify the commit, record done or fail. Returns per-card results.",
    parameters: {
      concurrency: { type: "number", description: "Cards per round. Default 3." },
      ttl: { type: "string", description: "Claim TTL, for example 5m." },
      agent: { type: "string", description: "Identity for claims." },
    },
    output: { schema: { type: "string" } },
    execute: async (args = {}) => JSON.stringify(await runRound(args), null, 2),
  }));

  ctx.tools.register(defineTool({
    name: "hive_tasks_ready",
    description: "List the Hive task cards that are ready right now, best first.",
    parameters: {},
    output: { schema: { type: "string" } },
    execute: async () => JSON.stringify((await jsonCli(bin("HIVE_TASKS_BIN", "hive-tasks"), ["ready", "--json"], cwd)) || [], null, 2),
  }));

  ctx.tools.register(defineTool({
    name: "hive_board",
    description: "Show which agents are on the Hive board right now.",
    parameters: {},
    output: { schema: { type: "string" } },
    execute: async () => JSON.stringify((await jsonCli(bin("HIVE_BIN", "hive"), ["board", "--json"], cwd)) || [], null, 2),
  }));
}

export { apply };
