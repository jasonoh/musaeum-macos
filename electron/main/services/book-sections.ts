import { promises as fs } from 'fs'
import { reflowAvailable } from '@shared/book.types'
import { forLog } from './api/log-safe'
import { resolveBookFile, resolveReflowFile } from './book-bytes'
import { getBook } from './db'
import * as sidecar from './sidecar'

/**
 * A book's text, read in the main process for the phone's "send chapters" Ask
 * rung (`docs/superpowers/specs/2026-12-12-phone-ask-book-design.md`, P1).
 *
 * Picks the file by extension (invariant 2, via `book-bytes`): an EPUB when the
 * book has one, else the PDF's produced reflow (`derived/reflow.epub`), else
 * nothing — a PDF whose reflow has not been made is never reflowed from here.
 */

export interface BookSections {
  sections: { href: string; text: string }[]
  toc: { label: string; href: string; depth: number }[]
}

export type BookSectionsResult =
  { ok: true; value: BookSections } | { ok: false; reason: 'unknown-book' | 'no-text' }

export const BOOK_SECTIONS_TIMEOUT_MS = 60_000
export const BOOK_SECTIONS_CACHE_SIZE = 4

interface CacheEntry {
  mtimeMs: number
  size: number
  value: BookSections
}

/** Keyed by resolved path; Map order is insertion order, so the first key is the oldest. */
const cache = new Map<string, CacheEntry>()

/** One sidecar read per unchanged file: a second caller awaits the first. Removed when it settles. */
const inFlight = new Map<string, Promise<BookSections | { error: string }>>()

export function resetBookSectionsCacheForTests(): void {
  cache.clear()
  inFlight.clear()
}

async function pickPath(bookId: string): Promise<string | null> {
  const book = getBook(bookId)
  if (!book) return null
  if (book.formats.includes('epub')) return resolveBookFile(bookId, 'epub')
  if (reflowAvailable(book)) return resolveReflowFile(bookId)
  return null
}

/** Rejects only on a sidecar failure (down, timeout, a raised error); every refusal resolves. */
export async function readBookSections(bookId: string): Promise<BookSectionsResult> {
  if (!getBook(bookId)) return { ok: false, reason: 'unknown-book' }

  const path = await pickPath(bookId)
  if (!path) return { ok: false, reason: 'no-text' }

  let stat: { mtimeMs: number; size: number }
  try {
    stat = await fs.stat(path)
  } catch {
    return { ok: false, reason: 'no-text' }
  }

  const hit = cache.get(path)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return { ok: true, value: hit.value }
  }

  const flightKey = `${path}\0${stat.mtimeMs}\0${stat.size}`
  let flight = inFlight.get(flightKey)
  if (!flight) {
    flight = sidecar
      .call<BookSections | { error: string }>('book_sections', { path }, BOOK_SECTIONS_TIMEOUT_MS)
      .finally(() => inFlight.delete(flightKey))
    inFlight.set(flightKey, flight)
  }
  const answer = await flight
  if ('error' in answer) {
    console.warn(`[book-sections] ${forLog(bookId)}: ${forLog(answer.error)}`)
    return { ok: false, reason: 'no-text' }
  }

  cache.delete(path)
  cache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, value: answer })
  while (cache.size > BOOK_SECTIONS_CACHE_SIZE) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  return { ok: true, value: answer }
}
