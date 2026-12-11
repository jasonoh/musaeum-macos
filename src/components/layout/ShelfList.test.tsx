// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useNASStore } from '@/stores/nas.store'
import { nasStatus } from '../../../test/helpers/nas'
import { ShelfList } from './ShelfList'

/**
 * The inline name field holds the focus from the moment it opens, so `+`, a
 * name, then Enter is one gesture. It did that through `autoFocus` until Sonar
 * S9379 (2026-12-11); now a callback ref focuses it at attach.
 */

beforeEach(() => {
  useNASStore.setState({ status: nasStatus('connected') })
})

afterEach(cleanup)

describe('the new-shelf field', () => {
  it('has the focus as soon as it opens', () => {
    render(<ShelfList />)
    fireEvent.click(screen.getAllByRole('button', { name: 'New shelf' })[0]!)
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Shelf name' }))
  })
})
