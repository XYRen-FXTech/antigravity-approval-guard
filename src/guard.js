import { relative, resolve } from 'node:path'
import { agentHistory } from './agent-context.js'
import { invokedScript, ordinaryRead } from './command-evidence.js'
import { resolveDelegation } from './delegation.js'
import { matchFastPath } from './fast-path.js'
import { standaloneReadOnly } from './standalone.js'
import { directUser } from './user-authorization.js'
import { contextLimits, userContext } from './user-context.js'
import { hasLikelySecret, readEvidence, workspaceScope } from './workspace.js'

const knownArgs = new Set([
  'CommandLine', 'Cwd', 'WaitMsBeforeAsync', 'toolSummary', 'IsDaemon',
  'RunPersistent', 'RequestedTerminalID', 'NotificationTimeoutSeconds', 'BypassSandbox',
])
const reject = reason => ({ decision: 'deny', reason: 'Approval Guard · ' + reason })
const approve = reason => ({ decision: 'auto_approve', reason: 'Approval Guard · ' + reason })

function reviewerReason(verdict, fallback) {
  const reason = verdict?.reason
  if (typeof reason !== 'string' || !/\p{Script=Han}/u.test(reason) || hasLikelySecret(reason)) return fallback
  return reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 260) || fallback
}

function toolSummary(value) {
  if (value === undefined) return { summary: '', files: [] }
  if (typeof value !== 'string' || Buffer.byteLength(value) > 2048) throw new Error('Invalid tool summary')
  // Older turns may still send the obsolete receipt suffix.
  const authorizationMarker = ' | ApprovalGuardAuthorization: '
  const approvalIndex = value.lastIndexOf(authorizationMarker)
  if (approvalIndex >= 0) value = value.slice(0, approvalIndex)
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

export async function decide(event, review, loadContext = userContext, loadHistory = agentHistory, loadDelegation = resolveDelegation) {
  if (event?.hookEventName !== 'PreToolUse' || event.toolCall?.name !== 'run_command') {
    return { decision: 'allow' }
  }
  const attemptedAt = new Date().toISOString()
  const args = event.toolCall.args
  if (!args || Array.isArray(args) || typeof args !== 'object'
    || !Object.keys(args).every(key => knownArgs.has(key)) || typeof args.CommandLine !== 'string'
    || !args.CommandLine.trim() || Buffer.byteLength(args.CommandLine) > 12_000) {
    return reject('终端参数无法核实，请核对后重新提交。')
  }
  const scope = workspaceScope(event)
  const standalone = event.workspacePaths === undefined
    || Array.isArray(event.workspacePaths) && event.workspacePaths.length === 0
  const cwd = scope?.cwd ?? args.Cwd ?? event.cwd ?? null

  const requiresNativePermission = Boolean(args.BypassSandbox || args.IsDaemon || args.RunPersistent
    || args.RequestedTerminalID || args.NotificationTimeoutSeconds)
  const fastPath = scope && !requiresNativePermission && matchFastPath(args.CommandLine, scope)
  if (fastPath) return approve(fastPath + '.')

  const primary = directUser(event)
  if ((primary && (typeof event.lastUserInput !== 'string' || !event.lastUserInput.trim()
    || Buffer.byteLength(JSON.stringify(event.lastUserInput)) > contextLimits.maximum - 128 || hasLikelySecret(event.lastUserInput)))
    || [JSON.stringify(args), cwd, scope?.root].some(hasLikelySecret)) {
    return reject('授权上下文缺失、过长或可能含敏感信息，请向用户核实需求或缩小命令范围后重试。')
  }
  const readTargets = ordinaryRead(args.CommandLine, cwd)
  if (!scope && !standalone && !readTargets) {
    return reject('当前工作目录无法核实为项目内目录。请修正工作路径，或用明确的只读文件命令。')
  }
  if (requiresNativePermission) return reject('此命令请求沙箱外执行、持久运行或复用终端，请改成普通前台命令。')

  const hasVerifiableScope = Boolean(scope || readTargets || standaloneReadOnly(args.CommandLine))
  let evidence
  let verdict
  try {
    const delegation = primary ? undefined : await loadDelegation(event, attemptedAt)
    if (!primary && (!delegation || !scope || !workspaceScope({ ...event, workspacePaths: delegation.workspaces }))) {
      return reject('无法核实子 Agent 的委派关系或工作目录。请交由主 Agent 核对后提交。')
    }
    const { summary, files } = toolSummary(args.toolSummary)
    if (!scope && files.length) return reject('当前命令没有可核实的项目目录，无法收集附带文件证据。普通只读命令可直接指定本地文件。')
    evidence = files.map(file => readEvidence(scope, file))
    const script = invokedScript(args.CommandLine)
    const inspected = script && scope
      && evidence.some(file => relative(resolve(scope.cwd, script), resolve(scope.root, file.path)) === '')
    if (script && !inspected) {
      return reject(`缺少将要执行的脚本内容。请把 ${JSON.stringify(script)} 加入 toolSummary 的 ApprovalGuardFiles，再原样重试。`)
    }
    const [user, history] = await Promise.all([loadContext(delegation?.authorityEvent ?? event), loadHistory(event)])
    if (delegation && !user.messages.some(message => typeof message.text === 'string') && !delegation.answers.length) {
      return reject('无法核实根会话的用户授权。请主 Agent 向用户确认。')
    }
    const delegatedContext = delegation && { chain: delegation.chain, rootAnswers: delegation.answers }
    verdict = await review({ userContext: user, agentContext: { delegation: delegatedContext, history, action: {
      timestamp: attemptedAt,
      scope: scope ? 'workspace' : standalone ? 'standalone' : 'outside-workspace',
      workspace: scope?.root ?? null,
      cwd,
      command: args.CommandLine,
      toolArguments: { ...args, CommandLine: undefined, Cwd: undefined, toolSummary: undefined },
      intent: summary,
      verifiedReadTargets: readTargets ?? [],
      scriptEvidence: inspected ? 'provided' : undefined,
      files: evidence.map(({ path, text }) => ({ path, text })),
    } } })
  } catch {
    return reject('未能核实审查结果或附带的文件证据，请检查并补齐与本次命令有关的普通文本文件后重试。')
  }

  if (!evidence.every(file => file.unchanged()) || readTargets && !ordinaryRead(args.CommandLine, cwd)) {
    return reject('目标文件在审查期间发生变化，请检查后重新提交。')
  }
  if (verdict?.allow === true) {
    if (!hasVerifiableScope) {
      return reject('无法在当前目录范围内核实命令的副作用。请使用只读命令，或在相应项目内重新提交。')
    }
    return approve('独立审查模型已放行。')
  }
  return reject(reviewerReason(verdict, '独立审查未同意执行这条命令。'))
}
