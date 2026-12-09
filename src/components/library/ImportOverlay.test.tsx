// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ImportProgress } from '@shared/book.types'
import { useLibraryStore } from '@/stores/library.store'
import { ImportOverlay } from './ImportOverlay'

/**
 * The import card's unreadable-metadata note (triage item 47). The flag itself
 * — when it is set and on which events — is decided by
 * `electron/main/services/importer.test.ts`; how long the card stays up, by
 * `src/hooks/useLibrary.test.tsx`.
 */

const NOTE = /couldn’t read this file’s metadata/i

function showJob(extra: Partial<ImportProgress>): void {
  const job: ImportProgress = {
    jobId: 'job-1',
    fileName: 'not-an-epub.epub',
    bookId: 'book-1',
    step: 'done',
    ...extra
  }
  useLibraryStore.setState({ importJobs: { [job.jobId]: job } })
  render(<ImportOverlay />)
}

afterEach(() => {
  cleanup()
  useLibraryStore.setState(useLibraryStore.getInitialState(), true)
})

describe('the unreadable-metadata note', () => {
  it('shows on a finished card whose file could not be read', () => {
    showJob({ metadataUnreadable: true })
    expect(screen.getByText(NOTE)).toBeTruthy()
  })

  it('is absent when the file was read', () => {
    showJob({})
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('gives way to the failure on a failed card', () => {
    showJob({ step: 'error', error: 'Unsupported format', metadataUnreadable: true })
    expect(screen.getByText('Unsupported format')).toBeTruthy()
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('sits beside the duplicate note rather than replacing it', () => {
    showJob({
      metadataUnreadable: true,
      duplicate: {
        existingBookId: 'other',
        existingTitle: 'Dune',
        existingAuthor: null,
        matchType: 'isbn'
      }
    })
    expect(screen.getByText(NOTE)).toBeTruthy()
    expect(screen.getByText(/possible duplicate/i)).toBeTruthy()
  })
})
