/**
 * Chapter rows and the assembled book text for the Ask panel's chapter picker
 * (`docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md` D3).
 *
 * Pure on purpose: the reader hands in its flattened TOC, the spine length and
 * a href → spine-index resolver, so nothing here touches foliate or the DOM.
 */
import type { BookBlock } from './ask-context'
import { estimateTokens } from './book-cost'

/**
 * The composer's disclosure has to describe a payload *before* a question
 * exists, and `buildAskMessages` refuses an empty ask on purpose (that refusal
 * is a caller bug, not a failure mode). The placeholder stands in for the
 * question, not for a member: the member list is derived from the payload's own
 * fields, and an ask always carries its question — so the previewed members are
 * exactly the ones the real send will have.
 *
 * It lives here so the phone relay's preview prices the same question the Mac
 * picker's does.
 */
export const BOOK_QUESTION_PLACEHOLDER = 'the question you type'

export interface ChapterRow {
  /** Stable across renders: `s${firstSection}`. */
  key: string
  label: string
  /** Inclusive spine indices. */
  firstSection: number
  lastSection: number
}

export interface TocEntry {
  label: string
  href: string
  depth?: number
}

const rowKey = (firstSection: number): string => `s${firstSection}`

/**
 * One row per top-level TOC entry, in spine order and non-overlapping. An entry
 * that cannot be resolved, repeats the previous section (the first wins) or
 * points backwards is skipped, so every row owns a distinct run of sections.
 * Sections before the first entry become "Front matter"; with no usable entry
 * every section is its own row, so the picker is never empty.
 */
export function buildChapterRows(
  toc: TocEntry[],
  sectionCount: number,
  sectionIndexOf: (href: string) => number | null
): ChapterRow[] {
  if (sectionCount <= 0) return []
  const kept: { label: string; first: number }[] = []
  for (const e of toc) {
    if ((e.depth ?? 0) !== 0) continue
    const idx = sectionIndexOf(e.href)
    if (idx === null || idx < 0 || idx >= sectionCount) continue
    const prev = kept.at(-1)
    if (prev && idx <= prev.first) continue
    kept.push({ label: e.label, first: idx })
  }
  if (kept.length === 0) {
    return Array.from({ length: sectionCount }, (_, i) => ({
      key: rowKey(i),
      label: `Section ${i + 1}`,
      firstSection: i,
      lastSection: i
    }))
  }
  if (kept[0]!.first > 0) kept.unshift({ label: 'Front matter', first: 0 })
  return kept.map((k, i) => ({
    key: rowKey(k.first),
    label: k.label,
    firstSection: k.first,
    lastSection: i + 1 < kept.length ? kept[i + 1]!.first - 1 : sectionCount - 1
  }))
}

/** Every row up to and including the one the reader is in; all rows with no position. */
export function defaultSelection(rows: ChapterRow[], currentSection: number | null): Set<string> {
  return new Set(
    rows
      .filter((r) => currentSection === null || r.firstSection <= currentSection)
      .map((r) => r.key)
  )
}

/** The row holding the reader's section, or null when there is none. */
export function readerChapter(
  rows: ChapterRow[],
  currentSection: number | null
): ChapterRow | null {
  if (currentSection === null) return null
  return (
    rows.find((r) => currentSection >= r.firstSection && currentSection <= r.lastSection) ?? null
  )
}

/** Spaces, tabs and single newlines inside a paragraph become one space; 2+ newlines stay one blank line. */
function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*(?:\n[ \t]*)+/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p !== '')
    .join('\n\n')
}

/** The selected rows in reading order, each under a `## label` heading. */
export function assembleBookText(
  rows: ChapterRow[],
  selected: Set<string>,
  sectionText: (index: number) => string
): string {
  const blocks: string[] = []
  for (const row of rows) {
    if (!selected.has(row.key)) continue
    const parts: string[] = []
    for (let i = row.firstSection; i <= row.lastSection; i++) {
      const t = tidy(sectionText(i))
      if (t !== '') parts.push(t)
    }
    blocks.push(parts.length ? `## ${row.label}\n\n${parts.join('\n\n')}` : `## ${row.label}`)
  }
  return blocks.join('\n\n')
}

/**
 * The block a selection sends. `positionLine` reads the reader's place now, so
 * the caller freezes the block at the stretch's first send (D4); the
 * no-spoilers line is earned by any selected row past the reader's chapter (D3).
 */
export function buildBookBlock(input: {
  rows: ChapterRow[]
  selected: readonly string[]
  texts: readonly string[]
  currentSection: number | null
  fraction: number | null
}): BookBlock {
  const { rows, texts, currentSection } = input
  const keys = new Set(input.selected)
  const text = assembleBookText(rows, keys, (i) => texts[i] ?? '')
  const here = readerChapter(rows, currentSection)
  const chosen = rows.filter((r) => keys.has(r.key))
  const pct = input.fraction == null ? null : Math.round(input.fraction * 100)
  const at = here ? ` at ${here.label}` : ''
  return {
    text,
    tokens: estimateTokens(text),
    chapterCount: chosen.length,
    whole: rows.length > 0 && chosen.length === rows.length,
    readerChapterLabel: here?.label ?? null,
    extendsPastReader: here !== null && chosen.some((r) => r.firstSection > here.lastSection),
    positionLine:
      pct === null
        ? `The reader is${at || ' somewhere'} in the book.`
        : `The reader is about ${pct}% through the book${at}.`
  }
}
