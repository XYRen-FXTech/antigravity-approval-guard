import { matchFastPath } from './fast-path.js'
import { standaloneReadOnly } from './standalone.js'
import { hasLikelySecret, readEvidence, workspaceScope } from './workspace.js'

const knownArgs = new Set([
  'CommandLine', 'Cwd', 'WaitMsBeforeAsync', 'toolSummary', 'IsDaemon',
  'RunPersistent', 'RequestedTerminalID', 'NotificationTimeoutSeconds', 'BypassSandbox',
])
const ask = reason => ({ decision: 'force_ask', reason: 'Approval Guard · ' + reason })
const approve = reason => ({ decision: 'auto_approve', reason: 'Approval Guard · ' + reason })

function reviewerReason(verdict, fallback) {
  const reason = verdict?.reason
  if (typeof reason !== 'string' || !/\p{Script=Han}/u.test(reason) || hasLikelySecret(reason)) return fallback
  return reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 260) || fallback
}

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
    return ask('终端参数无法核实，请人工确认命令。')
  }
  const scope = workspaceScope(event)
  const standalone = event.workspacePaths === undefined
    || Array.isArray(event.workspacePaths) && event.workspacePaths.length === 0
  if (!scope && !standalone) return ask('当前工作目录无法核实为项目内的目录，请确认命令的工作路径。')
  const cwd = scope?.cwd ?? args.Cwd ?? event.cwd ?? null

  const needsManualApproval = Boolean(args.BypassSandbox || args.IsDaemon || args.RunPersistent
    || args.RequestedTerminalID || args.NotificationTimeoutSeconds)
  const fastPath = scope && !needsManualApproval && matchFastPath(args.CommandLine, scope)
  if (fastPath) return approve(fastPath + '.')

  if (typeof event.lastUserInput !== 'string' || !event.lastUserInput.trim()
    || Buffer.byteLength(event.lastUserInput) > 12_000
    || [event.lastUserInput, JSON.stringify(args), cwd, scope?.root].some(hasLikelySecret)) {
    return ask('授权上下文缺失、过长或可能含敏感信息，请人工确认。')
  }

  let evidence
  let verdict
  try {
    const { summary, files } = toolSummary(args.toolSummary)
    if (!scope && files.length) return ask('当前对话没有项目目录，无法核实附带的本地文件，请人工确认。')
    evidence = files.map(file => readEvidence(scope, file))
    verdict = await review({
      userRequest: event.lastUserInput,
      scope: standalone ? 'standalone' : 'workspace',
      workspace: scope?.root ?? null,
      cwd,
      command: args.CommandLine,
      toolArguments: { ...args, CommandLine: undefined, Cwd: undefined, toolSummary: undefined },
      agentSummary: summary,
      files: evidence.map(({ path, text }) => ({ path, text })),
    })
  } catch {
    return ask('未能核实审查结果或附带的文件证据，请人工确认。')
  }

  if (verdict?.decision === 'deny') {
    return { decision: 'deny', reason: 'Approval Guard · ' + reviewerReason(verdict, '独立审查模型判定这条命令不应执行。') }
  }
  // A delegated prompt is evidence, but it is not a direct user's authority.
  const directUser = typeof event.conversationId === 'string' && event.conversationId
    && event.conversationId === event.rootConversationId
  if (verdict?.decision === 'allow' && verdict.risk === 'low' && verdict.authorization === 'clear'
    && directUser && !needsManualApproval && evidence.every(file => file.unchanged())) {
    if (!scope && !standaloneReadOnly(args.CommandLine)) {
      return ask('当前对话没有项目目录，命令可能依赖本地文件或造成副作用，请人工确认。')
    }
    return approve('独立审查模型已放行。')
  }
  return ask(verdict?.decision === 'ask'
    ? reviewerReason(verdict, '独立审查模型建议人工确认，请核对操作范围和授权。')
    : '独立审查未能确认这条命令具备明确授权和可控风险，请人工确认。')
}
