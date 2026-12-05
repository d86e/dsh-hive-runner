import fs from "node:fs";
import path from "node:path";

/**
 * Resolve the hive-tasks/hive/git commands to absolute paths once at plugin
 * startup. A configured absolute path is used as-is; a configured/derived name
 * is searched on PATH once and cached. Per-command `which` plus the first failed
 * spawn are thus avoided; npx remains only the last-resort fallback.
 *
 * @param {string} command configured value (path or name)
 * @param {{ env?: NodeJS.ProcessEnv, accessSync?: Function, constants?: object }} [options]
 * @returns {{ configured: string, path: string, source: "config"|"env"|"probe"|"fallback", found: boolean }}
 */
export function probeBin(command, options = {}) {
  const env = options.env ?? process.env;
  const accessSync = options.accessSync ?? fs.accessSync;
  const constants = options.constants ?? fs.constants;
  const configured = typeof command === "string" && command.trim() !== "" ? command.trim() : "hive";
  const executable = (candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (configured.includes("/") || configured.includes("\\")) {
    const absolute = path.isAbsolute(configured) ? configured : path.resolve(configured);
    return { configured, path: absolute, source: "config", found: executable(absolute) };
  }
  const dirs = String(env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, configured);
    if (executable(candidate)) return { configured, path: candidate, source: "probe", found: true };
  }
  return { configured, path: configured, source: "fallback", found: false };
}

/**
 * Resolve every configured binary once and mutate the resolved config to the
 * actual absolute path when one was found. The returned map is the status view.
 * @param {object} config resolved config (mutated)
 * @param {{ env?: NodeJS.ProcessEnv, probe?: Function }} [options]
 */
export function resolveBins(config, options = {}) {
  const probe = options.probe ?? probeBin;
  const env = options.env ?? process.env;
  const baseSources = config.binSources ?? {};
  const keys = [
    ["tasksBin", "tasks"],
    ["hiveBin", "hive"],
    ["rolesBin", "roles"],
    ["gitBin", "git"],
  ];
  const bins = {};
  for (const [configKey, statusKey] of keys) {
    const configured = config[configKey];
    const probed = probe(configured, { env });
    const baseSource = baseSources[configKey] ?? "default";
    let source;
    if (baseSource === "config" || baseSource === "env") source = baseSource;
    else source = probed.found ? "probe" : "fallback";
    if (probed.found && (source === "probe" || source === "config" || source === "env")) {
      config[configKey] = probed.path;
    }
    bins[statusKey] = {
      configured: probed.configured,
      path: config[configKey],
      source,
      found: probed.found,
    };
  }
  return bins;
}
