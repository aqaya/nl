// Only generation controls verified for the selected model. Unknown/custom IDs
// get a token budget but no model-specific switches.
export const miniMaxBudget = 131072;
const budgets = [2048, 4096, 8192, 16384, 32768, 65536, miniMaxBudget];
export function miniDefaults(model) {
  const options = {max_tokens:miniMaxBudget};
  if (model === 'MiniMax-M3') options.thinking = 'adaptive';
  if (model === 'MiniMax-M3.1-Flash') options.effort = 'low';
  if (model === 'MiniMax-M4') options.effort = 'max';
  return options;
}
export function validMiniOptions(model, options) {
  const fields = Object.keys(miniDefaults(model));
  return options !== null && typeof options === 'object' && !Array.isArray(options) &&
    Object.keys(options).length === fields.length && fields.every(k => Object.hasOwn(options,k)) &&
    budgets.includes(options.max_tokens) && (!fields.includes('thinking') || ['adaptive','disabled'].includes(options.thinking)) &&
    (!fields.includes('effort') || ['low','medium','high','xhigh','max'].includes(options.effort));
}
