/**
 * Prompt builders for delegated workers.
 *
 * Workers never see the main conversation. Everything they need must be in
 * the task, the attached material, or the workspace they are pointed at.
 */

function outputRule(json) {
  return json
    ? 'Output format: return only valid JSON (no Markdown fences, no prose).'
    : 'Output format: return only the requested result as concise plain text.'
}

function fileBlock(file) {
  return `--- FILE: ${file.path} (${file.chars} chars) ---\n${file.content}\n--- END FILE ---`
}

export function buildAttachedPrompt({ task, attachments, notes, json }) {
  const lines = [
    'You are a delegated worker for another AI agent. The main agent is not sending its conversation; work only from the TASK and MATERIAL below. Do not ask questions; answer as well as the material allows.',
    '',
    'TASK:',
    String(task).trim(),
    '',
    'MODE: Answer from the task and material only. Do not call tools or access the filesystem.',
    outputRule(json),
  ]

  const files = Array.isArray(attachments) ? attachments : []
  lines.push('', `MATERIAL (${files.length} file${files.length === 1 ? '' : 's'}):`)
  if (files.length === 0) lines.push('(no files attached)')
  else for (const file of files) lines.push(fileBlock(file))

  const cleanNotes = (Array.isArray(notes) ? notes : []).filter(Boolean)
  if (cleanNotes.length > 0) {
    lines.push('', 'PREPARATION NOTES (some files were not attached):', ...cleanNotes.map((note) => `- ${note}`))
    lines.push('Do not guess the contents of files that were skipped; mention the limitation if it matters.')
  }
  return lines.join('\n')
}

export function buildWorkspacePrompt({ task, hints, json }) {
  const cleanHints = (Array.isArray(hints) ? hints : []).filter(Boolean)
  const lines = [
    'You are a read-only research worker for another AI agent. Use only read-only tools (such as Read, Glob, Grep) in the current working directory. Never modify, create, delete, or execute anything. Never read .env, credential, key, token, or auth files. Do not ask questions.',
    '',
    'TASK:',
    String(task).trim(),
    '',
    'MODE: READ-ONLY workspace research. Explore the session working directory yourself as needed. Return the requested result only; include concise file references when they support the answer.',
    outputRule(json),
  ]
  if (cleanHints.length > 0) {
    lines.push('', 'FOCUS PATHS:', ...cleanHints.map((hint) => `- ${hint}`))
  }
  return lines.join('\n')
}

export function buildLocalSystemPrompt() {
  return 'You are a careful, concise worker for another AI agent. Follow the TASK exactly, use only the supplied material, and return only the requested result.'
}
