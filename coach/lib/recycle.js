import { randomUUID } from 'node:crypto'

const GAP_DAYS = [3, 7, 14, 30]
const DUE_PER_SESSION = 4
const NEW_PER_KIND = 3

export const localDate = (date) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-')

const addDays = (date, days) => localDate(new Date(date.getFullYear(), date.getMonth(), date.getDate() + days))

export const pickDue = (items, now) =>
  items
    .filter((item) => item.due <= localDate(now))
    .sort((a, b) => a.due.localeCompare(b.due))
    .slice(0, DUE_PER_SESSION)

/** 講得出來就拉長間隔，講不出來下次再問；連續講出來超過 GAP_DAYS 的次數就畢業。 */
export function reschedule({ items, asked, notes, now }) {
  const recalled = new Set(notes.recycled.filter((entry) => entry.recalled).map((entry) => entry.id))
  const askedIds = new Set(asked.map((item) => item.id))

  const kept = items.flatMap((item) => {
    if (!askedIds.has(item.id)) return [item]
    if (!recalled.has(item.id)) return [{ ...item, hits: 0, due: localDate(now) }]
    const gap = GAP_DAYS[item.hits]
    return gap === undefined ? [] : [{ ...item, hits: item.hits + 1, due: addDays(now, gap) }]
  })

  const known = new Set(kept.map((item) => item.target.toLowerCase()))
  const fresh = [
    ...notes.corrections.filter(({ unmatched }) => !unmatched).slice(0, NEW_PER_KIND).map(({ better, cue }) => ({ target: better, cue })),
    ...notes.chunks.slice(0, NEW_PER_KIND).map(({ chunk, cue }) => ({ target: chunk, cue })),
  ].flatMap(({ target, cue }) => {
    if (known.has(target.toLowerCase())) return []
    known.add(target.toLowerCase())
    return [{ id: randomUUID().slice(0, 8), target, cue, hits: 0, due: localDate(now) }]
  })

  return [...kept, ...fresh]
}
