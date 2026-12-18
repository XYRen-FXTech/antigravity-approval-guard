import { createReadStream, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const surfaces = ['antigravity', 'antigravity-cli', 'antigravity-ide']
const logs = ['transcript_full.jsonl', 'transcript.jsonl']
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

function localHint(value, home) {
  if (typeof value !== 'string') return
  if (/^~[\\/]/.test(value)) return join(home, value.slice(2))
  if (/^file:/i.test(value)) {
    try { return fileURLToPath(value) } catch { return }
  }
  if (isAbsolute(value)) return value
}

export function conversationTranscript(home, surface, id, hint) {
  if (!surfaces.includes(surface) || typeof id !== 'string' || !uuid.test(id)) return
  const suffix = ['.gemini', surface, 'brain', id, '.system_generated', 'logs']
  const directory = join(home, ...suffix)
  const filenames = hint ? logs.filter(name => relative(hint, join(directory, name)) === '') : logs
  for (const name of filenames) {
    const path = join(directory, name)
    try {
      if (relative(realpathSync(path), join(realpathSync(home), ...suffix, name)) === ''
        && statSync(path).isFile()) return path
    } catch {}
  }
}

export function transcriptLocation(event, home) {
  const { conversationId, stepIdx, transcriptPath, artifactDirectoryPath } = event
  if (typeof conversationId !== 'string' || !uuid.test(conversationId) || !Number.isSafeInteger(stepIdx) || stepIdx < 0) return
  const hint = localHint(transcriptPath, home)
  const artifact = localHint(artifactDirectoryPath, home)
  if (transcriptPath && !hint || !hint && artifactDirectoryPath && !artifact) return
  let found
  for (const surface of surfaces) {
    if (!hint && artifact && relative(artifact, join(home, '.gemini', surface, 'brain', conversationId)) !== '') continue
    const path = conversationTranscript(home, surface, conversationId, hint)
    if (!path) continue
    // Without a host hint, only an unambiguous conversation can supply history.
    if (found) return
    found = { path, surface }
  }
  return found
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
