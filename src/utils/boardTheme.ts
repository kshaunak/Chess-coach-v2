import { useEffect, useState } from 'react';

export type BoardThemeId = 'green' | 'wood' | 'blue' | 'slate';

export interface BoardTheme {
  id: BoardThemeId;
  label: string;
  light: string;
  dark: string;
}

export const BOARD_THEMES: BoardTheme[] = [
  { id: 'green', label: 'Classic Green', light: '#EBECD0', dark: '#739552' },
  { id: 'wood', label: 'Warm Wood', light: '#F0D9B5', dark: '#B58863' },
  { id: 'blue', label: 'Tournament Blue', light: '#DEE3E6', dark: '#8CA2AD' },
  { id: 'slate', label: 'Charcoal Slate', light: '#D6D9DC', dark: '#6B7280' },
];

const THEME_STORAGE_KEY = 'chess_coach_board_theme_v1';
export const BOARD_THEME_CHANGE_EVENT = 'chess-coach-board-theme-change';
const THEME_EVENT = BOARD_THEME_CHANGE_EVENT;

export function getBoardThemeId(): BoardThemeId {
  if (typeof window === 'undefined') return 'green';
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (BOARD_THEMES.some((t) => t.id === raw)) {
      return raw as BoardThemeId;
    }
  } catch {
    // ignore storage errors
  }
  return 'green';
}

export function getBoardTheme(id?: BoardThemeId): BoardTheme {
  const target = id ?? getBoardThemeId();
  return BOARD_THEMES.find((t) => t.id === target) ?? BOARD_THEMES[0];
}

export function setBoardThemeId(id: BoardThemeId): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, id);
  } catch {
    // ignore storage errors
  }
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: id }));
}

export function useBoardTheme(): [BoardTheme, (id: BoardThemeId) => void] {
  const [themeId, setThemeId] = useState<BoardThemeId>(() => getBoardThemeId());

  useEffect(() => {
    const onThemeChange = (e: Event) => {
      const next = (e as CustomEvent<BoardThemeId>).detail;
      if (BOARD_THEMES.some((t) => t.id === next)) {
        setThemeId(next);
      }
    };
    window.addEventListener(THEME_EVENT, onThemeChange);
    return () => window.removeEventListener(THEME_EVENT, onThemeChange);
  }, []);

  const update = (id: BoardThemeId) => {
    setThemeId(id);
    setBoardThemeId(id);
  };

  return [getBoardTheme(themeId), update];
}
