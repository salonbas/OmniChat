// 停頓比這短就算還在講。對方中途應一聲「mm-hm」不會把句子切成兩段。
const SHORT_GAP_MS = 1500

/** 語音服務只給零碎的文字和時間，沒有「講完了」的事件，到達順序也不等於講話順序，所以照時間分段。 */
export function createTranscript() {
  const pieces = []
  return {
    add({ role, delta, startMs, endMs }) {
      const last = pieces.findLast((piece) => piece.role === role)
      if (last && startMs - last.endMs < SHORT_GAP_MS) {
        last.text += delta
        last.endMs = Math.max(last.endMs, endMs)
      } else {
        pieces.push({ role, text: delta, startMs, endMs })
      }
    },

    turns() {
      const turns = []
      for (const { role, text } of pieces.toSorted((a, b) => a.startMs - b.startMs)) {
        const previous = turns.at(-1)
        if (previous?.role === role) previous.text = `${previous.text.trimEnd()} ${text.trimStart()}`
        else turns.push({ role, text })
      }
      return turns
    },
  }
}
