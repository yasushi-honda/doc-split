import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MasterSelectField, type MasterItem } from '../MasterSelectField'

vi.mock('../RegisterNewMasterModal', () => ({ RegisterNewMasterModal: () => null }))

// cmdkが要求するがjsdomに無いAPI
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
Element.prototype.scrollIntoView = vi.fn()

const items: MasterItem[] = [
  { id: 'c1', name: '高橋一郎', officialName: '髙橋一郎' },
  { id: 'c2', name: '高橋一郎' },
  { id: 'a', name: '沢村恵', officialName: '澤村惠' },
]

const trigger = () => screen.getByRole('combobox', { expanded: false })

describe('MasterSelectField の正式表記', () => {
  it('閉じた状態は正式表記で表示する', () => {
    render(<MasterSelectField type="customer" value="沢村恵" items={items} onChange={vi.fn()} />)
    expect(trigger().textContent).toContain('澤村惠')
  })

  it('同名がいてもselectedIdがあれば本人の表記を出す', () => {
    render(<MasterSelectField type="customer" value="高橋一郎" selectedId="c1" items={items} onChange={vi.fn()} />)
    expect(trigger().textContent).toContain('髙橋一郎')
  })

  it('同名がいてselectedIdが無ければ保存名のまま', () => {
    render(<MasterSelectField type="customer" value="高橋一郎" items={items} onChange={vi.fn()} />)
    expect(trigger().textContent).toContain('高橋一郎')
  })

  it('selectedIdのマスターが無ければ、同名が1人でも保存名のまま', () => {
    render(<MasterSelectField type="customer" value="沢村恵" selectedId="deleted" items={items} onChange={vi.fn()} />)
    expect(trigger().textContent).not.toContain('澤村惠')
  })

  it('空白の有無が違っても本人の正式表記を出す', () => {
    render(<MasterSelectField type="customer" value="沢村 恵" selectedId="a" items={items} onChange={vi.fn()} />)
    expect(trigger().textContent).toContain('澤村惠')
  })

  it.each(['沢村', '澤村'])('入力「%s」で正式表記の候補が残る', (text) => {
    render(<MasterSelectField type="customer" value="" items={items} onChange={vi.fn()} />)
    fireEvent.click(trigger())
    fireEvent.change(screen.getByPlaceholderText('利用者を検索...'), { target: { value: text } })
    expect(screen.queryByText('澤村惠')).not.toBeNull()
  })

  it('表示が同じ別人を、キーボードで選び分けられる', () => {
    const onChange = vi.fn()
    const twins: MasterItem[] = [
      { id: 'x', name: '別名', officialName: '同じ表示' },
      { id: 'y', name: '同じ表示' },
    ]
    render(<MasterSelectField type="customer" value="" items={twins} onChange={onChange} />)
    fireEvent.click(trigger())
    const input = screen.getByPlaceholderText('利用者を検索...')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('同じ表示', twins[1])
  })

  it('選んだときonChangeに渡す値は保存名(name)のまま', () => {
    const onChange = vi.fn()
    render(<MasterSelectField type="customer" value="" items={items} onChange={onChange} />)
    fireEvent.click(trigger())
    fireEvent.click(screen.getByText('澤村惠'))
    expect(onChange).toHaveBeenCalledWith('沢村恵', items[2])
  })
})
