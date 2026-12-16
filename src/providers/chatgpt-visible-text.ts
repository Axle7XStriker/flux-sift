import { isRecord } from '../shared/schema';

function hasText(value: unknown): boolean {
  return typeof value === 'string' && /\S/u.test(value);
}

function isTextPatch(path: unknown, operation: unknown, value: unknown): boolean {
  return typeof path === 'string' && /^\/message\/content\/parts\/\d+$/.test(path) &&
    (operation === 'append' || operation === 'add' || operation === 'replace') && hasText(value);
}

export function createChatgptVisibleTextDetector(): (payload: string | null) => boolean {
  let canShowText = true;
  let lastPath: unknown;
  let lastOperation: unknown;

  return (payload) => {
    if (payload === null) {
      canShowText = false;
      lastPath = lastOperation = undefined;
      return false;
    }

    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return false;
    }
    if (!isRecord(event) || event.type !== undefined) return false;

    const { p: path, o: operation, v: value } = event;
    const message = event.message ?? (isRecord(value) ? value.message : undefined);
    if (isRecord(message)) {
      lastPath = lastOperation = undefined;
      const { author, content, channel, recipient, metadata } = message;
      canShowText = isRecord(author) && author.role === 'assistant' &&
        isRecord(content) && (content.content_type === 'text' || content.content_type === 'multimodal_text') &&
        (channel == null || channel === 'final' || channel === 'commentary') &&
        (recipient == null || recipient === 'all') &&
        !(isRecord(metadata) && metadata.is_visually_hidden_from_conversation === true);
      return canShowText && isRecord(content) && Array.isArray(content.parts) && content.parts.some(hasText);
    }

    if (!('v' in event)) return false;
    if (path !== undefined) lastPath = path;
    if (operation !== undefined) lastOperation = operation;
    if (!canShowText) return false;

    if (lastOperation === 'patch' && Array.isArray(value)) {
      return value.some((patch: unknown) => isRecord(patch) && isTextPatch(patch.p, patch.o, patch.v));
    }
    return isTextPatch(lastPath, lastOperation, value);
  };
}
