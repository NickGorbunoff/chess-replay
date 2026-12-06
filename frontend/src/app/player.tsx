import { createContext, useContext, useState } from 'react';
import type { ReactNode } from 'react';

const key = 'chessreplay.player';
const Player = createContext<{ username: string; select: (username: string) => void } | null>(null);

export function normalizeUsername(value: string) {
  const username = value.trim().toLowerCase();
  return /^[a-z0-9_-]+$/.test(username) ? username : '';
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const [username, setUsername] = useState(() => {
    try {
      return normalizeUsername(localStorage.getItem(key) ?? '');
    } catch {
      return '';
    }
  });
  function select(name: string) {
    setUsername(name);
    try {
      localStorage.setItem(key, name);
    } catch {
      /* The selected player remains available for this tab. */
    }
  }
  return <Player.Provider value={{ username, select }}>{children}</Player.Provider>;
}

export function usePlayer() {
  const player = useContext(Player);
  if (!player) throw new Error('PlayerProvider is required');
  return player;
}
