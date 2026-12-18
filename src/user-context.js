import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { timestamp, transcriptEntries, transcriptPath } from './transcript.js'
import { directUser } from './user-authorization.js'
import { hasLikelySecret } from './workspace.js'

export const contextLimits = { maximum: 100 * 1024, trigger: 48 * 1024, summary: 10 * 1024 }
const bytes = value => Buffer.byteLength(JSON.stringify(value))
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function originalText(text) {
  return typeof text === 'string' && text.trim() && bytes(text) <= contextLimits.maximum - 128 && !hasLikelySecret(text) ? text : null
}

function latestUserMessage(event) {
  if (typeof event.lastUserInput !== 'string' || !event.lastUserInput.trim()) return []
  return [[event.stepIdx, { timestamp: null, text: originalText(event.lastUserInput) }]]
}

function requestText(content) {
  if (typeof content !== 'string') return
  // The transcript wraps the prompt, while lastUserInput contains only its text.
  const end = content.lastIndexOf('</USER_REQUEST>')
  if (content.startsWith('<USER_REQUEST>') && end >= 0) {
    const after = content.slice(end + '</USER_REQUEST>'.length).trimStart()
    if (!after || after.startsWith('<ADDITIONAL_METADATA>')) return content.slice('<USER_REQUEST>'.length, end).trim()
  }
  return content
}

async function userMessages(event, path) {
  const records = new Map()
  let incomplete = false
  for await (const entry of transcriptEntries(path, event.stepIdx, line => line.includes('USER_EXPLICIT'))) {
    if (!entry) { incomplete = true; continue }
    if (entry.source !== 'USER_EXPLICIT' || entry.type !== 'USER_INPUT' || entry.status !== 'DONE') continue
    const text = entry.truncated_fields?.includes('content') ? null : originalText(requestText(entry.content))
    if (text === null) incomplete = true
    records.set(entry.step_index, { timestamp: timestamp(entry.created_at), text })
  }
  if (!records.size && event.stepIdx > 0) incomplete = true
  const messages = [...records].sort(([a], [b]) => a - b)
  const last = messages.at(-1)
  const [latest] = latestUserMessage(event)
  if (latest) {
    const text = latest[1].text
    if (text === null) incomplete = true
    if (text !== null && last?.[1].text?.trim() === text.trim()) last[1].text = text
    else messages.push(latest)
  }
  return { messages, incomplete }
}

function compose(summary, records, incomplete) {
  return { summary: summary || undefined, messages: records.map(([, text]) => text), historyIncomplete: incomplete || undefined }
}

function suffixIndex(records, budget) {
  let index = records.length
  let total = 0
  while (index && (total += bytes(records[index - 1][1]) + 1) <= budget) index -= 1
  return index
}

function checkpoint(file, messages) {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (!Number.isInteger(saved.through) || saved.through < 0 || saved.through >= messages.length
      || typeof saved.summary !== 'string' || Buffer.byteLength(saved.summary) > contextLimits.summary || hasLikelySecret(saved.summary)
      || saved.digest !== hash(messages.slice(0, saved.through))) return
    return saved
  } catch { return undefined }
}

function acquire(file) {
  try {
    // A killed hook may leave the lock behind. Reviews finish well inside this window.
    if (Date.now() - statSync(file).mtimeMs > 120_000) unlinkSync(file)
  } catch {}
  try {
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
    return () => { try { unlinkSync(file) } catch {} }
  } catch { return undefined }
}

function save(file, value) {
  const next = file + '.' + randomBytes(8).toString('hex') + '.tmp'
  try {
    writeFileSync(next, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    renameSync(next, file)
  } finally {
    try { unlinkSync(next) } catch {}
  }
}

export async function userContext(event, compact, options = {}) {
  const home = options.home ?? homedir()
  const limits = options.limits ?? contextLimits
  const fallbackLatest = latestUserMessage(event)
  const fallbackIncomplete = fallbackLatest.some(([, entry]) => entry.text === null)
  if (!directUser(event)) return compose('', fallbackLatest, fallbackIncomplete)
  try {
    const path = transcriptPath(event, home)
    if (!path) return compose('', fallbackLatest, true)
    const { messages, incomplete } = await userMessages(event, path)
    const root = options.store ?? join(process.env.PLUGIN_DATA || join(home, '.gemini', 'approval-guard'), 'user-context')
    const file = join(root, hash(path) + '.json')
    const saved = checkpoint(file, messages)
    const through = saved?.through ?? 0
    const context = compose(saved?.summary, messages.slice(through), incomplete || through > 0)
    const keep = messages.length - 1
    const recent = messages.slice(keep)
    const fallback = compose('', recent, true)
    const latestBytes = bytes(fallback) + 32
    const maximum = Math.min(limits.maximum, Math.max(limits.trigger ?? limits.maximum, latestBytes + limits.summary))
    if (bytes(context) <= maximum) return context

    const maxSummary = Math.min(limits.summary, maximum - latestBytes)
    if (!compact) return fallback
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const release = acquire(file + '.lock')
    if (!release) return fallback
    try {
      // Another hook may have completed compaction between our read and lock acquisition.
      const updated = checkpoint(file, messages)
      if (updated && updated.through > through) {
        const result = compose(updated.summary, messages.slice(updated.through), true)
        if (bytes(result) <= maximum) return result
      }
      let summary = ''
      if (maxSummary > 0 && keep > through) {
        const older = messages.slice(through, keep)
        const first = suffixIndex(older, maximum - bytes(saved?.summary ?? '') - 256)
        try {
          const result = await compact({ previousSummary: saved?.summary || undefined,
            messages: older.slice(first).map(([, entry]) => entry.text), maxSummaryBytes: maxSummary,
            historyIncomplete: incomplete || first > 0 })
          const candidate = typeof result === 'string' ? result.trim() : ''
          if (candidate && Buffer.byteLength(candidate) <= maxSummary && !hasLikelySecret(candidate)
            && bytes(compose(candidate, recent, true)) <= maximum) summary = candidate
        } catch {}
      }
      save(file, { through: keep, digest: hash(messages.slice(0, keep)), summary })
      return compose(summary, recent, true)
    } finally { release() }
  } catch {
    return compose('', fallbackLatest, true)
  }
}
