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

  it('選んだときonChangeに渡す値は保存名(name)のまま', () => {
    const onChange = vi.fn()
    render(<MasterSelectField type="customer" value="" items={items} onChange={onChange} />)
    fireEvent.click(trigger())
    fireEvent.click(screen.getByText('澤村惠'))
    expect(onChange).toHaveBeenCalledWith('沢村恵', items[2])
  })
})
