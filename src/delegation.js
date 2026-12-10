import { homedir } from 'node:os'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rootAnswers } from './agent-context.js'
import { conversationTranscript, timestamp, transcriptEntries, transcriptLocation } from './transcript.js'
import { hasLikelySecret } from './workspace.js'

function childLink(call, result, home, surface) {
  if (call?.name !== 'invoke_subagent' || result.status !== 'DONE' || typeof result.content !== 'string'
    || result.truncated_fields?.includes('content')) return
  const match = /^Created the following subagent:[ \t]*\r?\n(\{[\s\S]*?^\})/m.exec(result.content)
  if (!match) return
  try {
    const child = JSON.parse(match[1])
    const path = conversationTranscript(home, surface, child.conversationId)
    if (!path || relative(fileURLToPath(child.logAbsoluteUri), path) !== '' || !Array.isArray(child.workspaceUris)) return
    const args = Array.isArray(call.args?.Subagents) ? call.args.Subagents.length === 1 && call.args.Subagents[0] : call.args
    if (typeof args?.Prompt !== 'string' || !args.Prompt.trim() || Buffer.byteLength(args.Prompt) > 6000 || hasLikelySecret(args.Prompt)) return
    return { id: child.conversationId, path, workspaces: child.workspaceUris.map(uri => fileURLToPath(uri)),
      task: { timestamp: timestamp(result.created_at), description: args.Prompt } }
  } catch {}
}

async function sessionLinks(path, home, surface, before) {
  let tools = []
  let resultIndex = 0
  let step = 0
  const children = []
  for await (const entry of transcriptEntries(path, Infinity, () => true)) {
    if (!entry || timestamp(entry.created_at) && Date.parse(entry.created_at) > before) continue
    step = Math.max(step, entry.step_index + 1)
    if (entry.source === 'MODEL' && entry.type === 'PLANNER_RESPONSE') {
      tools = Array.isArray(entry.tool_calls) ? entry.tool_calls : []
      resultIndex = 0
    } else if (entry.source === 'MODEL' && entry.type === 'GENERIC') {
      const child = childLink(tools[resultIndex++], entry, home, surface)
      if (child) children.push(child)
    } else {
      tools = []
    }
  }
  return { children, step }
}

export async function resolveDelegation(event, attemptedAt, home = homedir()) {
  try {
    const child = transcriptLocation(event, home)
    if (!child || event.conversationId === event.rootConversationId) return
    const rootId = event.rootConversationId
    const path = conversationTranscript(home, child.surface, rootId)
    if (!path) return
    const before = Date.parse(attemptedAt)
    const root = await sessionLinks(path, home, child.surface, before)
    const authorityEvent = { ...event, conversationId: rootId, transcriptPath: path, stepIdx: root.step, lastUserInput: undefined }
    const queue = root.children.map(link => ({ link, chain: [link.task] }))
    const visited = new Set([rootId])
    for (const { link, chain } of queue) {
      if (link.id === event.conversationId && relative(link.path, child.path) === '') {
        return { authorityEvent, chain, workspaces: link.workspaces, answers: rootAnswers(authorityEvent, attemptedAt, home) }
      }
      if (visited.has(link.id) || chain.length >= 10) continue
      visited.add(link.id)
      const next = await sessionLinks(link.path, home, child.surface, before)
      queue.push(...next.children.map(item => ({ link: item, chain: [...chain, item.task] })))
    }
  } catch {}
}
