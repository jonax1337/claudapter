import { AGENT_PREFIX, GPT_AGENT_NAME, type Config, type FallbackRule } from './config.js';
import type { Model, Registry } from './models.js';

/** The ChatGPT models that get a sub-agent: only while ChatGPT is on, its account is usable and gptAgents is not off. */
export function gptAgentModels(registry: Registry, config: Config): Model[] {
  if (!config.chatgpt || !config.gptAgents) return [];
  return registry.list().filter(model => model.provider === 'chatgpt' && model.auth === 'authenticated' && GPT_AGENT_NAME.test(model.id));
}

/** Claude Code ends the frontmatter at the first '---' anywhere, escaped or not, so catalog text must not contain one. */
const withoutRule = (text: string) => text.replace(/-{3,}/g, '-');

/** Tells Claude when to delegate: usable on its own initiative and on request, like a general-purpose agent. */
function agentDescription(model: Model): string {
  const label = withoutRule(model.label);
  const name = label === model.id ? model.id : label + ' (' + model.id + ')';
  const summary = model.description && withoutRule(model.description).replace(/[.\s]+$/, '');
  return 'Independent GPT sub-agent running ' + name + (summary ? ': ' + summary : '') + '. Use it for implementation, research, review or a second opinion from a different model family, '
    + 'on your own initiative or when the user asks for GPT or this model. Runs on the user\'s ChatGPT subscription quota. '
    + 'It always runs on its own model: do not pass a model parameter when you call it.';
}

/** Plugin agent file for one model. No tools field, so the agent inherits every tool; the description is a JSON string, which YAML reads as is. */
export function gptAgentFile(model: Model): string {
  return '---\nname: ' + model.id + '\ndescription: ' + JSON.stringify(agentDescription(model)) + '\nmodel: ' + model.id + '\n---\n'
    + 'You are a capable general-purpose sub-agent running on ' + withoutRule(model.label) + '. Complete the task you were given in full and work within the permissions of this session. '
    + 'Report what you did with concrete evidence (commands run and their results, files changed) and say plainly what you did not verify.\n';
}

/** Scopes of enabled fallback rules that no GPT agent of this launch carries; such a rule never applies to them. */
export function unmatchedAgentScopes(rules: FallbackRule[], agents: Model[]): string[] {
  const scopes = rules.filter(rule => rule.enabled).flatMap(rule => rule.scopes).filter(scope => scope !== 'main' && !agents.some(model => model.id === scope));
  return [...new Set(scopes)];
}

export const gptAgentSummary = (model: Model) => ({name: AGENT_PREFIX + model.id, model: model.id, purpose: model.description ?? model.label});
