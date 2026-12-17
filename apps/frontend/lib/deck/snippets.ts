// Snippets: named commands a person sends to a terminal. Pure helpers for the panel.

export interface Snippet { id: string; name: string; command: string; folder?: string }

export const NEW_ID = () => `s-${Math.random().toString(36).slice(2, 10)}`

export function filterSnippets(list: Snippet[], q: string): Snippet[] {
  const s = q.trim().toLowerCase()
  return s ? list.filter(x => [x.name, x.command, x.folder ?? ''].some(t => t.toLowerCase().includes(s))) : list
}

/** Folders alphabetically, unfiled snippets first; names alphabetical inside. */
export function groupSnippets(list: Snippet[]): Array<{ folder: string; items: Snippet[] }> {
  const by = new Map<string, Snippet[]>()
  for (const x of list) { const k = x.folder ?? ''; if (!by.has(k)) by.set(k, []); by.get(k)!.push(x) }
  return [...by.entries()].sort((a, b) => (a[0] === '' ? -1 : b[0] === '' ? 1 : a[0].localeCompare(b[0])))
    .map(([folder, items]) => ({ folder, items: items.sort((a, b) => a.name.localeCompare(b.name)) }))
}

/** One line to show for a command: its first line, with a mark when there is more. */
export function preview(command: string): string {
  const lines = command.split('\n')
  return lines[0].slice(0, 80) + (lines.length > 1 ? `  (+${lines.length - 1} more)` : '')
}
