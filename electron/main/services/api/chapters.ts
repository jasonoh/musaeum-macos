import { estimateTokens } from '@ask/book-cost'
import { assembleBookText } from '@ask/book-chapters'
import { describeFigureSource } from '@ask/figures-text'
import type { ModelFigures } from '@shared/ai-figures.types'
import type { BookSections } from '../book-sections'
import { rowsAndTexts } from './ask-book'

/**
 * `GET /api/books/{id}/ask/chapters` — the payload (phone book rung, slice 3a,
 * `docs/superpowers/specs/2026-12-12-phone-ask-book-design.md` P2, P6).
 *
 * **Its own module, not `shape.ts`:** `shape.test.ts` pins that file's import
 * list to two lines (AC16, the read path never touches the NAS). This one is
 * pure too — its only imports are shared pure modules and a type — but it
 * needs the chapter builder and the figures sentence, which that list is not
 * the place for.
 */

export interface ChapterWireRow {
  key: string
  label: string
  href: string
  tokens: number
}

export interface ChaptersPayload {
  chapters: ChapterWireRow[]
  model: string | null
  figures: {
    contextWindow: number | null
    inputPerMTok: number | null
    outputPerMTok: number | null
    cachedInputPerMTok: number | null
  } | null
  priceSource: string | null
  isLocal: boolean
  thresholdUsd: number
}

export function chaptersPayload(input: {
  sections: BookSections
  model: string | null
  /** null when no model is set */
  figures: ModelFigures | null
  isLocal: boolean
  thresholdUsd: number
  now: number
}): ChaptersPayload {
  // The send rebuilds its rows through the same function, so a picked key is a sent key.
  const { sections } = input.sections
  const { rows, texts } = rowsAndTexts(input.sections)
  const chapters = rows.map((row) => ({
    key: row.key,
    label: row.label,
    href: sections[row.firstSection]!.href,
    tokens: estimateTokens(assembleBookText([row], new Set([row.key]), (i) => texts[i]!))
  }))

  // A model with no figures at all (`source: 'none'`) says nothing a phone can
  // price with, so it is reported as no figures, never as four nulls.
  const f = input.model && input.figures && input.figures.source !== 'none' ? input.figures : null
  return {
    chapters,
    model: input.model,
    figures: f && {
      contextWindow: f.contextWindow,
      inputPerMTok: f.inputPerMTok,
      outputPerMTok: f.outputPerMTok,
      cachedInputPerMTok: f.cachedInputPerMTok
    },
    priceSource: f ? describeFigureSource(f, input.now) : null,
    isLocal: input.isLocal,
    thresholdUsd: input.thresholdUsd
  }
}
