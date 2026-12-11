import { lstatSync } from 'node:fs'
import { delimiter, isAbsolute, relative, resolve, sep } from 'node:path'

const common = /^(?:pwd(?: -[LP])?|echo [A-Za-z0-9_.-]{1,80}|git (?:--version|rev-parse (?:HEAD|--show-toplevel|--is-inside-work-tree)|--no-pager branch --show-current))$/
const powershell = /^(?:Get-Location|Get-Date)$/i

function trustedLookup(program, { root, cwd }) {
  const pathEntries = (process.env.PATH ?? '').split(delimiter)
  if (pathEntries.some(raw => {
    const entry = raw.replace(/^"|"$/g, '')
    if (!isAbsolute(entry)) return true
    const fromRoot = relative(root, entry)
    return !isAbsolute(fromRoot) && fromRoot.split(sep)[0] !== '..'
  })) return false
  if (process.platform !== 'win32') return true
  try {
    return !['', '.exe', '.com', '.cmd', '.bat', '.ps1'].some(ext =>
      lstatSync(resolve(cwd, program + ext), { throwIfNoEntry: false }))
  } catch {
    return false
  }
}

export function matchFastPath(command, scope) {
  if (/[\r\n]/.test(command) || !(common.test(command) || process.platform === 'win32' && powershell.test(command))) return
  const program = command.split(' ')[0].toLowerCase()
  if (trustedLookup(program, scope)) return 'read-only metadata'
}
