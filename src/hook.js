import { recordAsk } from './agent-context.js'
import { decide } from './guard.js'
import { compactWithAgy, reviewWithAgy } from './reviewer.js'
import { approvalStore } from './user-authorization.js'
import { userContext } from './user-context.js'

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
  const approvals = approvalStore()
  if (event.hookEventName === 'PostToolUse') {
    recordAsk(event)
    approvals.record(event)
    decision = {}
  } else {
    decision = await decide(event, reviewWithAgy, approvals, input => userContext(input, compactWithAgy))
  }
} catch {
  decision = process.argv.includes('--post') ? {}
    : { decision: 'deny', reason: 'Approval Guard · 无法核实这次命令调用，请补齐上下文后重试。' }
}
process.stdout.write(JSON.stringify(decision) + '\n')
