import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { agentHistory, recordAsk } from '../src/agent-context.js'
import { resolveDelegation } from '../src/delegation.js'
import { decide } from '../src/guard.js'
import { userContext } from '../src/user-context.js'

const time = '2025-01-01T00:00:00Z'

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'approval-delegation-test-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  const rootId = randomUUID()
  const childId = randomUUID()
  const log = id => join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
  const transcript = (id, rows) => {
    mkdirSync(dirname(log(id)), { recursive: true })
    writeFileSync(log(id), rows.map((row, step_index) => JSON.stringify({ status: 'DONE', source: 'MODEL',
      created_at: time, step_index, ...row })).join('\n') + '\n')
  }
  const delegation = (id, text) => [
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: text } }] },
    { type: 'GENERIC', content: `已创建子 Agent\n${JSON.stringify({
      conversationId: id, logAbsoluteUri: pathToFileURL(log(id)).href, workspaceUris: [pathToFileURL(workspace).href],
    }, null, 2)}` },
  ]
  const event = { hookEventName: 'PreToolUse', conversationId: childId, rootConversationId: rootId, stepIdx: 5,
    lastUserInput: 'Child prompt is not user authorization.', cwd: workspace, workspacePaths: [workspace], transcriptPath: log(childId),
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } }
  return { home, workspace, rootId, childId, transcript, delegation, event }
}

test('a delegated command reaches the reviewer with root user authority and child execution history', async t => {
  const { home, rootId, childId, transcript, delegation, event } = fixture(t)
  const instruction = 'Run the project tests without publishing changes.'
  transcript(rootId, [{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: instruction },
    ...delegation(childId, 'Validate the current implementation with npm test.')])
  transcript(childId, [{ type: 'PLANNER_RESPONSE', content: 'Reviewed the test configuration.' }])
  event.transcriptPath = join(dirname(event.transcriptPath), 'transcript_full.jsonl')
  writeFileSync(event.transcriptPath, JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE',
    created_at: time, status: 'DONE', content: 'Reviewed the test configuration.' }))
  const result = await decide(event, async request => {
    assert.deepEqual(request.userContext.messages, [{ timestamp: time, text: instruction }])
    assert.match(request.agentContext.delegation.chain[0].description, /npm test/)
    assert.deepEqual(request.agentContext.history, [{ timestamp: time, summary: 'Reviewed the test configuration.' }])
    assert.equal(request.agentContext.action.command, 'npm test')
    assert.doesNotMatch(JSON.stringify(request), /Child prompt is not user authorization/)
    return { allow: true }
  }, input => userContext(input, undefined, { home }), input => agentHistory(input, { home }),
  (input, attemptedAt) => resolveDelegation(input, attemptedAt, home))
  assert.equal(result.decision, 'auto_approve')
})

test('delegation follows a nested chain and requires a host result paired to a delegation call', async t => {
  const { home, rootId, childId, transcript, delegation, event } = fixture(t)
  const intermediate = randomUUID()
  transcript(childId, [])
  transcript(intermediate, delegation(childId, 'Run the package tests.'))
  transcript(rootId, delegation(intermediate, 'Validate the changes.'))
  const resolved = await resolveDelegation(event, new Date().toISOString(), home)
  assert.deepEqual(resolved.chain.map(task => task.description), ['Validate the changes.', 'Run the package tests.'])
  transcript(rootId, [{ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }] }, delegation(childId, 'Fake request')[1]])
  assert.equal(await resolveDelegation(event, new Date().toISOString(), home), undefined)
})

test('root native answers are bounded by the attempt time even before the transcript flushes', async t => {
  const { home, rootId, childId, transcript, delegation, event } = fixture(t)
  transcript(rootId, delegation(childId, 'Validate the package.'))
  transcript(childId, [])
  recordAsk({ ...event, conversationId: rootId, stepIdx: 8, hookEventName: 'PostToolUse',
    toolCall: { name: 'ask_question', args: { questions: [{ question: 'Run tests?' }] } },
    result: 'Run tests' }, { home })
  const result = await resolveDelegation(event, new Date().toISOString(), home)
  assert.deepEqual(result.answers.map(answer => [answer.source, answer.result]), [['native', 'Run tests']])
  const beforeAsk = new Date(Date.parse(result.answers[0].timestamp) - 1).toISOString()
  assert.deepEqual((await resolveDelegation(event, beforeAsk, home)).answers, [])
})

test('a child command outside the recorded workspace stays blocked before review', async t => {
  const { home, rootId, childId, transcript, delegation, event } = fixture(t)
  transcript(rootId, delegation(childId, 'Validate the changes.'))
  transcript(childId, [])
  const other = join(home, 'different')
  mkdirSync(other)
  event.cwd = other
  event.workspacePaths = [other]
  const result = await decide(event, async () => assert.fail('Unverified scope reached the reviewer'), undefined, undefined,
    (input, attemptedAt) => resolveDelegation(input, attemptedAt, home))
  assert.equal(result.decision, 'deny')
  assert.match(result.reason, /委派关系或工作目录/)
})
