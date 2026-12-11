import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { agentHistory, recordAsk } from '../src/agent-context.js'
import { decide } from '../src/guard.js'
import { parseReviewStream, reviewInput } from '../src/reviewer.js'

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

test('the exact fast path skips review when the command has no attached evidence', async t => {
  const { event, root } = fixture(t)
  let reviews = 0
  const review = async () => { reviews += 1; return { allow: false, reason: '需要核实命令。' } }
  assert.equal((await decide(event, review)).decision, 'auto_approve')
  assert.equal(reviews, 0)
  writeFileSync(join(root, 'notes.md'), 'fixture\n')
  event.toolCall.args.toolSummary = 'Inspect fixture | ApprovalGuardFiles: ["notes.md"]'
  assert.equal((await decide(event, review)).decision, 'deny')
  delete event.toolCall.args.toolSummary
  for (const command of ['echo GUARD_TEST_MARKER | more', 'echo GUARD_TEST_MARKER\nwhoami', 'echo $(whoami)']) {
    event.toolCall.args.CommandLine = command
    assert.equal((await decide(event, review)).decision, 'deny')
  }
  assert.equal(reviews, 4)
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
    assert.deepEqual(request.agentContext.action.files, [{ path: join(root, 'check.sh'), text: 'echo GUARD_TEST_MARKER\n' }])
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

test('private files, ambiguous paths and suspicious input are kept out of review', async t => {
  const { event, root } = fixture(t)
  writeFileSync(join(root, '.env'), 'PLACEHOLDER=test\n')
  const protectedDirectory = join(root, '.ssh')
  mkdirSync(protectedDirectory)
  writeFileSync(join(protectedDirectory, 'notes.txt'), 'fixture\n')
  let reviews = 0
  const review = async () => { reviews += 1; return approved }
  for (const name of ['.env', '.ssh/notes.txt', 'C:relative.txt']) {
    event.toolCall.args = {
      CommandLine: 'whoami',
      toolSummary: 'Check | ApprovalGuardFiles: ' + JSON.stringify([name]),
    }
    assert.equal((await decide(event, review)).decision, 'deny')
  }
  event.toolCall.args = { CommandLine: 'bash ./check.sh --token=' + 'x'.repeat(20) }
  assert.equal((await decide(event, review)).decision, 'deny')
  assert.equal(reviews, 0)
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
  const path = 'fixture/' + 'directory/'.repeat(20) + 'check.py'
  const requestEvidence = '审查器需要检查待执行脚本的完整内容和具体行为。'.repeat(4) + '请补充：' + path
  const missing = await decide(event, async () => ({ allow: false, reason: requestEvidence }))
  assert(missing.reason.endsWith(path))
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
      assert.equal(request.agentContext.action.files[0].path, join(root, name))
      return approved
    })
    assert.equal(result.decision, 'auto_approve')
  }
  assert.equal(prefixes[0], prefixes[1])
  assert(prefixes[0].startsWith(`{"userContext":${JSON.stringify({ messages: [{ timestamp: null, text: event.lastUserInput }] })},`))
})

test('a single file can use the complete attachment budget and reaches the model intact', async t => {
  const { event, root } = fixture(t)
  const script = '#'.repeat(75 * 1024)
  writeFileSync(join(root, 'large.sh'), script)
  event.toolCall.args = { CommandLine: 'bash ./large.sh', toolSummary: 'Run | ApprovalGuardFiles: ["large.sh"]' }
  const result = await decide(event, async ({ agentContext: { action } }) => {
    assert.equal(action.files[0].text, script)
    return approved
  })
  assert.equal(result.decision, 'auto_approve')
})

test('attachment limits count combined UTF-8 bytes and deny any overflow before review', async t => {
  const { event, root } = fixture(t)
  const note = '界'.repeat(16 * 1024)
  const script = '#'.repeat(27 * 1024)
  writeFileSync(join(root, 'notes.txt'), note)
  writeFileSync(join(root, 'large.sh'), script)
  event.toolCall.args = { CommandLine: 'bash ./large.sh', toolSummary: 'Run | ApprovalGuardFiles: ["notes.txt","large.sh"]' }
  const boundary = await decide(event, async ({ agentContext: { action } }) => {
    assert.deepEqual(action.files.map(file => file.text), [note, script])
    return approved
  })
  assert.equal(boundary.decision, 'auto_approve')
  writeFileSync(join(root, 'large.sh'), script + '\n')
  let reviewed = false
  const result = await decide(event, async () => { reviewed = true; return approved })
  assert.equal(result.decision, 'deny')
  assert.match(result.reason, /合计超过 75 KiB/)
  assert.equal(reviewed, false)
})

test('the serialized review budget drops old execution history before touching authorization or attachments', async t => {
  const { event, root } = fixture(t)
  const text = '\u001b'.repeat(54 * 1024) + 'text'.repeat(21 * 256)
  writeFileSync(join(root, 'fixture.txt'), text)
  event.toolCall.args = { CommandLine: 'whoami', toolSummary: 'Check | ApprovalGuardFiles: ["fixture.txt"]' }
  const user = { messages: [{ text: 'x'.repeat(45 * 1024) }] }
  const latest = { tool: 'ask_question', source: 'native', answered: true, result: 'Confirm test' }
  const history = Array.from({ length: 11 }, (_, index) => ({ summary: `${index}:`.padEnd(10 * 1024, 'x') })).concat(latest)
  const result = await decide(event, async request => {
    const input = reviewInput(request)
    assert(Buffer.byteLength(input) <= 176 * 1024)
    const header = JSON.parse(input.slice(0, input.indexOf('\n')))
    const [{ path, block }] = header.agentContext.action.files
    assert.equal(path, join(root, 'fixture.txt'))
    assert(input.endsWith(`<${block}>\n${text}\n</${block}>`))
    assert.deepEqual(request.userContext, user)
    assert.equal(request.agentContext.action.files[0].text, text)
    const recent = request.agentContext.history
    assert(recent.length < history.length)
    assert.equal(recent.at(-1), latest)
    assert.deepEqual(recent, history.slice(-recent.length))
    return approved
  }, async () => user, async () => history)
  assert.equal(result.decision, 'auto_approve')
})

test('a native answer reaches the reviewer in execution history without a receipt', async t => {
  const { event, root } = fixture(t)
  const options = { store: join(root, 'answers') }
  const question = '是否允许将测试提交推送到 origin/main？'
  event.stepIdx = 10
  event.toolCall.args.CommandLine = 'git push origin main'
  event.toolCall.args.toolSummary = 'Checkpoint the reviewed changes'
  const missing = await decide(event, async () => ({ allow: false, reason: '请确认是否允许推送。' }))
  assert.equal(missing.decision, 'deny')
  assert.equal(missing.reason, 'Approval Guard · 请确认是否允许推送。')
  recordAsk({
    ...event,
    hookEventName: 'PostToolUse',
    stepIdx: 9,
    error: false,
    toolCall: { name: 'ask_question', args: { questions: [{
      question, is_multi_select: false, options: ['批准单次推送', '暂不推送'],
    }] } },
    result: 'Created At: 2025-01-01T00:00:00Z\nCompleted At: 2025-01-01T00:00:03Z\nA1: 批准单次推送',
  }, options)
  const result = await decide(event, async ({ userContext, agentContext }) => {
    assert(!JSON.stringify(userContext).includes(question))
    assert.equal(agentContext.action.intent, 'Checkpoint the reviewed changes')
    assert.equal(agentContext.history.length, 1)
    const answer = agentContext.history[0]
    assert.equal(answer.source, 'native')
    assert.equal(answer.answered, true)
    assert.equal(answer.questions[0].question, question)
    assert.match(answer.result, /A1: 批准单次推送/)
    assert.equal(answer.timestamp, '2025-01-01T00:00:03Z')
    return approved
  }, undefined, input => agentHistory(input, options))
  assert.equal(result.decision, 'auto_approve')
})

test('a script invocation without attachments can reach the model for an evidence request', async t => {
  const { event, root } = fixture(t)
  writeFileSync(join(root, 'check.py'), 'print("fixture")\n')
  event.toolCall.args.CommandLine = 'python ./check.py'
  const missing = await decide(event, async ({ agentContext: { action } }) => {
    assert.equal(action.command, 'python ./check.py')
    assert.deepEqual(action.files, [])
    return { allow: false, reason: '请提供 check.py 的内容。' }
  })
  assert.equal(missing.decision, 'deny')
  assert.match(missing.reason, /请提供 check\.py 的内容/)
  assert.doesNotMatch(missing.reason, /ask_question|AGY-/)
  event.toolCall.args.toolSummary = 'Run the fixture | ApprovalGuardFiles: ["check.py"]'
  const result = await decide(event, async request => {
    assert.equal(request.agentContext.action.files[0].path, join(root, 'check.py'))
    return approved
  })
  assert.equal(result.decision, 'auto_approve')
})

test('a project can attach local file evidence by absolute or cross-directory relative path', async t => {
  const { event, root } = fixture(t)
  const project = join(root, 'project')
  const note = join(root, 'notes.md')
  mkdirSync(project)
  writeFileSync(join(root, 'check.py'), 'print("fixture")\n')
  writeFileSync(note, 'Related project notes\n')
  event.cwd = project
  event.workspacePaths = [project]
  event.toolCall.args = { CommandLine: 'python ../check.py',
    toolSummary: 'Inspect the fixture | ApprovalGuardFiles: ' + JSON.stringify(['../check.py', note]) }
  const result = await decide(event, async ({ agentContext: { action } }) => {
    assert.deepEqual(action.files, [{ path: join(root, 'check.py'), text: 'print("fixture")\n' }, { path: note, text: 'Related project notes\n' }])
    return approved
  })
  assert.equal(result.decision, 'auto_approve')
})

test('a standalone compound command and its attachments reach the model without script matching', async t => {
  const { event, root } = fixture(t)
  const scratch = join(root, '.gemini', 'antigravity', 'brain', 'fixture', 'scratch')
  const script = join(scratch, 'inspect.py')
  const note = join(scratch, 'notes.md')
  mkdirSync(scratch, { recursive: true })
  const text = 'print("inspection fixture")\n'
  writeFileSync(script, text)
  writeFileSync(note, 'related evidence\n')
  event.cwd = ''
  event.workspacePaths = []
  const command = `python "${script}" | cat`
  event.toolCall.args.CommandLine = command
  const attach = path => { event.toolCall.args.toolSummary = 'Inspect | ApprovalGuardFiles: ' + JSON.stringify([path]) }
  attach(note)
  const missing = await decide(event, async ({ agentContext: { action } }) => {
    assert.equal(action.command, command)
    assert.deepEqual(action.files, [{ path: note, text: 'related evidence\n' }])
    return { allow: false, reason: '缺少实际运行的脚本内容。' }
  })
  assert.match(missing.reason, /缺少实际运行的脚本内容/)
  attach(script)
  const review = async ({ agentContext: { action } }) => {
    assert.equal(action.scope, 'standalone')
    assert.equal(action.command, command)
    assert.deepEqual(action.files, [{ path: script, text }])
    return approved
  }
  assert.equal((await decide(event, review)).decision, 'auto_approve')
  event.workspacePaths = [root]
  const outside = await decide(event, async ({ agentContext: { action } }) => {
    assert.equal(action.scope, 'outside-workspace')
    assert.deepEqual(action.files, [{ path: script, text }])
    return approved
  })
  assert.equal(outside.decision, 'auto_approve')
  assert.equal((await decide(event, async () => ({ allow: false, reason: '用户未授权这次检查。' }))).decision, 'deny')
  event.workspacePaths = []
  delete event.toolCall.args.toolSummary
  event.toolCall.args.CommandLine = 'echo CHECK > local.txt'
  assert.equal((await decide(event, async () => approved)).decision, 'deny')
})

test('a model refusal for missing script evidence only requests evidence', async t => {
  const { event } = fixture(t)
  event.toolCall.args.CommandLine = '& "python.exe" "./check.py"'
  const result = await decide(event, async () => ({ allow: false, reason: '缺少脚本内容证据，请附上 check.py。' }))
  assert.equal(result.decision, 'deny')
  assert.match(result.reason, /缺少脚本内容证据/)
  assert.doesNotMatch(result.reason, /ask_question|AGY-/)
})

test('a model can approve a scoped command with only its allow field', async t => {
  const { event } = fixture(t)
  event.toolCall.args.CommandLine = 'git push origin main'
  assert.equal((await decide(event, async () => ({ allow: true }))).decision, 'auto_approve')
})

test('native file operations in the active workspace and ask_question stay with Antigravity', async t => {
  const { event, root } = fixture(t)
  let reviews = 0
  const reviewer = async () => { reviews += 1; return approved }
  for (const name of ['read_file', 'write_file', 'edit_file', 'ask_question']) {
    event.toolCall = { name, args: { Path: join(root, 'workspace-file.txt') } }
    assert.equal((await decide(event, reviewer)).decision, 'allow')
  }
  assert.equal(reviews, 0)
})

test('outside native file calls preserve user evidence and omit file text and edit contents', async t => {
  const { event, root } = fixture(t)
  const workspace = join(root, 'project')
  const target = join(root, 'external.txt')
  mkdirSync(workspace)
  writeFileSync(target, 'Existing file body stays local.')
  event.cwd = workspace
  event.workspacePaths = [workspace]
  const history = [{ tool: 'update_focus', parameters: { fileAccessReason: `${target} — user requested a comparison.` } }]
  for (const [name, operation] of [['read_file', 'read'], ['write_file', 'write'], ['edit_file', 'edit']]) {
    event.toolCall = { name, args: { Path: target, Overwrite: true, Content: 'omitted body', Target: 'omitted target', Replacement: 'omitted replacement' } }
    const result = await decide(event, async request => {
      const { action } = request.agentContext
      assert.equal(action.path, target)
      assert.equal(action.operation, operation)
      assert.equal(action.scope, 'outside-workspace')
      assert.equal(action.overwrite, operation === 'write' ? true : undefined)
      assert.deepEqual(action.files, [])
      assert.deepEqual(request.userContext.messages, [{ timestamp: null, text: event.lastUserInput }])
      assert.deepEqual(request.agentContext.history, history)
      assert.doesNotMatch(JSON.stringify(action), /Existing file body|omitted body|omitted target|omitted replacement/)
      return approved
    }, undefined, async () => history)
    assert.equal(result.decision, 'auto_approve')
  }
})

test('a native file refusal is returned to the calling Agent, and a changed target cannot be approved', async t => {
  const { event, root } = fixture(t)
  event.workspacePaths = []
  const path = join(root, 'new-directory', 'file.txt')
  event.toolCall = { name: 'write_file', args: { Path: path, Content: 'new file' } }
  const reason = '用户只授权读取该路径，请确认是否允许写入。'
  assert.deepEqual(await decide(event, async ({ agentContext: { action } }) => {
    assert.equal(action.targetExists, false)
    assert.equal(action.scope, 'standalone')
    return { allow: false, reason }
  }), { decision: 'deny', reason: 'Approval Guard · ' + reason })
  const changed = await decide(event, async () => {
    mkdirSync(join(root, 'new-directory'))
    writeFileSync(path, 'another process created this file')
    return approved
  })
  assert.equal(changed.decision, 'deny')
  assert.match(changed.reason, /发生变化/)
})
