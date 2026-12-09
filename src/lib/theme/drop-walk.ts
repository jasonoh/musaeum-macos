/**
 * What a drop on the Appearance section hands over, as the files to import.
 *
 * Finder gives a dragged **folder** to the drop handler as one extension-less
 * `File`, so a filter on file names discarded it and the drop did nothing at all.
 * A folder is how an Obsidian theme ships (`<name>/theme.css`, named by the
 * folder — `theme/importer.ts`, D7) and how a scheme collection arrives, so a
 * folder is walked here through `webkitGetAsEntry`, and what comes out is the
 * same thing a file drop produces: `File`s whose real paths main can read.
 *
 * Two rules, and both are the drop box's (`importer.ts` `scanFolder`, A35):
 *
 * - **A file dropped on purpose is filtered by extension only.** A loose `.css`
 *   still goes through and comes back as a reported rejection if it is not in a
 *   theme folder — the user put it there.
 * - **A folder's contents are a listing, not a request.** Inside one, a `.css` is
 *   taken only when it is a `theme.css`; a stray stylesheet, a `.git` directory, a
 *   `README` are skipped without a word, because a folder of thirty files is not a
 *   list of thirty complaints.
 *
 * The walk stops `DROP_WALK_DEPTH` levels below the dropped folder: deep enough
 * for a folder of theme folders (`Themes/Minimal/theme.css` is one level down),
 * and bounded so a home directory dropped by mistake cannot walk the disk.
 */

/** How many folder levels below a dropped folder the walk reads. */
export const DROP_WALK_DEPTH = 3

/** The one stylesheet name a folder offers as a theme. */
const OBSIDIAN_THEME_FILE = 'theme.css'

/** Every entry in `dir`. `readEntries` hands them over in batches, so it is called until one comes back empty. */
function readAll(dir: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = dir.createReader()
  const entries: FileSystemEntry[] = []
  return new Promise((resolve, reject) => {
    const next = (): void =>
      reader.readEntries((batch) => {
        if (batch.length === 0) return resolve(entries)
        entries.push(...batch)
        next()
      }, reject)
    next()
  })
}

function fileOf(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject))
}

const isDirectory = (entry: FileSystemEntry): entry is FileSystemDirectoryEntry => entry.isDirectory
const isFile = (entry: FileSystemEntry): entry is FileSystemFileEntry => entry.isFile

/**
 * The theme files under `dir`, in name order so the import's report follows a
 * stable order. A subfolder that cannot be read is skipped: its siblings are
 * still themes the user asked for.
 */
async function walk(
  dir: FileSystemDirectoryEntry,
  depth: number,
  accepts: (name: string) => boolean
): Promise<File[]> {
  let entries: FileSystemEntry[]
  try {
    entries = await readAll(dir)
  } catch (err) {
    console.warn(`theme drop: could not read ${dir.fullPath}`, err)
    return []
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const found: File[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (isDirectory(entry)) {
      if (depth < DROP_WALK_DEPTH) found.push(...(await walk(entry, depth + 1, accepts)))
      continue
    }
    if (!isFile(entry)) continue
    const name = entry.name.toLowerCase()
    const wanted = name.endsWith('.css') ? name === OBSIDIAN_THEME_FILE : accepts(name)
    if (wanted) found.push(await fileOf(entry))
  }
  return found
}

/**
 * The files a drop offers for import: loose files that pass `accepts`, then
 * every theme file in each dropped folder.
 *
 * **Call it synchronously inside the drop handler.** A `DataTransferItemList`
 * is emptied once the event returns, so the entries are taken before the first
 * `await`; only the walk itself is asynchronous.
 *
 * Where the transfer carries no `items` (a synthetic event), the drop is read
 * from `files` alone, which is everything a file-only drop needs.
 */
export function themeFilesInDrop(
  transfer: Pick<DataTransfer, 'files'> & { items?: DataTransferItemList },
  accepts: (name: string) => boolean
): Promise<File[]> {
  const loose: File[] = []
  const folders: FileSystemDirectoryEntry[] = []

  if (transfer.items) {
    for (const item of [...transfer.items]) {
      if (item.kind !== 'file') continue
      const entry = item.webkitGetAsEntry()
      if (entry && isDirectory(entry)) {
        folders.push(entry)
        continue
      }
      const file = item.getAsFile()
      if (file && accepts(file.name.toLowerCase())) loose.push(file)
    }
  } else {
    for (const file of [...transfer.files]) {
      if (accepts(file.name.toLowerCase())) loose.push(file)
    }
  }

  if (folders.length === 0) return Promise.resolve(loose)
  return (async () => {
    const walked: File[] = []
    for (const folder of folders) walked.push(...(await walk(folder, 0, accepts)))
    return [...loose, ...walked]
  })()
}
