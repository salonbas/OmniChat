const SHORT_GAP_MS = 1000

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
        // 兩人同時講話就各自接續，例如對方在我講到一半時應一聲「mm-hm」。
        const overlapped = mine && latest.startMs < mine.endMs && startMs - mine.endMs < SHORT_GAP_MS
        if (mine && (mine === latest || overlapped)) {
          const spaced = /\s$/.test(mine.text) || /^\s/.test(delta) || startMs - mine.endMs < SHORT_GAP_MS
          mine.text += spaced ? delta : ` ${delta}`
          mine.endMs = Math.max(mine.endMs, endMs)
        } else {
          turns.push({ role, text: delta, startMs, endMs })
        }
      }
      return turns.map(({ role, text }) => ({ role, text: text.trim() }))
    },
  }
}
