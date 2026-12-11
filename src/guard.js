import { isAbsolute, relative, sep } from 'node:path'
import { agentHistory } from './agent-context.js'
import { ordinaryRead } from './command-evidence.js'
import { resolveDelegation } from './delegation.js'
import { matchFastPath } from './fast-path.js'
import { reviewInput } from './reviewer.js'
import { standaloneReadOnly } from './standalone.js'
import { directUser } from './user-authorization.js'
import { contextLimits, userContext } from './user-context.js'
import { EvidenceSizeError, fileToolPath, fileToolTarget, hasLikelySecret, readEvidence, workspaceScope } from './workspace.js'

const knownArgs = new Set([
  'CommandLine', 'Cwd', 'WaitMsBeforeAsync', 'toolSummary', 'IsDaemon',
  'RunPersistent', 'RequestedTerminalID', 'NotificationTimeoutSeconds', 'BypassSandbox',
])
const reject = reason => ({ decision: 'deny', reason: 'Approval Guard · ' + reason })
const approve = reason => ({ decision: 'auto_approve', reason: 'Approval Guard · ' + reason })
const filesMarker = ' | ApprovalGuardFiles: '
const fileOperations = new Map([['read_file', 'read'], ['write_file', 'write'], ['edit_file', 'edit']])
const evidenceLimit = 75 * 1024
// The CLI clips long individual turns before sending them to the model.
const reviewLimit = 176 * 1024
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value))

function reviewerReason(verdict, fallback) {
  const reason = verdict?.reason
  if (typeof reason !== 'string' || !/\p{Script=Han}/u.test(reason) || hasLikelySecret(reason)) return fallback
  return reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 600) || fallback
}

function toolSummary(value) {
  if (value === undefined) return { summary: '', files: [] }
  if (typeof value !== 'string' || Buffer.byteLength(value) > 2048) throw new Error('Invalid tool summary')
  // Older turns may still send the obsolete receipt suffix.
  const authorizationMarker = ' | ApprovalGuardAuthorization: '
  const approvalIndex = value.lastIndexOf(authorizationMarker)
  if (approvalIndex >= 0) value = value.slice(0, approvalIndex)
  const index = value.indexOf(filesMarker)
  if (index < 0) return { summary: value, files: [] }
  const files = JSON.parse(value.slice(index + filesMarker.length))
  if (!Array.isArray(files) || files.length > 4
    || files.some(file => typeof file !== 'string' || !file.trim() || file.length > 260)) {
    throw new Error('Invalid evidence list')
  }
  return { summary: value.slice(0, index), files: [...new Set(files)] }
}

function recentWithin(entries, budget) {
  let first = entries.length
  while (first > 0) {
    const length = jsonBytes(entries[first - 1]) + (first === entries.length ? 0 : 1)
    if (length > budget) break
    first -= 1
    budget -= length
  }
  return entries.slice(first)
}

function fitReviewHistory(request) {
  let size = Buffer.byteLength(reviewInput(request))
  if (size <= reviewLimit) return true
  const { history, delegation } = request.agentContext
  size -= jsonBytes(history) - 2 // Keep the array brackets in the base size.
  if (size > reviewLimit && delegation?.rootAnswers.length) {
    size -= jsonBytes(delegation.rootAnswers) - 2
    if (size > reviewLimit) return false
    delegation.rootAnswers = recentWithin(delegation.rootAnswers, reviewLimit - size)
    size += jsonBytes(delegation.rootAnswers) - 2
  }
  if (size > reviewLimit) return false
  request.agentContext.history = recentWithin(history, reviewLimit - size)
  return true
}

function unverifiedUser(event, primary) {
  return primary && (typeof event.lastUserInput !== 'string' || !event.lastUserInput.trim()
    || jsonBytes(event.lastUserInput) > contextLimits.maximum - 128 || hasLikelySecret(event.lastUserInput))
}

async function reviewAction(event, action, delegation, review, loadContext, loadHistory) {
  const [user, history] = await Promise.all([loadContext(delegation?.authorityEvent ?? event), loadHistory(event)])
  const delegatedContext = delegation && { chain: delegation.chain, rootAnswers: delegation.answers }
  const request = { userContext: user, agentContext: { delegation: delegatedContext, history, action } }
  if (!fitReviewHistory(request)) return { allow: false, reason: '审查上下文超过 176 KiB。请缩小本次送审范围后重试。' }
  if (delegatedContext && !user.messages.some(message => typeof message.text === 'string') && !delegatedContext.rootAnswers.length) {
    return { allow: false, reason: '无法核实根会话的用户授权。请主 Agent 向用户确认。' }
  }
  return review(request)
}

function containsPath(root, target) {
  const suffix = relative(root, target)
  return suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix)
}

async function decideFile(event, operation, review, loadContext, loadHistory, loadDelegation) {
  const { args, name } = event.toolCall
  const path = fileToolPath(args?.Path)
  if (!path) return reject('无法核实文件路径。请使用明确的本机绝对路径后重试。')
  const roots = Array.isArray(event.workspacePaths) ? event.workspacePaths.map(fileToolPath).filter(Boolean) : []
  if (roots.some(root => containsPath(root, path))) return { decision: 'allow' }
  const primary = directUser(event)
  if (unverifiedUser(event, primary) || hasLikelySecret(path)) {
    return reject('无法核实用户授权，或文件路径可能含敏感信息。请核对后重试。')
  }
  const target = fileToolTarget(path, operation === 'write')
  if (!target) return reject('无法核实目标文件或其上级目录。请检查路径后重试。')

  try {
    const timestamp = new Date().toISOString()
    const delegation = primary ? undefined : await loadDelegation(event, timestamp)
    if (!primary && !delegation?.workspaces.some(root => roots.some(path => relative(root, path) === ''))) {
      return reject('无法核实子 Agent 的委派工作区。请交由主 Agent 核对后提交。')
    }
    const action = { timestamp, scope: roots.length ? 'outside-workspace' : 'standalone',
      tool: name, operation, path, targetExists: target.exists,
      overwrite: operation === 'write' && args.Overwrite === true || undefined,
      append: operation === 'write' && args.Append === true || undefined,
      files: [],
    }
    const verdict = await reviewAction(event, action, delegation, review, loadContext, loadHistory)
    if (verdict?.allow !== true) return reject(reviewerReason(verdict, '独立审查未同意这次文件访问。'))
    if (!target.unchanged()) return reject('目标文件或目录在审查期间发生变化，请检查后重新提交。')
    return approve('独立审查模型已放行。')
  } catch {
    return reject('未能核实这次文件访问的审查结果，请检查后重试。')
  }
}

export async function decide(event, review, loadContext = userContext, loadHistory = agentHistory, loadDelegation = resolveDelegation) {
  if (event?.hookEventName !== 'PreToolUse') return { decision: 'allow' }
  const operation = fileOperations.get(event.toolCall?.name)
  if (operation) return decideFile(event, operation, review, loadContext, loadHistory, loadDelegation)
  if (event.toolCall?.name !== 'run_command') return { decision: 'allow' }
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
  const hasAttachments = typeof args.toolSummary === 'string' && args.toolSummary.includes(filesMarker)
  const fastPath = scope && !requiresNativePermission && !hasAttachments && matchFastPath(args.CommandLine, scope)
  if (fastPath) return approve(fastPath + '.')

  const primary = directUser(event)
  if (unverifiedUser(event, primary) || [JSON.stringify(args), cwd, scope?.root].some(hasLikelySecret)) {
    return reject('授权上下文缺失、过长或可能含敏感信息，请向用户核实需求或缩小命令范围后重试。')
  }
  const readTargets = ordinaryRead(args.CommandLine, cwd)
  if (requiresNativePermission) return reject('此命令请求沙箱外执行、持久运行或复用终端，请改成普通前台命令。')

  let evidence
  let verdict
  try {
    const delegation = primary ? undefined : await loadDelegation(event, attemptedAt)
    if (!primary && (!delegation || !scope || !workspaceScope({ ...event, workspacePaths: delegation.workspaces }))) {
      return reject('无法核实子 Agent 的委派关系或工作目录。请交由主 Agent 核对后提交。')
    }
    const { summary, files } = toolSummary(args.toolSummary)
    if (!scope && !standalone && !readTargets && !files.length) {
      return reject('当前工作目录无法核实为项目内目录。请修正工作路径，或附上与命令有关的文件。')
    }
    let remaining = evidenceLimit
    evidence = files.map(file => {
      const item = readEvidence(cwd, file, remaining)
      remaining -= item.size
      return item
    })
    const action = {
      timestamp: attemptedAt,
      scope: scope ? 'workspace' : standalone ? 'standalone' : 'outside-workspace',
      workspace: scope?.root ?? null,
      cwd,
      command: args.CommandLine,
      toolArguments: { ...args, CommandLine: undefined, Cwd: undefined, toolSummary: undefined },
      intent: summary,
      verifiedReadTargets: readTargets ?? [],
      files: evidence.map(({ path, text }) => ({ path, text })),
    }
    verdict = await reviewAction(event, action, delegation, review, loadContext, loadHistory)
  } catch (error) {
    if (error instanceof EvidenceSizeError) {
      return reject('附带文件合计超过 75 KiB。请仅附上与本次命令有关的完整文件后重试。')
    }
    return reject('未能核实审查结果或附带的文件证据，请检查并补齐与本次命令有关的普通文本文件后重试。')
  }

  if (!evidence.every(file => file.unchanged()) || readTargets && !ordinaryRead(args.CommandLine, cwd)) {
    return reject('目标文件在审查期间发生变化，请检查后重新提交。')
  }
  if (verdict?.allow === true) {
    const hasVerifiableScope = scope || readTargets || standaloneReadOnly(args.CommandLine) || evidence.length
    if (!hasVerifiableScope) {
      return reject('无法在当前目录范围内核实命令的副作用。请使用只读命令，或在相应项目内重新提交。')
    }
    return approve('独立审查模型已放行。')
  }
  return reject(reviewerReason(verdict, '独立审查未同意执行这条命令。'))
}
