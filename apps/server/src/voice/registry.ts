const activeVoiceCallsByConversation = new Map<string, Set<string>>();

export function registerActiveVoiceCall(
  conversationId: string,
  voiceCallId: string,
): void {
  let set = activeVoiceCallsByConversation.get(conversationId);
  if (!set) {
    set = new Set();
    activeVoiceCallsByConversation.set(conversationId, set);
  }
  set.add(voiceCallId);
}

export function unregisterActiveVoiceCall(
  conversationId: string,
  voiceCallId: string,
): void {
  const set = activeVoiceCallsByConversation.get(conversationId);
  if (!set) return;
  set.delete(voiceCallId);
  if (set.size === 0) {
    activeVoiceCallsByConversation.delete(conversationId);
  }
}

export function hasActiveVoiceCall(conversationId: string): boolean {
  const set = activeVoiceCallsByConversation.get(conversationId);
  return Boolean(set && set.size > 0);
}

export function activeVoiceCallCount(conversationId?: string): number {
  if (conversationId) {
    return activeVoiceCallsByConversation.get(conversationId)?.size ?? 0;
  }
  let total = 0;
  for (const set of activeVoiceCallsByConversation.values()) {
    total += set.size;
  }
  return total;
}
