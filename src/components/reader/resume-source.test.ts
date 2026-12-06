import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

/**
 * The resume answer belongs to one open of one book, not to the book.
 *
 * `ReaderView` is mounted for the whole process and keys the database read on
 * `bookId` alone, so closing a book and opening the *same* one again left the
 * previous open's answer in `resume` with a matching id. The engine mounted at
 * once with it — the state the book had when it was last opened, not when it was
 * last closed — and its restore runs once per `(bookId, format)`, so the fresh
 * read that landed a moment later was ignored. Measured live (2026-12-06, an
 * isolated profile, three close/reopen cycles): every reopen started where the
 * previous open began, and the first page it then reported overwrote the saved
 * position. A source walk, because the vitest environment has no DOM to mount the
 * component in (`docs/invariants/reader.md`).
 */
const VIEW = readFileSync(
  join(process.cwd(), 'src', 'components', 'reader', 'ReaderView.tsx'),
  'utf8'
)

describe('the resume answer is dropped when the book closes', () => {
  it('clears `resume` in the cleanup of the effect that reads it', () => {
    const from = VIEW.indexOf('.getBook(bookId)')
    expect(from, 'the resume read is in ReaderView.tsx').toBeGreaterThan(-1)
    const cleanup = VIEW.slice(from, VIEW.indexOf('[bookId])', from))
    expect(cleanup).toMatch(/return \(\) => \{[\s\S]*setResume\(null\)[\s\S]*\}/)
  })
})
