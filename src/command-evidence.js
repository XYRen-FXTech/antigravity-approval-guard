import { extname, isAbsolute } from 'node:path'
import { readTarget } from './workspace.js'

function words(command) {
  // Only literal words. Avoid shell substitutions, redirection, chaining,
  // globbing, variable expansion, escaping, and re-interpretation by a shell.
  if (/[\u0000-\u001f\u007f;&|<>$\x60%!*?[\]{}()]/u.test(command)) return
  if (process.platform !== 'win32' && command.includes('\\')) return
  const source = command.trim()
  const token = /'[^']+'|"[^"]+"|[^ "'^]+/y
  const result = []
  let position = 0
  while (position < source.length) {
    token.lastIndex = position
    const match = token.exec(source)
    if (!match || (token.lastIndex < source.length && source[token.lastIndex] !== ' ')) return
    const raw = match[0]
    const quoted = raw.startsWith('"') || raw.startsWith("'")
    if (quoted && !result.length) return
    result.push(quoted ? raw.slice(1, -1) : raw)
    position = token.lastIndex
    while (source[position] === ' ') position += 1
  }
  return result
}

const readVerbs = new Set(['cat', 'head', 'tail', 'wc', 'type', 'get-content'])

export function ordinaryRead(command, cwd) {
  const parsed = words(command)
  if (!parsed?.length) return
  const [raw, ...args] = parsed
  const verb = raw.toLowerCase()
  if (!readVerbs.has(verb)) return
  if (verb === 'get-content') {
    if (process.platform !== 'win32') return
    if (args[0]?.toLowerCase() === '-literalpath') args.shift()
    if (args.at(-1)?.toLowerCase() === '-raw') args.pop()
    if (args.at(-2)?.toLowerCase() === '-totalcount' && /^[1-9]\d{0,2}$/.test(args.at(-1))) args.splice(-2)
  } else if ((verb === 'head' || verb === 'tail') && args[0] === '-n' && /^[1-9]\d{0,2}$/.test(args[1])) {
    args.splice(0, 2)
  } else if (verb === 'wc' && /^-[clmw]+$/.test(args[0] ?? '')) {
    args.shift()
  }
  if (args[0] === '--' && verb !== 'get-content' && verb !== 'type') args.shift()
  if (!args.length || args.length > 8 || args.some(path => path.startsWith('-'))) return
  const files = args.map(path => readTarget(cwd, path))
  if (files.every(Boolean)) return files
}

const extensions = new Set(['.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd', '.py', '.mjs', '.cjs', '.js', '.ts', '.rb'])
const interpreters = /^(?:bash|sh|zsh|fish|python(?:3(?:\.\d+)?)?|py|node|bun|deno|ruby|tsx)(?:\.exe)?$/i

export function invokedScript(command) {
  const parsed = words(command)
  if (!parsed?.length) return
  const [name, first, second] = parsed
  let file
  if (interpreters.test(name) && first && !first.startsWith('-')) file = first
  else if (/^(?:powershell|pwsh)(?:\.exe)?$/i.test(name) && /^-file$/i.test(first)) file = second
  else if (/^cmd(?:\.exe)?$/i.test(name) && /^\/c$/i.test(first)) file = second
  else if (isAbsolute(name) || /^\.?[\\/]/.test(name)) file = name
  if (file && extensions.has(extname(file).toLowerCase())) return file
}
