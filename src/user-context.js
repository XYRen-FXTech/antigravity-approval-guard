import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import { directUser } from './user-authorization.js'
import { hasLikelySecret } from './workspace.js'

export const contextLimits = { maximum: 100 * 1024, retained: 25 * 1024, summary: 20 * 1024 }
const surfaces = ['antigravity', 'antigravity-cli', 'antigravity-ide']
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const bytes = value => Buffer.byteLength(JSON.stringify(value))
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const samePath = (a, b) => relative(a, b) === ''

function transcript(event, home) {
  if (!directUser(event) || !uuid.test(event.conversationId) || !Number.isSafeInteger(event.stepIdx)
    || typeof event.transcriptPath !== 'string') return
  for (const surface of surfaces) {
    const suffix = ['.gemini', surface, 'brain', event.conversationId, '.system_generated', 'logs', 'transcript.jsonl']
    const path = join(home, ...suffix)
    if (!samePath(event.transcriptPath, path)) continue
    if (samePath(realpathSync(path), join(realpathSync(home), ...suffix))) return path
  }
}

async function userMessages(event, path) {
  if (!statSync(path).isFile()) throw new Error('Transcript is not a regular file')
  const input = createReadStream(path)
  const lines = createInterface({ input, crlfDelay: Infinity })
  const records = new Map()
  let incomplete = false
  for await (const line of lines) {
    if (!line.includes('USER_EXPLICIT')) continue
    try {
      const entry = JSON.parse(line)
      if (entry.source !== 'USER_EXPLICIT' || entry.type !== 'USER_INPUT' || entry.status !== 'DONE'
        || !Number.isSafeInteger(entry.step_index) || entry.step_index < 0 || entry.step_index >= event.stepIdx) continue
      const text = entry.content
      if (typeof text !== 'string' || !text.trim() || entry.truncated_fields?.includes('content')
        || bytes(text) > contextLimits.maximum || hasLikelySecret(text)) {
        incomplete = true
        records.set(entry.step_index, null)
      } else {
        records.set(entry.step_index, text)
      }
    } catch {
      incomplete = true
    }
  }
  const messages = [...records].sort(([a], [b]) => a - b)
  const last = messages.at(-1)
  if (last?.[1]?.trim() === event.lastUserInput.trim()) last[1] = event.lastUserInput
  else messages.push([event.stepIdx, event.lastUserInput])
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
      || typeof saved.summary !== 'string' || bytes(saved.summary) > contextLimits.summary || hasLikelySecret(saved.summary)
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
  const latest = [[event.stepIdx, event.lastUserInput]]
  try {
    const path = transcript(event, home)
    if (!path) return compose('', latest, false)
    const { messages, incomplete } = await userMessages(event, path)
    const root = options.store ?? join(process.env.PLUGIN_DATA || join(home, '.gemini', 'approval-guard'), 'user-context')
    const file = join(root, hash(path) + '.json')
    const saved = checkpoint(file, messages)
    const through = saved?.through ?? 0
    const context = compose(saved?.summary, messages.slice(through), incomplete || through > 0)
    if (bytes(context) <= limits.maximum) return context

    const keep = Math.max(through, Math.min(messages.length - 1, suffixIndex(messages, limits.retained - limits.summary - 128)))
    const recent = messages.slice(keep)
    const maxSummary = Math.min(limits.summary, limits.retained - bytes(compose('', recent, true)) - 32)
    const fallback = compose('', recent, true)
    if (!compact) return fallback
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const release = acquire(file + '.lock')
    if (!release) return fallback
    try {
      // Another hook may have completed compaction between our read and lock acquisition.
      const updated = checkpoint(file, messages)
      if (updated && updated.through > through) {
        const result = compose(updated.summary, messages.slice(updated.through), true)
        if (bytes(result) <= limits.maximum) return result
      }
      let summary = ''
      if (maxSummary > 0 && keep > through) {
        const older = messages.slice(through, keep)
        const first = suffixIndex(older, limits.maximum - bytes(saved?.summary ?? '') - 256)
        try {
          const result = await compact({ previousSummary: saved?.summary || undefined,
            messages: older.slice(first).map(([, text]) => text), maxSummaryBytes: maxSummary,
            historyIncomplete: incomplete || first > 0 })
          if (typeof result === 'string' && result.trim() && bytes(result) <= maxSummary && !hasLikelySecret(result)) summary = result.trim()
        } catch {}
      }
      save(file, { through: keep, digest: hash(messages.slice(0, keep)), summary })
      return compose(summary, recent, true)
    } finally { release() }
  } catch {
    return compose('', latest, true)
  }
}
