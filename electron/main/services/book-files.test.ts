import { mkdtempSync, rmSync } from 'fs'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { computeFileSizeBytes, renameToTitle } from './book-files'

let dir: string

async function seed(...names: string[]): Promise<void> {
  for (const n of names) await fs.writeFile(join(dir, n), n)
}

const contents = (): Promise<string[]> => fs.readdir(dir).then((f) => f.sort())

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'musaeum-files-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

it('renames every format file, leaving covers, metadata and the book’s own records alone', async () => {
  // `annotations.json` is in the seed deliberately: this rule is extension-keyed, so a
  // person's notes must not be renamed when a title settles (annotations design D3, AC2 —
  // the pin lives in the case that already exercises the rule, not in one of its own).
  await seed(
    'Old Name.epub',
    'Old Name.azw3',
    'cover_full.jpg',
    'metadata.json',
    'annotations.json'
  )

  expect(await renameToTitle(dir, 'Hatemonger')).toBe(2)
  expect(await contents()).toEqual([
    'Hatemonger.azw3',
    'Hatemonger.epub',
    'annotations.json',
    'cover_full.jpg',
    'metadata.json'
  ])
})

it('counts only the format files in file_size_bytes, never the notes', async () => {
  await seed('Hatemonger.epub', 'annotations.json', 'metadata.json')

  const epub = (await fs.stat(join(dir, 'Hatemonger.epub'))).size
  expect(await computeFileSizeBytes(dir)).toBe(epub)
})

it('sums every format file, matched by extension and case, so a renamed book is still measured', async () => {
  await fs.writeFile(join(dir, 'Old Title.epub'), '12345')
  await fs.writeFile(join(dir, 'Renamed.AZW3'), '123')
  await fs.writeFile(join(dir, 'x.pdf'), '12')
  await fs.writeFile(join(dir, 'cover_full.jpg'), 'not counted'.repeat(100))

  expect(await computeFileSizeBytes(dir)).toBe(10)
})

it('answers null, not 0, for a folder with no format file', async () => {
  // "Unknown" and "empty" take different fallbacks at the five call sites, so the answer
  // for a folder holding only notes and covers must stay distinguishable from a size
  await seed('metadata.json', 'cover_full.jpg')

  expect(await computeFileSizeBytes(dir)).toBeNull()
})

it('answers null and warns, without throwing, when the folder cannot be read', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    expect(await computeFileSizeBytes(join(dir, 'gone'))).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
  } finally {
    warn.mockRestore()
  }
})

it('sanitizes the title the same way the importer does', async () => {
  await seed('x.epub')

  await renameToTitle(dir, 'Bad/Name: "quoted"')
  expect(await contents()).toEqual(['BadName quoted.epub'])
})

it('is a no-op when the names already match', async () => {
  await seed('Hatemonger.epub')

  expect(await renameToTitle(dir, 'Hatemonger')).toBe(0)
  expect(await contents()).toEqual(['Hatemonger.epub'])
})

it('preserves file content across the rename', async () => {
  await seed('Old Name.pdf')

  await renameToTitle(dir, 'New Name')
  expect(await fs.readFile(join(dir, 'New Name.pdf'), 'utf8')).toBe('Old Name.pdf')
})

it('never renames one file onto another of the same format', async () => {
  await seed('Hatemonger.epub', 'Duplicate.epub')

  expect(await renameToTitle(dir, 'Hatemonger')).toBe(0)
  expect(await contents()).toEqual(['Duplicate.epub', 'Hatemonger.epub'])
})

it('returns 0 rather than throwing when the folder is gone', async () => {
  rmSync(dir, { recursive: true })

  await expect(renameToTitle(dir, 'Hatemonger')).resolves.toBe(0)
})
