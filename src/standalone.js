const metadata = /^(?:echo [A-Za-z0-9_.-]{1,80}|pwd(?: -[LP])?|Get-Date|Get-Location|git --version)$/i
const curlFlags = new Set(['--silent', '--show-error', '--fail', '--location', '--head', '--disable'])

export function standaloneReadOnly(command) {
  if (/[\r\n]/.test(command)) return false
  if (metadata.test(command)) return true
  // A standalone conversation has no trusted project for reading local files.
  // Limit automatic approval to complete literal reads without shell operators,
  // file operands, uploaded data, output files, or authentication arguments.
  if (!/^[A-Za-z0-9_. :/+-]+$/.test(command)) return false
  const [name, ...args] = command.trim().split(/ +/)
  if (!/^curl(?:\.exe)?$/i.test(name) || !args.length) return false
  const url = args.pop()
  if (!args.every(arg => /^-[qfsSLI]+$/.test(arg) || curlFlags.has(arg))) return false
  const host = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:\/[a-z0-9_./+-]*)?$/i.exec(url)?.[1]
  if (!host || !/\.[a-z]{2,}$/i.test(host)) return false
  return !/\.(?:local|localhost|localdomain|internal|intranet|home|lan|arpa|test|invalid|example|onion)$/i.test(host)
}
