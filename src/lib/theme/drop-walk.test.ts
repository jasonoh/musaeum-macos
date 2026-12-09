import { describe, expect, it, vi } from 'vitest'
import { DROP_WALK_DEPTH, themeFilesInDrop } from './drop-walk'

/**
 * The walk over fake `FileSystemEntry` trees. A real one exists only inside a
 * live drop, and nothing here needs a DOM: the walker reads `kind`,
 * `webkitGetAsEntry`, `createReader` and `file`, so the fakes provide those and
 * nothing else. A walked `File`'s name is its full path in the tree, so each
 * assertion reads which file came out and from where.
 */

type Node = { [name: string]: Node | 'file' | 'unreadable' }

function fileEntry(path: string): FileSystemFileEntry {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return {
    isFile: true,
    isDirectory: false,
    name,
    fullPath: path,
    file: (ok: (f: File) => void) => ok(new File(['x'], path))
  } as unknown as FileSystemFileEntry
}

/** `batch` splits a listing into two `readEntries` answers, as Chromium does past 100. */
function dirEntry(
  path: string,
  tree: Node | 'unreadable',
  batch = false
): FileSystemDirectoryEntry {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return {
    isFile: false,
    isDirectory: true,
    name,
    fullPath: path,
    createReader: () => {
      const all =
        tree === 'unreadable'
          ? []
          : Object.entries(tree).map(([child, sub]) =>
              sub === 'file' ? fileEntry(`${path}/${child}`) : dirEntry(`${path}/${child}`, sub)
            )
      const batches = batch ? [all.slice(0, 1), all.slice(1), []] : [all, []]
      let call = 0
      return {
        readEntries: (ok: (e: FileSystemEntry[]) => void, fail: (err: Error) => void) => {
          if (tree === 'unreadable') return fail(new Error('NotReadableError'))
          ok(batches[Math.min(call++, batches.length - 1)]!)
        }
      }
    }
  } as unknown as FileSystemDirectoryEntry
}

/** One drop: loose file names and dropped folders, as a transfer's `items`. */
function transfer(loose: string[], folders: FileSystemDirectoryEntry[] = []) {
  const items = [
    ...loose.map((name) => ({
      kind: 'file',
      webkitGetAsEntry: () => fileEntry(`/${name}`),
      getAsFile: () => new File(['x'], name)
    })),
    ...folders.map((dir) => ({
      kind: 'file',
      webkitGetAsEntry: () => dir,
      getAsFile: () => new File([], dir.name)
    }))
  ]
  return { files: [] as unknown as FileList, items: items as unknown as DataTransferItemList }
}

const ACCEPTS = (name: string): boolean =>
  ['.yaml', '.yml', '.itermcolors', '.css'].some((ext) => name.endsWith(ext))

async function names(drop: ReturnType<typeof transfer>): Promise<string[]> {
  return (await themeFilesInDrop(drop, ACCEPTS)).map((f) => f.name)
}

describe('themeFilesInDrop', () => {
  it('walks a dropped folder into its theme folders, and takes theme files only', async () => {
    const themes = dirEntry('/Themes', {
      'Dracula.yaml': 'file',
      Minimal: { 'theme.css': 'file', 'manifest.json': 'file' }
    })
    expect(await names(transfer([], [themes]))).toEqual([
      '/Themes/Dracula.yaml',
      '/Themes/Minimal/theme.css'
    ])
  })

  it('takes only theme.css from a folder, not a stray stylesheet', async () => {
    const minimal = dirEntry('/Minimal', { 'theme.css': 'file', 'obsidian.css': 'file' })
    expect(await names(transfer([], [minimal]))).toEqual(['/Minimal/theme.css'])
  })

  it('still offers a loose .css dropped on purpose, beside a folder', async () => {
    const themes = dirEntry('/Themes', { 'Nord.itermcolors': 'file' })
    expect(await names(transfer(['scratch.css', 'Dracula.yaml', 'A Book.epub'], [themes]))).toEqual(
      ['scratch.css', 'Dracula.yaml', '/Themes/Nord.itermcolors']
    )
  })

  it('skips hidden entries — a theme repository’s .git is not walked', async () => {
    const repo = dirEntry('/repo', {
      '.git': { 'packed.yaml': 'file' },
      '.draft.yaml': 'file',
      'Gruvbox.yaml': 'file'
    })
    expect(await names(transfer([], [repo]))).toEqual(['/repo/Gruvbox.yaml'])
  })

  it('reads a folder past readEntries’ first batch', async () => {
    const big = dirEntry('/big', { 'A.yaml': 'file', 'B.yaml': 'file', 'C.yaml': 'file' }, true)
    expect(await names(transfer([], [big]))).toEqual(['/big/A.yaml', '/big/B.yaml', '/big/C.yaml'])
  })

  it(`stops ${DROP_WALK_DEPTH} levels below the dropped folder`, async () => {
    // depth 0 is the dropped folder's own listing
    const deep = dirEntry('/d', {
      a: { b: { c: { 'Last.yaml': 'file', d: { 'TooDeep.yaml': 'file' } } } }
    })
    expect(DROP_WALK_DEPTH).toBe(3)
    expect(await names(transfer([], [deep]))).toEqual(['/d/a/b/c/Last.yaml'])
  })

  it('skips a subfolder it cannot read and keeps its siblings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mixed = dirEntry('/mixed', { Locked: 'unreadable', 'Nord.yaml': 'file' })
    expect(await names(transfer([], [mixed]))).toEqual(['/mixed/Nord.yaml'])
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })
})
