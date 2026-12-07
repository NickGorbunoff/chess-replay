import { api } from '../../api/client';
import { useLoad } from '../../api/hooks';

const storageKey = 'chessreplay.browser-id';
let temporaryId: string | undefined;

export function newUuid() {
  // getRandomValues is also available on local network HTTP origins.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function browserId() {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(saved)) {
      return { id: saved, remembered: true };
    }
    const id = temporaryId ?? newUuid();
    localStorage.setItem(storageKey, id);
    return { id, remembered: true };
  } catch (error) {
    if (
      !(error instanceof DOMException) ||
      !['SecurityError', 'QuotaExceededError'].includes(error.name)
    )
      throw error;
    temporaryId ??= newUuid();
    return { id: temporaryId, remembered: false };
  }
}

export function useLearner(username: string) {
  return useLoad(username, async (signal) => {
    const browser = browserId();
    const learner = await api.learner(browser.id, username, signal);
    return { ...learner, remembered: browser.remembered };
  });
}
