import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginRoot = fileURLToPath(new URL('../', import.meta.url))
const reviewSchema = fileURLToPath(new URL('./review.schema.json', import.meta.url))
const summarySchema = fileURLToPath(new URL('./context-summary.schema.json', import.meta.url))
const maxOutput = 1024 * 1024
const reviewerName = 'approval-guard-reviewer'
const compactorName = 'approval-guard-context-compactor'
const deniedTools = ['command', 'read_file', 'write_file', 'mcp', 'read_url', 'execute_url', 'download_url']

function officialAgy() {
  const override = process.env.ANTIGRAVITY_APPROVAL_AGY
  if (override !== undefined) {
    if (!isAbsolute(override)) throw new Error('The reviewer executable must be an absolute path')
    return override
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')
  }
  const candidates = [join(homedir(), '.local', 'bin', 'agy'), '/usr/local/bin/agy', '/opt/homebrew/bin/agy']
  return candidates.find(existsSync) ?? candidates[0]
}

function structuredOutput(output, agent) {
  const events = output.trim().split('\n').filter(line => line.trim().startsWith('{')).map(line => JSON.parse(line))
  const initial = events.filter(event => event.event === 'init')
  const results = events.filter(event => event.event === 'result')
  // agy 1.5.25 lists the global tool registry in init even when the selected
  // agent has a smaller tool list. Check strict mode and actual tool activity.
  const start = initial[0]?.init
  if (initial.length !== 1 || start?.agent !== agent || start?.permission_mode !== 'strict'
    || events.some(event => event.event === 'step_update' && event.step_update?.step_type === 'tool'
      && event.step_update.tool_name !== 'finish')) {
    throw new Error('The review did not run in the expected agent configuration')
  }
  const result = results[0]?.result
  if (results.length !== 1 || result?.status !== 'SUCCESS') throw new Error('Approval Guard model call failed')
  return result.structured_output
}

export function parseReviewStream(output) {
  const verdict = structuredOutput(output, reviewerName)
  if (!verdict || typeof verdict.allow !== 'boolean'
    || (verdict.reason !== undefined && (typeof verdict.reason !== 'string' || verdict.reason.length > 600))
    || (!verdict.allow && !verdict.reason?.trim())) {
    throw new Error('The reviewer did not return a valid decision')
  }
  return verdict
}

export function reviewInput(request) {
  const { agentContext } = request
  const { action } = agentContext
  if (!action.files.length) return JSON.stringify(request)

  const digest = createHash('sha256')
  for (const { text } of action.files) digest.update(text)
  const prefix = 'APPROVAL_GUARD_FILE_' + digest.digest('hex').slice(0, 16)
  const files = action.files.map(({ path }, index) => ({ path, block: `${prefix}_${index + 1}` }))
  const header = JSON.stringify({ ...request, agentContext: { ...agentContext, action: { ...action, files } } })
  const blocks = action.files.map(({ text }, index) => `<${files[index].block}>\n${text}\n</${files[index].block}>`)
  return [header, ...blocks].join('\n')
}

async function runAgent(content, agent, schema, timeoutSeconds) {
  const model = process.env.ANTIGRAVITY_APPROVAL_MODEL || 'gemini-4-hydrogen-medium'
  if (!/^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(model)) throw new Error('Invalid model name')
  const settings = {
    modelProvider: '', agentMode: '', toolPermission: 'strict', useG1Credits: false,
    permissions: { deny: deniedTools.map(tool => tool + '(*)') },
  }
  // agy's detached updater can open a console of its own on Windows.
  const env = { ...process.env, AGY_ADC_AUTH: 'false', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
  for (const name of Object.keys(env)) {
    if (/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GEMINI_BASE_URL|GOOGLE_APPLICATION_CREDENTIALS)$/i.test(name)) {
      delete env[name]
    }
  }

  const args = [
    '--agent', agent,
    '--model', model,
    '--settings', JSON.stringify(settings),
    '--disable-slash-commands',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--json-schema', schema,
    '--print-timeout', timeoutSeconds + 's',
  ]
  const stdin = JSON.stringify({ event: 'user', message: { content } }) + '\n'
  return new Promise((resolve, reject) => {
    const child = spawn(officialAgy(), args, {
      cwd: pluginRoot, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    const chunks = []
    let size = 0
    const timeout = setTimeout(() => {
      child.kill()
      reject(new Error('Approval reviewer timed out'))
    }, (timeoutSeconds + 4) * 1000)
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > maxOutput) {
        child.kill()
        reject(new Error('Approval reviewer output exceeded its limit'))
      } else {
        chunks.push(chunk)
      }
    })
    child.once('error', error => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('close', code => {
      clearTimeout(timeout)
      if (code !== 0) reject(new Error('Approval reviewer did not finish successfully'))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
    child.stdin.on('error', () => {
      child.kill()
      reject(new Error('Could not send approval request'))
    })
    child.stdin.end(stdin)
  })
}

export async function reviewWithAgy(request) {
  return parseReviewStream(await runAgent(reviewInput(request), reviewerName, reviewSchema, 25))
}

export async function compactWithAgy(request) {
  return structuredOutput(await runAgent(JSON.stringify(request), compactorName, summarySchema, 55), compactorName)?.summary
}
