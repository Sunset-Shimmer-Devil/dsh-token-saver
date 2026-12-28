/**
 * Safe, bounded file collection for delegated workers.
 *
 * Only files under the session working directory are read unless the user
 * explicitly allows outside paths. Sensitive-looking files are refused by
 * default; binary and oversized files are never attached.
 */

import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_IGNORE_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  '.idea',
  '.vscode',
])

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env($|\.)/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^\.pypirc$/i,
  /^(auth|credentials)\.json$/i,
  /^\.credentials\.json$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^(secrets?|tokens?|passwords?|passwd)(\.|$)/i,
]

const SENSITIVE_EXTENSIONS = /\.(pem|key|p12|pfx|jks|keystore|mobileprovision|provisionprofile)$/i

export function isSensitiveName(name) {
  const base = path.basename(String(name))
  if (SENSITIVE_EXTENSIONS.test(base)) return true
  return SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(base))
}

function insideRoot(root, target) {
  const relative = path.relative(root, target)
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  )
}

function displayPath(root, target, allowOutsideRoot) {
  if (allowOutsideRoot && !insideRoot(root, target)) return target
  return path.relative(root, target) || '.'
}

function toError(message) {
  return new Error(message)
}

async function resolveReal(cwd, rawPath) {
  const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath)
  try {
    return await realpath(resolved)
  } catch {
    throw toError(`File or directory not found: ${rawPath}`)
  }
}

function normalizePathList(paths) {
  if (!Array.isArray(paths)) return []
  return paths
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * @param {{
 *   cwd: string,
 *   paths: string[],
 *   maxChars: number,
 *   maxFileChars?: number,
 *   maxFiles?: number,
 *   allowOutsideRoot?: boolean,
 *   allowSensitive?: boolean,
 *   ignoreDirs?: Set<string>,
 * }} options
 * @returns {Promise<{files: Array<{path: string, content: string, chars: number}>, totalChars: number, notes: string[]}>}
 */
export async function collectAttachments(options) {
  const {
    cwd,
    maxChars,
    maxFileChars = 120000,
    maxFiles = 200,
    allowOutsideRoot = false,
    allowSensitive = false,
  } = options
  const ignoreDirs = options.ignoreDirs instanceof Set ? options.ignoreDirs : DEFAULT_IGNORE_DIRS
  const paths = normalizePathList(options.paths)
  if (paths.length === 0) return { files: [], totalChars: 0, notes: [] }

  let root
  try {
    root = await realpath(cwd)
  } catch {
    throw toError(`Working directory not found: ${cwd}`)
  }

  const files = []
  const notes = []
  const seenFiles = new Set()
  let totalChars = 0
  let discovered = 0

  const note = (message) => {
    if (notes.length < 16 && !notes.includes(message)) notes.push(message)
  }

  const addFile = async (real, display, explicit) => {
    if (seenFiles.has(real)) return
    seenFiles.add(real)

    if (!allowSensitive && isSensitiveName(real)) {
      const message = `Refusing to attach sensitive-looking file: ${display}. Pass fewer files or set allowSensitiveFiles only if you are sure.`
      if (explicit) throw toError(message)
      note(`skipped sensitive-looking file: ${display}`)
      return
    }

    const info = await stat(real)
    if (info.size > Math.max(maxFileChars * 4, 4096)) {
      const message = `File is too large to attach: ${display} (${info.size} bytes, limit ${maxFileChars} chars).`
      if (explicit) throw toError(`${message} Pass a narrower file or use scope="workspace".`)
      note(`skipped oversized file: ${display}`)
      return
    }

    const buffer = await readFile(real)
    if (buffer.subarray(0, 8192).includes(0)) {
      const message = `Binary file is not supported for attached scope: ${display}.`
      if (explicit) throw toError(`${message} Use scope="workspace" with qoder/workbuddy for file-aware work.`)
      note(`skipped binary file: ${display}`)
      return
    }

    let content = buffer.toString('utf8')
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1)
    if (content.length > maxFileChars) {
      const message = `File is too large to attach: ${display} (${content.length} chars, limit ${maxFileChars}).`
      if (explicit) throw toError(`${message} Pass a narrower file or use scope="workspace".`)
      note(`skipped oversized text file: ${display}`)
      return
    }

    if (totalChars + content.length > maxChars) {
      throw toError(
        `Input is too large: attachments exceed the ${maxChars}-character budget at ${display}. ` +
          'Pass fewer or smaller files, or use scope="workspace" with qoder/workbuddy.',
      )
    }
    totalChars += content.length
    files.push({ path: display, content, chars: content.length })
  }

  const walkDirectory = async (directory, displayDirectory) => {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      throw toError(`Cannot read directory ${displayDirectory}: ${error.message}`)
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (discovered >= maxFiles) {
        throw toError(
          `Too many files under ${displayDirectory} (limit ${maxFiles}); pass narrower paths.`,
        )
      }
      const fullPath = path.join(directory, entry.name)
      const childDisplay = path.join(displayDirectory, entry.name)
      if (entry.isDirectory()) {
        if (ignoreDirs.has(entry.name)) continue
        await walkDirectory(fullPath, childDisplay)
      } else if (entry.isSymbolicLink()) {
        note(`skipped symlink: ${childDisplay}`)
      } else if (entry.isFile()) {
        discovered += 1
        await addFile(fullPath, childDisplay, false)
      }
    }
  }

  for (const rawPath of paths.slice(0, 100)) {
    const real = await resolveReal(root, rawPath)
    if (!allowOutsideRoot && !insideRoot(root, real)) {
      throw toError(
        `Path is outside the session working directory and is blocked: ${rawPath}. ` +
          'Set allowOutsideRoot only if the user explicitly asked to share that data.',
      )
    }
    const info = await stat(real)
    const display = displayPath(root, real, allowOutsideRoot)
    if (info.isDirectory()) {
      await walkDirectory(real, display)
    } else if (info.isFile()) {
      discovered += 1
      await addFile(real, display, true)
    } else {
      throw toError(`Unsupported path type: ${rawPath}`)
    }
  }

  return { files, totalChars, notes }
}

/**
 * Validate workspace-scope path hints without reading their contents.
 * @returns {Promise<string[]>}
 */
export async function validateHintPaths(options) {
  const { cwd, allowOutsideRoot = false, allowSensitive = false } = options
  const paths = normalizePathList(options.paths)
  if (paths.length === 0) return []

  let root
  try {
    root = await realpath(cwd)
  } catch {
    throw toError(`Working directory not found: ${cwd}`)
  }

  const hints = []
  for (const rawPath of paths.slice(0, 100)) {
    const real = await resolveReal(root, rawPath)
    if (!allowOutsideRoot && !insideRoot(root, real)) {
      throw toError(`Path is outside the session working directory and is blocked: ${rawPath}`)
    }
    const display = displayPath(root, real, allowOutsideRoot)
    if (!allowSensitive && isSensitiveName(real)) {
      throw toError(`Refusing to target a sensitive-looking file: ${display}`)
    }
    hints.push(display)
  }
  return hints
}
