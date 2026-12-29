import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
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
      const tmp = `${itemsPath}.${randomUUID()}.tmp`
      try {
        await writeFile(tmp, JSON.stringify(items, null, 2))
        await rename(tmp, itemsPath)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {})
        throw error
      }
    },

    async writeNote(name, markdown) {
      await mkdir(notesDir, { recursive: true })
      const path = join(notesDir, `${name}.md`)
      await writeFile(path, markdown)
      return path
    },
  }
}
