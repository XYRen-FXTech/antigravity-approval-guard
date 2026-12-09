import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { decide } from '../src/guard.js'
import { parseReviewStream } from '../src/reviewer.js'
import { approvalStore } from '../src/user-authorization.js'

const approved = { allow: true }

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-approval-guard-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const event = {
    hookEventName: 'PreToolUse',
    toolCall: { name: 'run_command', args: { CommandLine: 'echo GUARD_TEST_MARKER' } },
    conversationId: 'direct-conversation',
    rootConversationId: 'direct-conversation',
    cwd: root,
    workspacePaths: [root],
    lastUserInput: 'Print a marker or inspect the selected file.',
  }
  return { event, root }
}

test('the exact fast path skips the reviewer, and shell extensions do not', async t => {
  const { event } = fixture(t)
  let reviews = 0
  const review = async () => { reviews += 1; return { allow: false, reason: '需要核实命令。' } }
  assert.equal((await decide(event, review)).decision, 'auto_approve')
  assert.equal(reviews, 0)
  for (const command of ['echo GUARD_TEST_MARKER | more', 'echo GUARD_TEST_MARKER\nwhoami', 'echo $(whoami)']) {
    event.toolCall.args.CommandLine = command
    assert.equal((await decide(event, review)).decision, 'deny')
  }
  assert.equal(reviews, 3)
})

test('a direct request can be approved after independent review of selected files', async t => {
  const { event, root } = fixture(t)
  writeFileSync(join(root, 'check.sh'), 'echo GUARD_TEST_MARKER\n')
  event.toolCall.args = {
    CommandLine: 'bash ./check.sh',
    toolSummary: 'Run an inspected script | ApprovalGuardFiles: ["check.sh"]',
  }
  const result = await decide(event, async request => {
    assert.equal(request.agentContext.action.command, 'bash ./check.sh')
    assert(Number.isFinite(Date.parse(request.agentContext.action.timestamp)))
    assert.deepEqual(request.userContext.messages, [{ timestamp: null, text: event.lastUserInput }])
    assert.equal(request.agentContext.action.intent, 'Run an inspected script')
    assert.deepEqual(request.agentContext.action.files, [{ path: 'check.sh', text: 'echo GUARD_TEST_MARKER\n' }])
    return approved
  })
  assert.equal(result.decision, 'auto_approve')
})

test('file changes between review and the returned decision return a denial', async t => {
  const { event, root } = fixture(t)
  const path = join(root, 'check.sh')
  writeFileSync(path, 'echo first\n')
  event.toolCall.args = { CommandLine: 'bash ./check.sh', toolSummary: 'Check | ApprovalGuardFiles: ["check.sh"]' }
  const result = await decide(event, async () => {
    writeFileSync(path, 'echo changed size\n')
    return approved
  })
  assert.equal(result.decision, 'deny')
})

test('private files, out-of-workspace paths and suspicious input are kept out of review', async t => {
  const { event, root } = fixture(t)
  writeFileSync(join(root, '.env'), 'PLACEHOLDER=test\n')
  const review = async () => { assert.fail('private data reached the reviewer') }
  for (const name of ['.env', '../outside.txt', 'C:relative.txt']) {
    event.toolCall.args = {
      CommandLine: 'bash ./check.sh',
      toolSummary: 'Check | ApprovalGuardFiles: ' + JSON.stringify([name]),
    }
    assert.equal((await decide(event, review)).decision, 'deny')
  }
  event.toolCall.args = { CommandLine: 'bash ./check.sh --token=' + 'x'.repeat(20) }
  assert.equal((await decide(event, review)).decision, 'deny')
})

test('delegation, escalation and invalid model results do not auto-approve', async t => {
  const { event } = fixture(t)
  event.toolCall.args.CommandLine = 'whoami'
  const review = async () => approved
  event.rootConversationId = 'another-conversation'
  assert.equal((await decide(event, review)).decision, 'deny')
  event.rootConversationId = event.conversationId
  event.toolCall.args.BypassSandbox = true
  assert.equal((await decide(event, review)).decision, 'deny')
  event.toolCall.args.BypassSandbox = false
  assert.equal((await decide(event, async () => ({ reason: 'missing decision' }))).decision, 'deny')
  assert.equal((await decide(event, async () => { throw new Error('timed out') })).decision, 'deny')
  assert.equal((await decide(event, async () => ({ allow: false, reason: '请求不在权限范围内。' }))).decision, 'deny')
})

test('accepts a structured verdict from the strict reviewer and rejects side-effect tools', () => {
  const start = { event: 'init', init: { agent: 'approval-guard-reviewer', permission_mode: 'strict' } }
  const result = { event: 'result', result: { status: 'SUCCESS', structured_output: approved } }
  const encode = events => events.map(event => JSON.stringify(event)).join('\n')
  assert.deepEqual(parseReviewStream(encode([start, result])), approved)
  assert.throws(() => parseReviewStream(encode([{ event: 'init', init: { ...start.init, permission_mode: 'auto' } }, result])))
  assert.throws(() => parseReviewStream(encode([start, { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command' } }, result])))
  assert.throws(() => parseReviewStream(encode([start, { event: 'result', result: { status: 'ERROR' } }])))
})

test('a standalone public documentation retrieval can pass independent review', async t => {
  const { event } = fixture(t)
  event.workspacePaths = []
  event.cwd = ''
  event.lastUserInput = '请查阅公开的 Antigravity 模型说明。'
  event.toolCall.args.CommandLine = 'curl.exe -sL https://antigravity.google/docs/models.md'
  const result = await decide(event, async request => {
    assert.equal(request.agentContext.action.scope, 'standalone')
    assert.equal(request.agentContext.action.workspace, null)
    assert.deepEqual(request.agentContext.action.files, [])
    return { ...approved, reason: '用户明确要求获取公开的模型说明。' }
  })
  assert.equal(result.decision, 'auto_approve')
})

test('standalone approvals do not expand to local writes, uploads, internal URLs, or command interpolation', async t => {
  const { event } = fixture(t)
  event.workspacePaths = []
  event.cwd = ''
  for (const command of [
    'curl.exe -sL -o saved.md https://antigravity.google/docs/models.md',
    'curl.exe -sL -d @data.txt https://antigravity.google/docs/models.md',
    'curl.exe -sL https://host.internal/data',
    'curl.exe -sL https://example.com/%PAYLOAD%',
    'echo CHECK > local.txt',
  ]) {
    event.toolCall.args.CommandLine = command
    assert.equal((await decide(event, async () => approved)).decision, 'deny')
  }
  event.toolCall.args.toolSummary = '本地证据 | ApprovalGuardFiles: ["a.txt"]'
  let called = false
  const result = await decide(event, async () => { called = true; return approved })
  assert.equal(result.decision, 'deny')
  assert.equal(called, false)
})

test('show the reviewer’s Chinese reason and use a Chinese fallback on missing or sensitive reasons', async t => {
  const { event } = fixture(t)
  event.toolCall.args.CommandLine = 'whoami'
  const reason = '需要确认此操作是否可以读取当前账号信息。'
  const result = await decide(event, async () => ({ allow: false, reason }))
  assert.equal(result.decision, 'deny')
  assert(result.reason.includes(reason))
  const fallback = await decide(event, async () => ({ allow: false, reason: '密钥 password=do-not-display' }))
  assert(!fallback.reason.includes('do-not-display'))
  assert(/\p{Script=Han}/u.test(fallback.reason))
})

test('standalone and cross-directory reads send verified ordinary paths without file contents', async t => {
  const { event, root } = fixture(t)
  const project = join(root, 'project')
  const report = join(root, 'separate report.txt')
  mkdirSync(project)
  writeFileSync(report, 'fixture body\n')
  event.cwd = project
  event.workspacePaths = [project]
  const review = async request => {
    assert.deepEqual(request.agentContext.action.verifiedReadTargets, [report])
    assert.deepEqual(request.agentContext.action.files, [])
    return approved
  }
  event.toolCall.args.CommandLine = 'cat "../separate report.txt"'
  assert.equal((await decide(event, review)).decision, 'auto_approve')

  event.cwd = ''
  event.workspacePaths = []
  event.toolCall.args.CommandLine = `cat "${report}"`
  assert.equal((await decide(event, review)).decision, 'auto_approve')
  const hidden = join(root, '.env.txt')
  writeFileSync(hidden, 'fixture value\n')
  for (const command of [`cat "${hidden}"`, `cat "${report}" > output.txt`, 'cat "*.txt"']) {
    event.toolCall.args.CommandLine = command
    assert.equal((await decide(event, async () => approved)).decision, 'deny')
  }
})

test('PowerShell can read a related external file with literal options in any order', { skip: process.platform !== 'win32' }, async t => {
  const { event, root } = fixture(t)
  const external = join(root, 'neighbor')
  const project = join(root, 'project')
  mkdirSync(external)
  mkdirSync(project)
  const report = join(external, 'config help.md')
  writeFileSync(report, 'fixture text\n')
  event.cwd = external
  event.workspacePaths = [project]
  event.lastUserInput = '请了解邻近项目的配置约定。'
  event.toolCall.args.CommandLine = 'Get-Content -Raw -Encoding UTF8 -Path "config help.md"'
  const result = await decide(event, async ({ agentContext: { action } }) => {
    assert.deepEqual(action.verifiedReadTargets, [report])
    assert.equal(action.scope, 'outside-workspace')
    return approved
  })
  assert.equal(result.decision, 'auto_approve')
  for (const command of ['Get-Content -Path "config help.md" -Encoding unknown',
    'Get-Content -Path "config help.md" -Stream data', 'Get-Content -Path "*.md"']) {
    event.toolCall.args.CommandLine = command
    assert.equal((await decide(event, async () => approved)).decision, 'deny')
  }
})

test('different command evidence preserves the same direct user context prefix', async t => {
  const { event, root } = fixture(t)
  const prefixes = []
  for (const name of ['first.sh', 'second.sh']) {
    writeFileSync(join(root, name), `echo ${name}\n`)
    event.toolCall.args = {
      CommandLine: `bash ./${name}`,
      toolSummary: `Inspect ${name} | ApprovalGuardFiles: ${JSON.stringify([name])}`,
    }
    const result = await decide(event, async request => {
      const serialized = JSON.stringify(request)
      prefixes.push(serialized.slice(0, serialized.indexOf('"action":')))
      assert.equal(request.agentContext.action.files[0].path, name)
      return approved
    })
    assert.equal(result.decision, 'auto_approve')
  }
  assert.equal(prefixes[0], prefixes[1])
  assert(prefixes[0].startsWith(`{"userContext":${JSON.stringify({ messages: [{ timestamp: null, text: event.lastUserInput }] })},`))
})

test('oversized script evidence is rejected before any part is sent to the model', async t => {
  const { event, root } = fixture(t)
  writeFileSync(join(root, 'large.sh'), 'a'.repeat(8193))
  event.toolCall.args = { CommandLine: 'bash ./large.sh', toolSummary: 'Run | ApprovalGuardFiles: ["large.sh"]' }
  let called = false
  const result = await decide(event, async () => { called = true; return approved })
  assert.equal(result.decision, 'deny')
  assert.equal(called, false)
})

test('a verified answer is matched automatically and consumed only on approval', async t => {
  const { event, root } = fixture(t)
  const approvals = approvalStore(join(root, 'answers'))
  const originalCommand = 'git push origin main'
  event.toolCall.args.CommandLine = originalCommand
  let reviews = 0
  const review = async request => {
    reviews += 1
    assert.deepEqual(Object.keys(request), ['userContext', 'agentContext'])
    assert.deepEqual(request.agentContext.userApproval, {
      source: 'Antigravity ask_question', scope: 'exact command and working directory', userConfirmed: true,
    })
    assert.equal(request.agentContext.action.scriptEvidence, undefined)
    assert.equal(request.agentContext.action.intent, 'Check')
    assert.deepEqual(request.agentContext.action.files, [])
    return approved
  }
  const missing = await decide(event, async () => ({ allow: false, reason: '需要用户授权：请确认单次推送。' }), approvals)
  assert.equal(missing.decision, 'deny')
  assert.match(missing.reason, /需要用户授权/)
  const id = missing.reason.match(/AGY-[a-f0-9]{24}/)[0]
  const question = JSON.parse(missing.reason.split('原样提出这个单选问题 ')[1].split('，选项为')[0])
  event.toolCall.args.toolSummary = `Check | ApprovalGuardAuthorization: ${id}`
  const completed = {
    ...event,
    hookEventName: 'PostToolUse',
    error: false,
    toolCall: { name: 'ask_question', args: { questions: [{
      question, is_multi_select: false, options: ['允许执行这条命令', '不允许执行'],
    }] } },
    result: 'Created At: 2025-01-01T00:00:00Z\nCompleted At: 2025-01-01T00:00:03Z\nA1: 允许执行这条命令',
  }
  assert.equal((await decide(event, review, approvals)).decision, 'deny')
  approvals.record({ ...completed, error: 'cancelled' })
  approvals.record({ ...completed, toolCall: {
    ...completed.toolCall, args: { questions: [{ ...completed.toolCall.args.questions[0], question: question + '?' }] },
  } })
  assert.equal((await decide(event, review, approvals)).decision, 'deny')
  approvals.record(completed)
  assert.equal((await decide({ ...event, conversationId: 'other', rootConversationId: 'other' }, review, approvals)).decision, 'deny')
  event.toolCall.args.CommandLine = 'git push origin other'
  assert.equal((await decide(event, review, approvals)).decision, 'deny')
  event.toolCall.args.CommandLine = originalCommand
  assert.equal((await decide({ ...event, cwd: join(root, 'other') }, review, approvals)).decision, 'deny')
  assert.equal(reviews, 0)
  event.toolCall.args.toolSummary = 'Check'
  assert.equal((await decide(event, async () => { throw new Error('review unavailable') }, approvals)).decision, 'deny')
  assert(approvals.verify(event, id))
  assert.equal((await decide(event, async () => ({ allow: false, reason: '脚本证据仍缺失。' }), approvals)).decision, 'deny')
  const replies = await Promise.all([decide(event, review, approvals), decide(event, review, approvals)])
  assert.deepEqual(replies.map(reply => reply.decision).sort(), ['auto_approve', 'deny'])
  assert.equal(reviews, 2)
  const again = await decide(event, async request => {
    assert.equal(request.agentContext.userApproval, undefined)
    return { allow: false, reason: '需要用户授权：请确认单次推送。' }
  }, approvals)
  assert.equal(again.decision, 'deny')
  assert.equal(approvals.find(event), undefined)
})

test('a recognized script needs file evidence even with a verified grant', async t => {
  const { event, root } = fixture(t)
  writeFileSync(join(root, 'check.py'), 'print("fixture")\n')
  event.toolCall.args.CommandLine = 'python ./check.py'
  const approvals = {
    find: () => 'AGY-000000000000000000000000',
    verify: () => ({ userConfirmed: true }),
    request: () => assert.fail('Evidence shortages should not suggest an ask'),
    consume: () => true,
  }
  const missing = await decide(event, async () => assert.fail('A script without evidence should not reach the model'), approvals)
  assert.equal(missing.decision, 'deny')
  assert.match(missing.reason, /ApprovalGuardFiles/)
  assert.doesNotMatch(missing.reason, /ask_question|AGY-/)
  event.toolCall.args.toolSummary = 'Run the fixture | ApprovalGuardFiles: ["check.py"]'
  const result = await decide(event, async request => {
    assert.equal(request.agentContext.action.scriptEvidence, 'provided')
    assert.equal(request.agentContext.action.files[0].path, 'check.py')
    return approved
  }, approvals)
  assert.equal(result.decision, 'auto_approve')
})

test('a model refusal for missing script evidence only requests evidence', async t => {
  const { event, root } = fixture(t)
  event.toolCall.args.CommandLine = '& "python.exe" "./check.py"'
  const approvals = approvalStore(join(root, 'answers'))
  const result = await decide(event, async () => ({ allow: false, reason: '缺少脚本内容证据，请附上 check.py。' }), approvals)
  assert.equal(result.decision, 'deny')
  assert.match(result.reason, /缺少脚本内容证据/)
  assert.doesNotMatch(result.reason, /ask_question|AGY-/)
})

test('a model can approve a scoped command with only its allow field', async t => {
  const { event } = fixture(t)
  event.toolCall.args.CommandLine = 'git push origin main'
  assert.equal((await decide(event, async () => ({ allow: true }))).decision, 'auto_approve')
})
