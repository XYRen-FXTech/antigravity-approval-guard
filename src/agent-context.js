import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { timestamp, transcriptEntries, transcriptPath } from './transcript.js'
import { directUser } from './user-authorization.js'
import { hasLikelySecret } from './workspace.js'

export const agentLimits = { maximum: 120 * 1024, retained: 50 * 1024 }
const bytes = value => Buffer.byteLength(JSON.stringify(value))
const metadataKeys = new Set(['path', 'paths', 'cwd', 'startline', 'endline', 'workspace', 'directory', 'directories', 'action', 'url', 'uri', 'query'])

function askDirectory(event, home, store) {
  const key = createHash('sha256').update(event.conversationId).digest('hex')
  return join(store ?? process.env.PLUGIN_DATA ?? join(home, '.gemini', 'approval-guard'), 'ask-history', key)
}

function askEntry(step, time, questions, result, source) {
  if (result == null || typeof result === 'string' && !result.trim()) return
  const entry = { step, timestamp: time, tool: 'ask_question', status: 'done', source, questions, result }
  if (bytes(entry) <= agentLimits.maximum && !hasLikelySecret(JSON.stringify(entry))) return entry
}

export function recordAsk(event, options = {}) {
  if (!directUser(event) || event.hookEventName !== 'PostToolUse' || event.toolCall?.name !== 'ask_question'
    || !Number.isSafeInteger(event.stepIdx) || event.stepIdx < 0 || ![undefined, '', false].includes(event.error)) return
  const entry = askEntry(event.stepIdx, new Date().toISOString(), event.toolCall.args?.questions, event.result, 'native')
  if (!entry) return
  try {
    const path = askDirectory(event, options.home ?? homedir(), options.store)
    mkdirSync(path, { recursive: true, mode: 0o700 })
    writeFileSync(join(path, `${event.stepIdx}.json`), JSON.stringify(entry), { flag: 'wx', mode: 0o600 })
  } catch {}
}

function nativeAsks(event, home, store) {
  const entries = new Map()
  try {
    const path = askDirectory(event, home, store)
    for (const file of readdirSync(path)) {
      const step = Number.parseInt(file, 10)
      if (!/^\d+\.json$/.test(file) || step >= event.stepIdx) continue
      try {
        const value = JSON.parse(readFileSync(join(path, file), 'utf8'))
        const time = timestamp(value.timestamp)
        if (value.source !== 'native' || value.step !== step || !time) continue
        const entry = askEntry(step, time, value.questions, value.result, 'native')
        if (entry) entries.set(entry.step, entry)
      } catch {}
    }
  } catch {}
  return entries
}

function shortValue(value) {
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string' && value.length <= 384 && !hasLikelySecret(value)) return value
  if (Array.isArray(value)) return value.slice(0, 8).map(item => Array.isArray(item) ? undefined : shortValue(item)).filter(item => item !== undefined)
}

function fileAccessReason(focus) {
  const prefix = 'ApprovalGuardReason: '
  if (typeof focus !== 'string') return
  try {
    const text = focus.startsWith('"') ? JSON.parse(focus) : focus
    if (typeof text === 'string' && text.startsWith(prefix)) return shortValue(text.slice(prefix.length).trim())
  } catch {}
}

function toolMetadata({ name, args }) {
  const selected = Object.entries(args ?? {}).filter(([name]) => metadataKeys.has(name.toLowerCase()))
    .map(([name, value]) => [name, shortValue(value)]).filter(([, value]) => value !== undefined)
  const reason = name === 'update_focus' && fileAccessReason(args?.focus)
  if (reason) selected.push(['fileAccessReason', reason])
  return Object.fromEntries(selected)
}

const statuses = new Map([['DONE', 'done'], ['ERROR', 'failed'], ['CANCELED', 'cancelled'], ['CANCELLED', 'cancelled']])

function finishBatch(batch, results, asks, emit) {
  if (!batch) return
  const calls = Array.isArray(batch.tool_calls) ? batch.tool_calls : []
  const state = results.length && results.every(result => result.status === results[0].status) && results.length === calls.length
    ? statuses.get(results[0].status) : undefined
  for (const call of calls) {
    if (typeof call?.name !== 'string' || !/^[a-z0-9_-]{1,96}$/i.test(call.name)) continue
    if (call.name === 'ask_question') {
      const result = calls.length === 1 && results.length === 1 ? results[0] : undefined
      if (result?.status === 'DONE' && !result.truncated_fields?.includes('content') && !asks.has(result.step_index)) {
        const entry = askEntry(result.step_index, timestamp(result.created_at), call.args?.questions, result.content, 'transcript')
        if (entry) emit(entry)
      }
      continue
    }
    emit({ step: batch.step_index, timestamp: timestamp(batch.created_at), tool: call.name,
      parameters: toolMetadata(call), status: state ?? 'unknown' })
  }
}

export async function agentHistory(event, options = {}) {
  if (!Number.isSafeInteger(event.stepIdx)) return []
  const home = options.home ?? homedir()
  const limits = options.limits ?? agentLimits
  const asks = directUser(event) ? nativeAsks(event, home, options.store) : new Map()
  const entries = [...asks.values()]
  try {
    const path = transcriptPath(event, home)
    let batch
    let results = []
    if (path) for await (const entry of transcriptEntries(path, event.stepIdx, line => /PLANNER_RESPONSE|GENERIC|USER_INPUT|CHECKPOINT/.test(line))) {
      if (!entry) continue
      if (entry.type === 'GENERIC' && entry.source === 'MODEL') {
        if (batch) {
          const singleQuestion = batch.tool_calls?.length === 1 && batch.tool_calls[0]?.name === 'ask_question'
          results.push(singleQuestion ? entry : { status: entry.status })
        }
        continue
      }
      finishBatch(batch, results, asks, item => entries.push(item))
      batch = entry.type === 'PLANNER_RESPONSE' && entry.source === 'MODEL' ? entry : undefined
      results = []
      if (batch && typeof batch.content === 'string' && batch.content.trim()
        && !batch.truncated_fields?.includes('content') && !hasLikelySecret(batch.content)) {
        entries.push({ step: batch.step_index, timestamp: timestamp(batch.created_at), summary: batch.content })
      }
    }
    finishBatch(batch, results, asks, item => entries.push(item))
  } catch {}

  const recent = []
  let size = 2 // JSON array brackets
  for (const { step, ...entry } of entries.sort((a, b) => a.step - b.step)) {
    const length = bytes(entry) + 1
    if (length + 2 > limits.maximum) continue
    recent.push({ entry, length })
    size += length
    if (size > limits.maximum) {
      while (size > limits.retained) size -= recent.shift().length
    }
  }
  return recent.map(({ entry }) => entry)
}

export function rootAnswers(event, attemptedAt, home = homedir()) {
  if (!directUser(event)) return []
  // A native answer can be recorded before the root transcript flushes its result.
  const answers = [...nativeAsks({ ...event, stepIdx: Infinity }, home).values()]
    .filter(entry => Date.parse(entry.timestamp) <= Date.parse(attemptedAt)).sort((a, b) => a.step - b.step)
  let size = 2
  const recent = []
  for (const { step, ...entry } of answers.reverse()) {
    size += bytes(entry) + 1
    if (size > agentLimits.retained) break
    recent.unshift(entry)
  }
  return recent
}
