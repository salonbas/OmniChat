import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export function openStore(dir) {
  const itemsPath = join(dir, 'recycle.json')
  const notesDir = join(dir, 'notes')

  return {
    async readItems() {
      try {
        return JSON.parse(await readFile(itemsPath, 'utf8'))
      } catch (error) {
        if (error.code === 'ENOENT') return []
        throw new Error(`Cannot read ${itemsPath}: ${error.message}`)
      }
    },

    // 先寫暫存檔再改名，寫到一半中斷也不會弄壞累積的回收清單。
    async writeItems(items) {
      await mkdir(dir, { recursive: true })
      await writeFile(`${itemsPath}.tmp`, JSON.stringify(items, null, 2))
      await rename(`${itemsPath}.tmp`, itemsPath)
    },

    async writeNote(name, markdown) {
      await mkdir(notesDir, { recursive: true })
      const path = join(notesDir, `${name}.md`)
      await writeFile(path, markdown)
      return path
    },
  }
}
