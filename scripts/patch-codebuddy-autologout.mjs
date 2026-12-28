#!/usr/bin/env node
/**
 * Local workaround for CodeBuddy CLI 2.192.0's cross-site auth bug.
 *
 * Tencent's CLI 2.192.0 installs a global fetch interceptor that calls
 * authenticationManager.logout() on ANY 401 from the product endpoint.  With a
 * Chinese-site login (session domain www.codebuddy.cn) and endpoint
 * https://copilot.tencent.com, incidental 401s from /v3/config or the auth
 * heartbeat revoke the server session, causing the well-known repeated-401
 * logout loop (upstream issues #2439, #2445, #2447).
 *
 * This script makes that automatic logout opt-in: it stays disabled unless
 * CODEBUDDY_ENABLE_AUTH_AUTO_LOGOUT=1.  An explicitly expired/invalid session
 * will still fail requests; just run /login again.  Nothing else in the CLI is
 * changed.  Original bundles are backed up as <file>.orig.
 *
 * Usage:
 *   node scripts/patch-codebuddy-autologout.mjs [codebuddy-package-dir]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const defaultPackageDir = path.join(
  os.homedir(),
  '.local/share/dsh-token-saver/codebuddy/node_modules/@tencent-ai/codebuddy-code',
)
const packageDir = process.argv[2] || defaultPackageDir
const needle = 'if(this.shouldBypassLogout(eA))return eu;'
const replacement =
  'if(this.shouldBypassLogout(eA)||process.env.CODEBUDDY_ENABLE_AUTH_AUTO_LOGOUT!=="1")return eu;'

if (!fs.existsSync(packageDir)) {
  console.error(`CodeBuddy package directory not found: ${packageDir}`)
  process.exit(1)
}

let changed = 0
for (const relative of ['dist/codebuddy.js', 'dist/codebuddy-headless.js']) {
  const file = path.join(packageDir, relative)
  if (!fs.existsSync(file)) {
    console.warn(`skip (missing): ${relative}`)
    continue
  }
  const original = fs.readFileSync(file, 'utf8')
  if (original.includes(replacement)) {
    console.log(`already patched: ${relative}`)
    continue
  }
  if (!original.includes(needle)) {
    console.warn(`skip (patch site not found; CLI version changed?): ${relative}`)
    continue
  }
  const backup = `${file}.orig`
  if (!fs.existsSync(backup)) fs.copyFileSync(file, backup)
  fs.writeFileSync(file, original.replace(needle, replacement))
  changed += 1
  console.log(`patched: ${relative} (backup: ${backup})`)
}
console.log(`done; changed=${changed}. Restart any running CodeBuddy CLI/TUI.`)
console.log('Set CODEBUDDY_ENABLE_AUTH_AUTO_LOGOUT=1 to restore upstream auto-logout behavior.')
