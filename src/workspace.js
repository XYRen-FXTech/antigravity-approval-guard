import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path'

const deviceName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i

export function hasLikelySecret(text) {
  return /-----BEGIN [^-]*PRIVATE KEY|https?:\/\/[^\/\s"'<>@]+@|\bauthorization\s*[:=]\s*["']?basic\s+\S+|\b(?:bearer\s+[\w.~+/=-]{12,}|(?:api[_-]?key|access[_-]?token|password|passwd|client[_-]?secret|private[_-]?key)["']?\s*[:=]\s*["']?\S+|(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[A-Za-z0-9_-]{16,})|--(?:password|token|api-key)(?:\s|=)\S/i.test(text)
}

function localPath(value) {
  if (typeof value !== 'string' || !value || /[\u0000-\u001f*?"<>|]/u.test(value)) return false
  const remainder = sep === '\\' && /^[A-Za-z]:[\\/]/.test(value) ? value.slice(2) : value
  return !remainder.includes(':') && !/^[\\/]{2}/.test(remainder)
    && (sep === '\\' || !remainder.includes('\\'))
}

function safeParts(parts) {
  return parts.every(part => part !== '..' && (sep !== '\\' || !/[. ]$/.test(part) && !deviceName.test(part)))
}

function scopedPath(root, base, requested) {
  if (!localPath(root) || !localPath(requested)) return
  const operand = requested.replace(/^[A-Za-z]:[\\/]/, '')
  if (!safeParts(operand.split(/[\\/]/).filter(part => part && part !== '.'))) return
  const path = resolve(base, requested)
  const segments = relative(root, path).split(sep).filter(Boolean)
  if (!isAbsolute(root) || isAbsolute(relative(root, path)) || !safeParts(segments)) return
  try {
    if (relative(root, realpathSync(root)) !== '') return
    let current = root
    let info = lstatSync(current)
    if (!info.isDirectory() || info.isSymbolicLink()) return
    for (const part of segments) {
      if (!info.isDirectory()) return
      current = resolve(current, part)
      info = lstatSync(current)
      if (info.isSymbolicLink()) return
    }
    if (relative(path, realpathSync(path)) !== '') return
    return { path, info }
  } catch {
    return undefined
  }
}

export function workspaceScope(event) {
  const cwd = event.toolCall.args.Cwd ?? event.cwd
  if (!localPath(cwd) || !isAbsolute(cwd) || !Array.isArray(event.workspacePaths)) return
  for (const raw of event.workspacePaths) {
    if (!localPath(raw) || !isAbsolute(raw)) continue
    const root = resolve(raw)
    const remainder = relative(root, resolve(cwd))
    if (isAbsolute(remainder) || remainder.split(sep)[0] === '..') continue
    const directory = scopedPath(root, root, remainder || '.')
    if (directory?.info.isDirectory()) return { root, cwd: directory.path }
  }
}

function localFileEntry(cwd, requested) {
  if (!localPath(requested)) return
  try {
    let base = cwd
    if (isAbsolute(requested)) {
      base = parse(requested).root
      if (sep === '\\' && !/^[A-Za-z]:[\\/]$/.test(base)) return
    }
    if (!localPath(base) || !isAbsolute(base) || relative(base, realpathSync(base)) !== '') return
    // Leading ../ can name a sibling directory. Reject embedded parent
    // traversals so lexical resolution cannot hide a symlink in the prefix.
    const parts = requested.replace(/^[A-Za-z]:[\\/]/, '').split(/[\\/]/).filter(part => part && part !== '.')
    while (!isAbsolute(requested) && parts[0] === '..') parts.shift()
    if (parts.includes('..')) return
    const path = resolve(base, requested)
    const root = parse(path).root
    return scopedPath(root, root, path)
  } catch {
    return undefined
  }
}

function sameFile(a, b) {
  return ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => a[key] === b[key])
}

export function fileToolPath(value) {
  if (!localPath(value) || !isAbsolute(value)) return
  const root = parse(value).root
  if (sep === '\\' && !/^[A-Za-z]:[\\/]$/.test(root)) return
  const parts = value.slice(root.length).split(/[\\/]/).filter(Boolean)
  if (!safeParts(parts.filter(part => part !== '.'))) return
  return resolve(value)
}

function fileSnapshot(path, canCreate) {
  try {
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (file) {
      if (file.isFile() && file.nlink === 1 && relative(path, realpathSync(path)) === '') return { path, file }
      return
    }
    if (!canCreate) return
    let parent = dirname(path)
    let dir = lstatSync(parent, { throwIfNoEntry: false })
    while (!dir && dirname(parent) !== parent) {
      parent = dirname(parent)
      dir = lstatSync(parent, { throwIfNoEntry: false })
    }
    if (dir?.isDirectory() && relative(parent, realpathSync(parent)) === '') return { path: parent, dir }
  } catch {}
}

export function fileToolTarget(path, canCreate) {
  const before = fileSnapshot(path, canCreate)
  if (!before) return
  return {
    exists: Boolean(before.file),
    unchanged() {
      const after = fileSnapshot(path, canCreate)
      if (!after || relative(before.path, after.path) !== '') return false
      if (before.file && after.file) return sameFile(before.file, after.file)
      return before.dir && after.dir && before.dir.dev === after.dir.dev && before.dir.ino === after.dir.ino
    },
  }
}

export class EvidenceSizeError extends Error {}

export function readEvidence(cwd, requested, remainingBytes) {
  const entry = localFileEntry(cwd, requested)
  if (!entry?.info.isFile() || entry.info.nlink !== 1 || hasLikelySecret(requested)) throw new Error('Unsupported evidence file')
  const { path, info } = entry
  if (info.size > remainingBytes) throw new EvidenceSizeError('Attached files exceed the evidence budget')
  const file = openSync(path, 'r')
  try {
    if (!sameFile(info, fstatSync(file)) || !sameFile(info, lstatSync(path))) throw new Error('Evidence changed')
    const bytes = Buffer.alloc(info.size + 1)
    const read = readSync(file, bytes, 0, bytes.length, 0)
    if (read !== info.size || !sameFile(info, fstatSync(file))) throw new Error('Evidence changed')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, read))
    if (text.includes('\0') || hasLikelySecret(text)) throw new Error('Unsupported evidence contents')
    return {
      path,
      text,
      size: read,
      unchanged() {
        try {
          const current = localFileEntry(cwd, requested)
          return current?.path === path && sameFile(info, current.info)
        } catch {
          return false
        }
      },
    }
  } finally {
    closeSync(file)
  }
}
