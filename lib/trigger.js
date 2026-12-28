/**
 * Extra-high trigger matching.
 *
 * DSH model selections record `{ provider, model, reasoningEffort? }`.
 * Adapter defaults are represented by an omitted reasoningEffort; the special
 * effort name "default" matches that case. Use "*" to match every effort.
 */

function escapeRegex(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

function globToRegex(pattern) {
  const source = escapeRegex(pattern).replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${source}$`, 'i')
}

export function effortOf(selection) {
  const value = selection?.reasoningEffort
  if (typeof value !== 'string' || value.trim() === '') return 'default'
  return value.trim().toLowerCase().replace(/[\s_]+/g, '-')
}

export function modelMatches(model, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return true
  const value = String(model ?? '')
  return patterns.some((pattern) => {
    if (typeof pattern !== 'string' || pattern.trim() === '') return false
    return globToRegex(pattern.trim()).test(value)
  })
}

export function isActiveSelection(config, selection) {
  if (!config || config.enabled === false) return false
  if (!selection || typeof selection.model !== 'string') return false

  const efforts = Array.isArray(config.triggerEfforts)
    ? config.triggerEfforts.map((item) => String(item).trim().toLowerCase())
    : []
  const effort = effortOf(selection)
  if (!efforts.includes('*') && !efforts.includes(effort)) return false

  if (!modelMatches(selection.model, config.triggerModels)) return false
  return true
}

export function describeSelection(selection) {
  if (!selection || typeof selection.model !== 'string') return 'no model selection'
  return `model=${selection.model}, effort=${effortOf(selection)}`
}
