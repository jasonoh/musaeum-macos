import type { FoliateBook } from '@vendor/foliate-js/view.js'

/** A `FoliateView` satisfies this; the tests hand over a bare book. */
export interface BookTextSource {
  book: FoliateBook
}

/** The spine index an href resolves to, or null when the engine cannot say. */
export function sectionIndexOf(source: BookTextSource, href: string): number | null {
  return source.book.resolveHref?.(href)?.index ?? null
}

/**
 * Reads every spine section's text through `createDocument()`, which parses a
 * section without rendering it, so the reader's own page never moves.
 * One string per spine index, in spine order: a section that cannot be read
 * yields '' and the rest still count. `isStale` is checked between sections
 * so a closed book or a second request stops the walk.
 */
export async function measureBook(
  source: BookTextSource,
  opts: { isStale: () => boolean; onProgress: (done: number, total: number) => void }
): Promise<{ texts: string[] } | { stale: true }> {
  const sections = source.book.sections ?? []
  const texts: string[] = []
  let logged = false
  for (let i = 0; i < sections.length; i++) {
    if (opts.isStale()) return { stale: true }
    try {
      const doc = await sections[i]?.createDocument?.()
      texts.push(doc?.body?.textContent ?? '')
    } catch (err) {
      // One line per walk, not per section: a broken book fails many of them alike.
      if (!logged) {
        logged = true
        console.warn('ask: could not read a section of the open book', err)
      }
      texts.push('')
    }
    opts.onProgress(i + 1, sections.length)
  }
  return { texts }
}
