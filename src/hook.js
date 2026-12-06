import { decide } from './guard.js'
import { reviewWithAgy } from './reviewer.js'

const chunks = []
let size = 0
let decision
try {
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 256 * 1024) throw new Error('Hook payload exceeds the limit')
    chunks.push(chunk)
  }
  const event = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  decision = await decide(event, reviewWithAgy)
} catch {
  decision = { decision: 'force_ask', reason: 'Approval Guard: the hook could not verify this request.' }
}
process.stdout.write(JSON.stringify(decision) + '\n')
