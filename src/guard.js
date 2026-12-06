import { matchFastPath } from './fast-path.js'
import { hasLikelySecret, readEvidence, workspaceScope } from './workspace.js'

const knownArgs = new Set([
  'CommandLine', 'Cwd', 'WaitMsBeforeAsync', 'toolSummary', 'IsDaemon',
  'RunPersistent', 'RequestedTerminalID', 'NotificationTimeoutSeconds', 'BypassSandbox',
])
const ask = reason => ({ decision: 'force_ask', reason: 'Approval Guard: ' + reason })
const approve = reason => ({ decision: 'auto_approve', reason: 'Approval Guard: ' + reason })

function toolSummary(value) {
  if (value === undefined) return { summary: '', files: [] }
  if (typeof value !== 'string' || Buffer.byteLength(value) > 2048) throw new Error('Invalid tool summary')
  const marker = ' | ApprovalGuardFiles: '
  const index = value.indexOf(marker)
  if (index < 0) return { summary: value, files: [] }
  const files = JSON.parse(value.slice(index + marker.length))
  if (!Array.isArray(files) || files.length > 4
    || files.some(file => typeof file !== 'string' || !file.trim() || file.length > 260)) {
    throw new Error('Invalid evidence list')
  }
  return { summary: value.slice(0, index), files: [...new Set(files)] }
}

export async function decide(event, review) {
  if (event?.hookEventName !== 'PreToolUse' || event.toolCall?.name !== 'run_command') {
    return { decision: 'allow' }
  }
  const args = event.toolCall.args
  if (!args || Array.isArray(args) || typeof args !== 'object'
    || !Object.keys(args).every(key => knownArgs.has(key)) || typeof args.CommandLine !== 'string'
    || !args.CommandLine.trim() || Buffer.byteLength(args.CommandLine) > 12_000) {
    return ask('Unsupported terminal arguments. Review the command manually.')
  }
  const scope = workspaceScope(event)
  if (!scope) return ask('The working directory could not be verified inside a workspace.')

  const needsManualApproval = Boolean(args.BypassSandbox || args.IsDaemon || args.RunPersistent
    || args.RequestedTerminalID || args.NotificationTimeoutSeconds)
  const fastPath = !needsManualApproval && matchFastPath(args.CommandLine, scope)
  if (fastPath) return approve(fastPath + '.')

  if (typeof event.lastUserInput !== 'string' || !event.lastUserInput.trim()
    || Buffer.byteLength(event.lastUserInput) > 12_000
    || [event.lastUserInput, JSON.stringify(args), scope.cwd, scope.root].some(hasLikelySecret)) {
    return ask('The request was withheld because its context was missing, oversized, or potentially sensitive.')
  }

  let evidence
  let verdict
  try {
    const { summary, files } = toolSummary(args.toolSummary)
    evidence = files.map(file => readEvidence(scope, file))
    verdict = await review({
      userRequest: event.lastUserInput,
      workspace: scope.root,
      cwd: scope.cwd,
      command: args.CommandLine,
      toolArguments: { ...args, CommandLine: undefined, Cwd: undefined, toolSummary: undefined },
      agentSummary: summary,
      files: evidence.map(({ path, text }) => ({ path, text })),
    })
  } catch {
    return ask('The review or requested file evidence could not be verified.')
  }

  if (verdict?.decision === 'deny') return { decision: 'deny', reason: 'Approval Guard: the independent reviewer blocked this command.' }
  // A delegated prompt is evidence, but it is not a direct user's authority.
  const directUser = typeof event.conversationId === 'string' && event.conversationId
    && event.conversationId === event.rootConversationId
  if (verdict?.decision === 'allow' && verdict.risk === 'low' && verdict.authorization === 'clear'
    && directUser && !needsManualApproval && evidence.every(file => file.unchanged())) {
    return approve('the independent reviewer approved this command.')
  }
  return ask('The independent review did not establish sufficient authority for automatic execution.')
}
