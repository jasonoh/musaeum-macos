// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthorsField } from './AuthorsField'

afterEach(cleanup)

function mount(value: string) {
  const onChange = vi.fn()
  const onValidityChange = vi.fn()
  render(<AuthorsField value={value} onChange={onChange} onValidityChange={onValidityChange} />)
  return { onChange, onValidityChange }
}

const input = (n: number) => screen.getByLabelText(`Author ${n}`) as HTMLInputElement

describe('AuthorsField', () => {
  it('splits the stored value into one row per name, and does not report on mount (AC22)', () => {
    const { onChange } = mount('Smith and Wesson')
    expect([input(1).value, input(2).value]).toEqual(['Smith', 'Wesson'])
    expect(onChange).not.toHaveBeenCalled()
  })

  it('reports the joined string as a name is typed', () => {
    const { onChange } = mount('A & B')
    fireEvent.change(input(2), { target: { value: 'Bee' } })
    expect(onChange).toHaveBeenLastCalledWith('A & Bee')
  })

  it('drops a removed name, and the last removal reports an empty author', () => {
    const { onChange } = mount('A & B')
    fireEvent.click(screen.getByRole('button', { name: 'Remove author 1' }))
    expect(onChange).toHaveBeenLastCalledWith('B')
    fireEvent.click(screen.getByRole('button', { name: 'Remove author 1' }))
    expect(onChange).toHaveBeenLastCalledWith('')
    expect(input(1).value).toBe('')
  })

  it('adds and focuses a row on Enter, without bubbling a submit', () => {
    mount('A')
    const notPrevented = fireEvent.keyDown(input(1), { key: 'Enter' })
    expect(notPrevented).toBe(false)
    expect(document.activeElement).toBe(input(2))
  })

  it('replaces a row with the names of a pasted list', () => {
    const { onChange } = mount('X')
    fireEvent.paste(input(1), { clipboardData: { getData: () => 'A; B' } })
    expect(onChange).toHaveBeenLastCalledWith('A & B')
    expect([input(1).value, input(2).value]).toEqual(['A', 'B'])
  })

  it('explains a name that reads as two, and reports invalid until it is fixed (AC21)', () => {
    const { onValidityChange } = mount('A')
    fireEvent.change(input(1), { target: { value: 'Barnes & Noble' } })
    expect(screen.getByText(/would be read as several names/)).toBeTruthy()
    expect(onValidityChange).toHaveBeenLastCalledWith(false)
    fireEvent.change(input(1), { target: { value: 'Barnes' } })
    expect(onValidityChange).toHaveBeenLastCalledWith(true)
  })
})
