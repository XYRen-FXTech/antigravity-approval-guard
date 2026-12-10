export function directUser(event) {
  return typeof event.conversationId === 'string' && Boolean(event.conversationId)
    && event.conversationId === event.rootConversationId
}
