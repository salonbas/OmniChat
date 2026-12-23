// 時間只是大略值，相差這麼多仍當成同時。
const TOUCHING_MS = 100
const PAUSE_MS = 500

/** 語音服務只給零碎的文字和時間，沒有「講完了」的事件，到達順序也不等於講話順序，所以每次都照時間重新分段。 */
export function createTranscript() {
  const pieces = []
  return {
    add: (piece) => pieces.push(piece),

    turns() {
      const turns = []
      for (const { role, delta, startMs, endMs } of pieces.toSorted((a, b) => a.startMs - b.startMs)) {
        const latest = turns.at(-1)
        const mine = turns.findLast((turn) => turn.role === role)
        const paused = mine && startMs - mine.endMs >= PAUSE_MS
        // 對方在我講到一半時開口，而我沒停下來等他講完，才算同一段。其他情況都是新的一段。
        const keptTalking = mine && !paused && (startMs < latest.endMs + TOUCHING_MS || mine.endMs > latest.endMs)
        const together = keptTalking && latest.startMs < mine.endMs + TOUCHING_MS
        if (mine && (mine === latest || together)) {
          mine.text += paused && !/\s$/.test(mine.text) && !/^\s/.test(delta) ? ` ${delta}` : delta
          mine.endMs = Math.max(mine.endMs, endMs)
        } else {
          turns.push({ role, text: delta, startMs, endMs })
        }
      }
      return turns.map(({ role, text }) => ({ role, text: text.trim() }))
    },
  }
}
