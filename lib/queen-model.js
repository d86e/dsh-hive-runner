/**
 * Queen self model-selection tool support.
 *
 * Calls the calling queen agent's own `agent.model.select(...)`; never targets
 * another session. Provider/model must resolve through the live LLM runtime, and
 * a provided reasoning effort must be in that model's supported effort list.
 */

function currentSelection(agent) {
  try {
    const value = agent?.model?.current?.();
    if (value && typeof value === 'object' && typeof value.provider === 'string' && typeof value.model === 'string') {
      return { provider: value.provider, model: value.model, ...(typeof value.reasoningEffort === 'string' ? { reasoningEffort: value.reasoningEffort } : {}) };
    }
  } catch {
    // fall through
  }
  const header = agent?.session?.requestHeader?.();
  const config = header?.config;
  if (config && typeof config.provider === 'string' && typeof config.model === 'string') {
    return { provider: config.provider, model: config.model, ...(typeof config.reasoningEffort === 'string' ? { reasoningEffort: config.reasoningEffort } : {}) };
  }
  return null;
}

/**
 * @param {{ agent?: object, llm?: object, provider?: string, model?: string, reasoningEffort?: string, signal?: AbortSignal }} input
 * @returns {Promise<{ current: object|null, next: object, applied: boolean }>}
 */
export async function selectQueenModel({ agent, llm, provider, model, reasoningEffort, signal, isQueen = true } = {}) {
  if (isQueen !== true) throw new Error('hive_set_model 仅女王可用');
  if (agent === null || typeof agent !== 'object' || typeof agent.model?.select !== 'function') {
    throw new Error('hive_set_model requires the calling queen agent with model selection');
  }
  if (!agent.session || typeof agent.session !== 'object') throw new Error('hive_set_model requires the current session');
  const before = currentSelection(agent);
  if (before === null && (provider === undefined || model === undefined)) {
    throw new Error('hive_set_model needs provider and model when the current selection is unknown');
  }
  let nextProvider = provider ?? before?.provider;
  let nextModel = model ?? before?.model;
  if (provider !== undefined || model !== undefined) {
    if (typeof provider !== 'string' || provider.trim() === '' || typeof model !== 'string' || model.trim() === '') {
      throw new Error('hive_set_model changing the route requires both provider and model');
    }
    nextProvider = provider.trim();
    nextModel = model.trim();
  }
  let nextEffort = reasoningEffort ?? before?.reasoningEffort;
  if (typeof nextProvider !== 'string' || nextProvider === '' || typeof nextModel !== 'string' || nextModel === '') {
    throw new Error('hive_set_model has no effective provider/model');
  }
  if (llm === undefined || llm === null || typeof llm.resolveModelInfo !== 'function') {
    throw new Error('hive_set_model cannot validate the model without the llm service');
  }
  let info;
  try {
    info = await llm.resolveModelInfo(nextProvider, nextModel, signal);
  } catch (error) {
    throw new Error('hive_set_model: provider/model is not available: ' + String(error instanceof Error ? error.message : error));
  }
  const efforts = Array.isArray(info?.reasoning?.efforts)
    ? info.reasoning.efforts.map((effort) => effort?.id).filter((id) => typeof id === 'string')
    : [];
  if (nextEffort !== undefined && !efforts.includes(nextEffort)) {
    throw new Error('hive_set_model: reasoningEffort ' + JSON.stringify(nextEffort) + ' is not supported (supported: ' + (efforts.join(', ') || 'none') + ')');
  }
  const selection = {
    provider: nextProvider,
    model: nextModel,
    ...(nextEffort === undefined ? {} : { reasoningEffort: nextEffort }),
  };
  agent.model.select(selection);
  const after = currentSelection(agent) ?? selection;
  return {
    current: before,
    next: selection,
    applied: before?.provider === after.provider && before?.model === after.model && before?.reasoningEffort === after.reasoningEffort,
  };
}
