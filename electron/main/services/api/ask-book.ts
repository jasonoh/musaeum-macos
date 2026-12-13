import type { BookBlock } from '@ask/ask-context'
import type { BookBudget, BookGate } from '@ask/book-budget'
import { buildBookBlock, buildChapterRows, type ChapterRow } from '@ask/book-chapters'
import type { BookSections } from '../book-sections'
import type { AskWireBook } from './ask'
import type { AskDisclosureData, AskDoneData, AskErrorData } from './shape'

/**
 * The phone's book rung, as the relay builds it (phone book 3b, R3–R8 of
 * `docs/superpowers/specs/2026-12-12-phone-ask-book-design.md` P3, P4).
 *
 * Pure: the sidecar's sections arrive as an argument, and every money figure
 * comes from `shared/ask/` — nothing here adds or multiplies a price. The rows
 * are rebuilt by `rowsAndTexts`, which the chapters route uses too, so the key
 * a phone picked is the key the send resolves.
 *
 * `AskWireBook` is a type-only import: `ask.ts` imports this module at runtime.
 */

/** The picker's rows over a book's spine, its section texts, and the href → spine-index resolver both use. */
export function rowsAndTexts(s: BookSections): {
  rows: ChapterRow[]
  texts: string[]
  sectionIndexOf(href: string): number | null
} {
  const indexByHref = new Map(s.sections.map((section, i) => [section.href, i]))
  const sectionIndexOf = (href: string): number | null =>
    indexByHref.get(href.split('#')[0]!) ?? null
  return {
    rows: buildChapterRows(s.toc, s.sections.length, sectionIndexOf),
    texts: s.sections.map((section) => section.text),
    sectionIndexOf
  }
}

/**
 * The block the phone's chapters send, frozen at the place the phone sent in
 * `book.at` (R3) — never the request's top-level `fraction`, which follows the
 * reader and would change the system message across a stretch (parent D4).
 * `{ ok: false }` is a chapter key the rebuilt rows do not hold.
 */
export function prepareBookBlock(
  s: BookSections,
  book: AskWireBook
): { ok: true; block: BookBlock } | { ok: false } {
  const { rows, texts, sectionIndexOf } = rowsAndTexts(s)
  const keys = new Set(rows.map((r) => r.key))
  if (!book.chapters.every((k) => keys.has(k))) return { ok: false }
  const currentSection = book.at.href === null ? null : sectionIndexOf(book.at.href)
  return {
    ok: true,
    block: buildBookBlock({
      rows,
      selected: book.chapters,
      texts,
      currentSection,
      fraction: book.at.fraction
    })
  }
}

/** The `gate` event's data: the `BookGate`'s members, flattened, and the budget after admission (R4). */
export interface BookGateData {
  kind: BookGate['kind']
  budget: BookBudget
  firstUsd?: number
  perFollowUpUsd?: number
  suggestedBudget?: number
  minimumBudget?: number
  overBy?: number
}

export function askGatePayload(gate: BookGate, budget: BookBudget): BookGateData {
  const { kind, ...members } = gate
  return { kind, budget, ...members }
}

export function askBookDisclosurePayload(
  base: AskDisclosureData,
  book: { chapters: number; tokens: number; estimateUsd: number | null }
): AskDisclosureData & { book: { chapters: number; tokens: number; estimateUsd: number | null } } {
  return { ...base, book }
}

/** What one book request cost, as `chargeBookRequest` booked it against an empty budget (R8). */
export interface BookUsage {
  costUsd: number
  estimated: boolean
}

/** `usage` is absent, not null, for a request that was gated or previewed. */
export function askBookDonePayload(
  reason: AskDoneData['reason'],
  usage: BookUsage | null
): AskDoneData & { usage?: BookUsage } {
  return usage ? { reason, usage } : { reason }
}

/** `usage` is null when the provider never accepted the request (R5). */
export function askBookErrorPayload(
  message: string,
  usage: BookUsage | null
): AskErrorData & { usage: BookUsage | null } {
  return { message, usage }
}
