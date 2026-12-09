import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { hasLikelySecret } from './workspace.js'

const positive = '允许执行这条命令'
const negative = '不允许执行'
const idPattern = /^AGY-[a-f0-9]{24}$/
const ttl = 10 * 60 * 1000

export function directUser(event) {
  return typeof event.conversationId === 'string' && Boolean(event.conversationId)
    && event.conversationId === event.rootConversationId
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function fingerprint(event) {
  const a = event.toolCall.args
  return digest(JSON.stringify([
    event.conversationId, a.CommandLine, a.Cwd, event.cwd, event.workspacePaths ?? [],
    Boolean(a.BypassSandbox), Boolean(a.IsDaemon), Boolean(a.RunPersistent),
    a.RequestedTerminalID ?? null, a.NotificationTimeoutSeconds ?? null,
  ]))
}

export function approvalStore(root = join(process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'approval-guard'), 'approvals')) {
  const file = (id, kind) => join(root, id + '.' + kind + '.json')
  function read(id, kind) {
    if (!idPattern.test(id ?? '')) return
    try {
      return JSON.parse(readFileSync(file(id, kind), 'utf8'))
    } catch {
      return undefined
    }
  }

  function verified(event, id) {
    if (!directUser(event) || !idPattern.test(id ?? '')) return false
    const request = read(id, 'request')
    const answer = read(id, 'answer')
    return Boolean(request && answer?.approved === true && request.expiresAt >= Date.now()
      && request.conversation === event.conversationId && request.scope === fingerprint(event)
      && !(Number.isSafeInteger(answer.step) && Number.isSafeInteger(event.stepIdx) && answer.step >= event.stepIdx)
      && !existsSync(file(id, 'used')))
  }

  return {
    request(event, reason) {
      const command = event.toolCall?.args?.CommandLine
      const cwd = event.toolCall?.args?.Cwd ?? event.cwd ?? ''
      if (!directUser(event) || typeof command !== 'string' || command.length > 700
        || hasLikelySecret(command) || hasLikelySecret(cwd)) return ''
      const id = 'AGY-' + randomBytes(12).toString('hex')
      const question = [
        'Approval Guard ' + id,
        '当前需要核对的事项 ' + reason,
        '仅授权执行以下命令一次。',
        command,
        '工作目录 ' + (cwd || '当前 Antigravity 终端目录'),
      ].join('\n')
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 })
        writeFileSync(file(id, 'request'), JSON.stringify({
          scope: fingerprint(event), question: digest(question), conversation: event.conversationId,
          expiresAt: Date.now() + ttl,
        }), { flag: 'wx', mode: 0o600 })
      } catch {
        return ''
      }
      return '也可以用原生 ask_question 原样提出这个单选问题 ' + JSON.stringify(question)
        + '，选项为“' + positive + '”和“' + negative + '”。用户同意后可原样重试这条命令。'
    },

    record(event) {
      if (!directUser(event) || event.hookEventName !== 'PostToolUse' || event.toolCall?.name !== 'ask_question'
        || ![undefined, '', false].includes(event.error) || typeof event.result !== 'string') return
      const questions = event.toolCall.args?.questions
      if (!Array.isArray(questions) || questions.length !== 1 || !questions[0]) return
      const { question, options, is_multi_select: multi } = questions[0]
      if (typeof question !== 'string' || multi !== false || !Array.isArray(options)
        || options.length !== 2 || options[0] !== positive || options[1] !== negative) return
      const id = /^Approval Guard (AGY-[a-f0-9]{24})\n/.exec(question)?.[1]
      const request = read(id, 'request')
      if (!request || request.conversation !== event.conversationId
        || request.expiresAt < Date.now() || request.question !== digest(question)) return
      const answer = /^Created At: [^\r\n]+\r?\nCompleted At: [^\r\n]+\r?\nA1: ([^\r\n]+)\r?\n?$/.exec(event.result)?.[1]
      if (answer !== positive && answer !== negative) return
      try {
        writeFileSync(file(id, 'answer'), JSON.stringify({ approved: answer === positive,
          answeredAt: Date.now(), step: event.stepIdx }), { flag: 'wx', mode: 0o600 })
      } catch {
        // This question already has a recorded response.
      }
    },

    verify(event, id) {
      if (verified(event, id)) {
        return { source: 'Antigravity ask_question', scope: 'exact command and working directory', userConfirmed: true }
      }
    },

    find(event) {
      if (!directUser(event)) return
      try {
        const scope = fingerprint(event)
        let latest
        for (const name of readdirSync(root)) {
          const id = /^(AGY-[a-f0-9]{24})\.answer\.json$/.exec(name)?.[1]
          if (!id) continue
          const request = read(id, 'request')
          if (!request || request.scope !== scope || request.expiresAt < Date.now()) continue
          const answer = read(id, 'answer')
          if (!answer) continue
          if (Number.isSafeInteger(answer.step) && Number.isSafeInteger(event.stepIdx) && answer.step >= event.stepIdx) continue
          const at = answer.answeredAt ?? statSync(file(id, 'answer')).mtimeMs
          if (!latest || at > latest.at || (at === latest.at && answer.approved === false)) latest = { id, at }
        }
        if (latest && verified(event, latest.id)) return latest.id
      } catch {}
    },

    consume(event, id) {
      if (!verified(event, id)) return false
      try {
        writeFileSync(file(id, 'used'), '', { flag: 'wx', mode: 0o600 })
        return true
      } catch {
        // Concurrent retries cannot reuse an answer.
        return false
      }
    },
  }
}
