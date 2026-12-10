import { createReadStream, realpathSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createInterface } from 'node:readline'

const surfaces = ['antigravity', 'antigravity-cli', 'antigravity-ide']
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export function conversationTranscript(home, surface, id) {
  if (!surfaces.includes(surface) || !uuid.test(id ?? '')) return
  const suffix = ['.gemini', surface, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl']
  const path = join(home, ...suffix)
  try {
    if (relative(realpathSync(path), join(realpathSync(home), ...suffix)) === '') return path
  } catch {}
}

export function transcriptLocation(event, home) {
  if (!uuid.test(event.conversationId ?? '') || !Number.isSafeInteger(event.stepIdx)
    || typeof event.transcriptPath !== 'string') return
  for (const surface of surfaces) {
    const path = conversationTranscript(home, surface, event.conversationId)
    if (path && relative(event.transcriptPath, path) === '') return { path, surface }
  }
}

export function transcriptPath(event, home) { return transcriptLocation(event, home)?.path }

export function timestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? value : null
}

export async function* transcriptEntries(path, before, candidate) {
  if (!statSync(path).isFile()) throw new Error('Transcript is not a regular file')
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  for await (const line of lines) {
    if (!candidate(line)) continue
    let entry
    try { entry = JSON.parse(line) } catch { yield null; continue }
    if (Number.isSafeInteger(entry?.step_index) && entry.step_index >= 0 && entry.step_index < before) yield entry
  }
}
