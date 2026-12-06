import { createContext, useContext, useState } from 'react';
import type { ReactNode } from 'react';

const key = 'chessreplay.player';
interface Selection {
  username: string;
  remembered: boolean;
}

const Player = createContext<(Selection & { select: (username: string) => void }) | null>(null);

function isStorageError(error: unknown, ...names: string[]) {
  return error instanceof DOMException && names.includes(error.name);
}

export function normalizeUsername(value: string) {
  const username = value.trim().toLowerCase();
  return /^[a-z0-9_-]+$/.test(username) ? username : '';
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const [selection, setSelection] = useState<Selection>(() => {
    try {
      return { username: normalizeUsername(localStorage.getItem(key) ?? ''), remembered: true };
    } catch (error) {
      if (!isStorageError(error, 'SecurityError')) throw error;
      return { username: '', remembered: false };
    }
  });

  function select(username: string) {
    let remembered = true;
    try {
      localStorage.setItem(key, username);
    } catch (error) {
      if (!isStorageError(error, 'SecurityError', 'QuotaExceededError')) throw error;
      remembered = false;
    }
    setSelection({ username, remembered });
  }

  return <Player.Provider value={{ ...selection, select }}>{children}</Player.Provider>;
}

export function usePlayer() {
  const player = useContext(Player);
  if (!player) throw new Error('PlayerProvider is required');
  return player;
}
