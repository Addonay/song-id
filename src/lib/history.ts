// Songs found, kept in localStorage on this device only.
export interface HistoryItem {
  id: number;
  title: string;
  artist: string;
  at: number;
}

const KEY = "humm:history";

export function loadHistory(): HistoryItem[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]") as HistoryItem[];
  } catch {
    return [];
  }
}

export function saveHistory(items: HistoryItem[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(items.slice(0, 50)));
  } catch {
    // Storage unavailable.
  }
}
