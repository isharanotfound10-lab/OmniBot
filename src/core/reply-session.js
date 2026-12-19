// Shared message-scoped reply sessions for numbered WhatsApp menus.
export function quotedMessageId(message) {
  const content = message?.message || {};
  for (const value of Object.values(content)) {
    const id = value?.contextInfo?.stanzaId;
    if (id) return id;
  }
  return null;
}

export function sessionKey(context, fallbackKey) {
  const id = quotedMessageId(context?.msg);
  return id ? `${fallbackKey}:${id}` : fallbackKey;
}

export function storeSession(map, fallbackKey, promptKey, state) {
  if (!promptKey?.id) return fallbackKey;
  const key = `${fallbackKey}:${promptKey.id}`;
  map.set(key, state);
  return key;
}
