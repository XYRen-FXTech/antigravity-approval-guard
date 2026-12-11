import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { agentHistory, agentLimits, recordAsk } from '../src/agent-context.js'

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'approval-agent-test-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const id = randomUUID()
  const transcriptPath = join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
  mkdirSync(dirname(transcriptPath), { recursive: true })
  writeFileSync(transcriptPath, '')
  let step = 0
  return { event: { conversationId: id, rootConversationId: id, stepIdx: 10_000, transcriptPath }, options: { home, store: join(home, 'state') },
    add(entry) {
      step += 1
      appendFileSync(transcriptPath, JSON.stringify({ source: 'MODEL', status: 'DONE', created_at: '2025-01-01T00:00:00Z',
        step_index: step, ...entry }) + '\n')
      return step
    } }
}

test('project tool calls, retain explicit summaries and complete native questions, and omit raw results', async t => {
  const { event, options, add } = fixture(t)
  add({ type: 'PLANNER_RESPONSE', content: 'Reviewed the configuration.', thinking: 'not visible', tool_calls: [
    { name: 'read_file', args: { Path: 'config.json', StartLine: 4 } },
  ] })
  add({ type: 'GENERIC', content: 'RAW_FILE_OUTPUT' })
  add({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'git push origin main', Cwd: 'project' } }] })
  add({ type: 'GENERIC', status: 'ERROR', content: 'RAW_TERMINAL_OUTPUT' })
  const questions = [{ question: 'Which branch?', options: ['main', 'dev'], is_multi_select: false }]
  add({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'ask_question', args: { questions } }] })
  const stepIdx = add({ type: 'GENERIC', content: 'Host result' })
  const result = 'A1: main'
  const before = Date.now()
  recordAsk({ ...event, stepIdx, hookEventName: 'PostToolUse',
    toolCall: { name: 'ask_question', args: { questions } }, result }, options)

  const history = await agentHistory(event, options)
  assert.deepEqual(history.map(item => item.summary ?? item.tool), ['Reviewed the configuration.', 'read_file', 'run_command', 'ask_question'])
  assert.deepEqual(history[1].parameters, { Path: 'config.json', StartLine: 4 })
  assert.equal(history[1].status, 'done')
  assert.deepEqual(history[2].parameters, { Cwd: 'project' })
  assert.equal(history[2].status, 'failed')
  assert.deepEqual(history[3].questions, questions)
  assert.equal(history[3].result, result)
  assert(Date.parse(history[3].timestamp) >= before)
  assert.equal(history[3].source, 'native')
  assert.doesNotMatch(JSON.stringify(history), /RAW_FILE_OUTPUT|RAW_TERMINAL_OUTPUT|git push origin main|not visible/)
})

test('an answer inferred from the transcript carries context without verified user provenance', async t => {
  const { event, options, add } = fixture(t)
  const questions = [{ question: 'Which branch?', options: ['main'], is_multi_select: false }]
  add({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'ask_question', args: { questions } }] })
  add({ type: 'GENERIC', content: 'Created At: 2025-01-01T00:00:00Z\nCompleted At: 2025-01-01T00:00:02Z\nA1: main' })
  const [entry] = await agentHistory(event, options)
  assert.equal(entry.source, 'transcript')
  assert.deepEqual(entry.questions, questions)
})

test('a saved native answer from the old parser is recovered with its original hook timestamp', async t => {
  const { event, options } = fixture(t)
  const key = createHash('sha256').update(event.conversationId).digest('hex')
  const storage = join(options.store, 'ask-history', key)
  mkdirSync(storage, { recursive: true })
  const answer = { step: 7, timestamp: '2025-01-01T00:00:02Z', source: 'native', answered: false,
    questions: [{ question: 'Build now?' }], result: 'I confirm the build.' }
  writeFileSync(join(storage, '7.json'), JSON.stringify(answer))
  const [entry] = await agentHistory(event, options)
  assert.equal(entry.source, 'native')
  assert.equal(entry.timestamp, answer.timestamp)
  assert.equal(entry.result, answer.result)
  assert.equal(Object.hasOwn(entry, 'answered'), false)
})

test('native status updates expose a file-access reason only when the Agent supplies one explicitly', async t => {
  const { event, options, add } = fixture(t)
  add({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'update_focus', args: { focus: JSON.stringify('Normal update') } }] })
  add({ type: 'GENERIC' })
  const explanation = 'C:/test/notes.md — compare the settings the user asked about.'
  add({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'update_focus', args: { focus: JSON.stringify('ApprovalGuardReason: ' + explanation) } }] })
  add({ type: 'GENERIC' })
  const history = await agentHistory(event, options)
  assert.deepEqual(history.map(item => item.parameters), [{}, { fileAccessReason: explanation }])
})

test('execution history shrinks from 120 KiB to 50 KiB and then appends', async t => {
  const { event, options, add } = fixture(t)
  const write = n => add({ type: 'PLANNER_RESPONSE', content: `${n}:` + 'a'.repeat(4950) })
  for (let i = 0; i < 24; i++) write(i)
  const before = await agentHistory(event, options)
  assert.equal(before.length, 24)
  write(24)
  const rolled = await agentHistory(event, options)
  assert(Buffer.byteLength(JSON.stringify(rolled)) <= agentLimits.retained)
  assert.match(rolled.at(-1).summary, /^24:/)
  write(25)
  const grown = await agentHistory(event, options)
  assert.deepEqual(grown.slice(0, -1), rolled)
  assert.match(grown.at(-1).summary, /^25:/)
  const longSummary = 'long summary '.repeat(5000)
  add({ type: 'PLANNER_RESPONSE', content: longSummary })
  assert.equal((await agentHistory(event, options)).at(-1).summary, longSummary)
})
