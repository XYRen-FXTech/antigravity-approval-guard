import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { decide } from '../src/guard.js'
import { parseReviewStream } from '../src/reviewer.js'

const approved = { decision: 'allow', risk: 'low', authorization: 'clear', reason: 'Explicit read-only request.' }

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
  const review = async () => { reviews += 1; return { decision: 'ask' } }
  assert.equal((await decide(event, review)).decision, 'auto_approve')
  assert.equal(reviews, 0)
  for (const command of ['echo GUARD_TEST_MARKER | more', 'echo GUARD_TEST_MARKER\nwhoami', 'echo $(whoami)']) {
    event.toolCall.args.CommandLine = command
    assert.equal((await decide(event, review)).decision, 'force_ask')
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
    assert.equal(request.command, 'bash ./check.sh')
    assert.equal(request.userRequest, event.lastUserInput)
    assert.equal(request.agentSummary, 'Run an inspected script')
    assert.deepEqual(request.files, [{ path: 'check.sh', text: 'echo GUARD_TEST_MARKER\n' }])
    return approved
  })
  assert.equal(result.decision, 'auto_approve')
})

test('file changes between review and the returned decision require confirmation', async t => {
  const { event, root } = fixture(t)
  const path = join(root, 'check.sh')
  writeFileSync(path, 'echo first\n')
  event.toolCall.args = { CommandLine: 'bash ./check.sh', toolSummary: 'Check | ApprovalGuardFiles: ["check.sh"]' }
  const result = await decide(event, async () => {
    writeFileSync(path, 'echo changed size\n')
    return approved
  })
  assert.equal(result.decision, 'force_ask')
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
    assert.equal((await decide(event, review)).decision, 'force_ask')
  }
  event.toolCall.args = { CommandLine: 'bash ./check.sh --token=' + 'x'.repeat(20) }
  assert.equal((await decide(event, review)).decision, 'force_ask')
})

test('delegation, escalation and invalid model results do not auto-approve', async t => {
  const { event } = fixture(t)
  event.toolCall.args.CommandLine = 'whoami'
  const review = async () => approved
  event.rootConversationId = 'another-conversation'
  assert.equal((await decide(event, review)).decision, 'force_ask')
  event.rootConversationId = event.conversationId
  event.toolCall.args.BypassSandbox = true
  assert.equal((await decide(event, review)).decision, 'force_ask')
  event.toolCall.args.BypassSandbox = false
  assert.equal((await decide(event, async () => ({ ...approved, risk: 'unknown' }))).decision, 'force_ask')
  assert.equal((await decide(event, async () => { throw new Error('timed out') })).decision, 'force_ask')
  assert.equal((await decide(event, async () => ({ decision: 'deny' }))).decision, 'deny')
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
