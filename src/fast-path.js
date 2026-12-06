import { lstatSync } from 'node:fs'
import { delimiter, isAbsolute, relative, resolve, sep } from 'node:path'
import { scopedPath, textFile } from './workspace.js'

const common = /^(?:pwd(?: -[LP])?|echo [A-Za-z0-9_.-]{1,80}|git (?:--version|rev-parse (?:HEAD|--show-toplevel|--is-inside-work-tree)|--no-pager branch --show-current))$/
const powershell = /^(?:Get-Location|Get-Date)$/i
const directory = /^(?:ls(?: -[1dhl]+)?|Get-ChildItem(?: -Name)?)(?: (?:-LiteralPath )?([A-Za-z0-9_.:/\\+-]+))?$/i
const read = /^(?:(?:cat|Get-Content)(?: -LiteralPath)?|(?:head|tail) -n [1-9]\d{0,2}|wc -[clmw]) ([A-Za-z0-9_.:/\\+-]+)$/i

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
  // Anchor both ends and exclude newlines, command substitutions, wildcards,
  // chained commands, shell redirection, and variable expansion.
  if (!/^[A-Za-z0-9_. :/+-]{1,512}$/.test(command) || /[\r\n]/.test(command)) return
  const program = command.split(' ')[0].toLowerCase()
  if (!trustedLookup(program, scope)) return
  if (common.test(command) || process.platform === 'win32' && powershell.test(command)) {
    return 'read-only metadata'
  }

  const directoryMatch = directory.exec(command)
  if (directoryMatch && (program === 'ls' || process.platform === 'win32')) {
    const target = directoryMatch[1] ?? '.'
    if (!target.startsWith('-') && scopedPath(scope.root, scope.cwd, target)?.info.isDirectory()) {
      return 'list workspace directory'
    }
  }

  const readMatch = read.exec(command)
  if (readMatch && (program !== 'get-content' || process.platform === 'win32')) {
    const target = readMatch[1]
    if (!target.startsWith('-') && textFile(scopedPath(scope.root, scope.cwd, target), 256 * 1024)) {
      return 'read workspace text file'
    }
  }
}
