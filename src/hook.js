import { recordAsk } from './agent-context.js'
import { decide } from './guard.js'
import { compactWithAgy, reviewWithAgy } from './reviewer.js'
import { userContext } from './user-context.js'

const chunks = []
const fileHook = process.argv.includes('--file')
const maxInput = fileHook ? 16 * 1024 * 1024 : 256 * 1024
let size = 0
let decision
try {
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > maxInput) throw new Error('Hook payload exceeds the limit')
    chunks.push(chunk)
  }
  const event = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (event.hookEventName === 'PostToolUse') {
    recordAsk(event)
    decision = {}
  } else {
    decision = await decide(event, reviewWithAgy, input => userContext(input, compactWithAgy))
  }
} catch {
  decision = process.argv.includes('--post') ? {} : fileHook ? { decision: 'allow' }
    : { decision: 'deny', reason: 'Approval Guard · 无法核实这次命令调用，请补齐上下文后重试。' }
}
process.stdout.write(JSON.stringify(decision) + '\n')
