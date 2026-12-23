import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const mockMutate = vi.fn()
const customers = [
  { id: 'c1', name: '沢村恵', furigana: 'サワムラメグミ' },
  { id: 'c2', name: '吉村次郎', furigana: 'ヨシムラジロウ', careManagerName: '担当甲' },
]
vi.mock('@/hooks/useMasters', () => ({
  useCustomers: () => ({ data: customers, isError: false }),
  useCareManagers: () => ({ data: [{ id: 'm1', name: '担当甲' }] }),
}))
vi.mock('@/hooks/useKaipokeImport', () => ({ useKaipokeImport: () => ({ mutateAsync: mockMutate, isPending: false }) }))

import { KaipokeImportPage } from '../KaipokeImportPage'

const CSV = [
  '利用者名,利用者カナ,利用者状態,備考',
  '澤村　惠,サワムラ　メグミ,利用中,秘密の備考',
  '\uE000村　次郎,ヨシムラ　ジロウ,利用中,',
  '新規　花子,シンキ　ハナコ,利用中,',
  '停止　太郎,テイシ　タロウ,利用停止,',
].join('\n')

async function upload(csv = CSV) {
  render(<MemoryRouter><KaipokeImportPage /></MemoryRouter>)
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  const file = new File([csv], 'kaipoke.csv', { type: 'text/csv' })
  Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.resolve(new TextEncoder().encode(csv).buffer) })
  fireEvent.change(input, { target: { files: [file] } })
  await screen.findByRole('group', { name: '区分' })
}

async function confirmImport() {
  fireEvent.click(screen.getByRole('button', { name: '取り込む' }))
  const dialog = await screen.findByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: '取り込む' }))
  await waitFor(() => expect(mockMutate).toHaveBeenCalled())
  const { preview } = mockMutate.mock.calls[0]![0] as { preview: { action: string; row: { name: string } }[] }
  return preview.filter(p => p.action !== 'none').map(p => p.row.name)
}

beforeEach(() => {
  mockMutate.mockReset()
  mockMutate.mockResolvedValue({ added: 1, updated: 0, changed: [], failed: [], careManagerSkipped: [] })
})

describe('KaipokeImportPage', () => {
  it('要確認を最初に開き、読めない字は□で見せて、名前を直すまで選べない', async () => {
    await upload()
    const card = screen.getByRole('listitem', { name: '□村　次郎' })
    expect((within(card).getByRole('radio', { name: /登録済み「吉村次郎」?/ }) as HTMLInputElement).disabled).toBe(true)
    fireEvent.change(within(card).getByRole('textbox', { name: '正しい名前を入力' }), { target: { value: '吉邨次郎' } })
    const radio = within(card).getByRole('radio', { name: /担当: 担当甲/ }) as HTMLInputElement
    expect(radio.disabled).toBe(false)
    fireEvent.click(radio)
    expect(within(card).getByText('正式表記を「吉邨次郎」にします')).toBeDefined()
  })

  it('既定では更新と新規だけが対象で、利用停止は含まない', async () => {
    await upload()
    expect(await confirmImport()).toEqual(['澤村　惠', '新規　花子'])
  })

  it('選択をすべて外し、検索した利用停止の1人だけを取り込める', async () => {
    await upload()
    fireEvent.click(screen.getByRole('button', { name: '選択をすべて外す' }))
    fireEvent.change(screen.getByRole('textbox', { name: '名前で検索' }), { target: { value: 'ていし' } })
    fireEvent.click(screen.getByRole('checkbox', { name: '停止　太郎を取り込む' }))
    expect(await confirmImport()).toEqual(['停止　太郎'])
  })

  it('カイポケ以外のファイルは理由を出して読まない', async () => {
    render(<MemoryRouter><KaipokeImportPage /></MemoryRouter>)
    const csv = '利用者名,フリガナ\n田中,タナカ\n'
    const file = new File([csv], 'x.csv')
    Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.resolve(new TextEncoder().encode(csv).buffer) })
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } })
    expect(await screen.findByText(/カイポケから出力したCSVではないようです/)).toBeDefined()
  })
})
