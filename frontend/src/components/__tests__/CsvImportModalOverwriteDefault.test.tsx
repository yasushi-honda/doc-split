/**
 * CsvImportModal: 部分一致行の「上書き」既定ON(クライアント要望 2026-10-27)と、
 * 同名が曖昧な行では上書きを既定にしない安全側の挙動(codex review P1指摘)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const mockCheckCustomers = vi.fn()
vi.mock('@/hooks/useMasters', () => ({
  checkCustomerDuplicatesWithDetails: (...a: unknown[]) => mockCheckCustomers(...a),
  checkOfficeDuplicatesWithDetails: vi.fn(),
  checkCareManagerDuplicatesWithDetails: vi.fn(),
  checkDocumentTypeDuplicatesWithDetails: vi.fn(),
}))

import { CsvImportModal } from '../CsvImportModal'

const CSV = '顧客名,フリガナ\n田中太郎,タナカタロウ\n'

async function uploadCsv(csv: string) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  const file = new File([csv], 'customers.csv', { type: 'text/csv' })
  // jsdomのFileにはtext()/arrayBuffer()が無いため補う
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(csv) })
  Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.resolve(new TextEncoder().encode(csv).buffer) })
  fireEvent.change(input, { target: { files: [file] } })
}

const partial = (id: string, sameNameExistingCount = 1) => ({
  csvData: { name: '田中太郎', furigana: 'タナカタロウ', careManagerName: '', notes: '', aliases: '' },
  existingData: { id, name: '田中太郎', furigana: 'タナカ', careManagerName: '', notes: '', aliases: '' },
  isDuplicate: true,
  sameNameExistingCount,
})

describe('CsvImportModal 上書き既定', () => {
  beforeEach(() => mockCheckCustomers.mockReset())

  it('同名の既存が1件だけなら、部分一致行は上書きが既定ONになる', async () => {
    mockCheckCustomers.mockResolvedValue([partial('cust-1')])
    render(
      <CsvImportModal
        type="customer"
        isOpen
        onClose={() => {}}
        onImport={vi.fn()}
        existingRecords={[{ id: 'cust-1', name: '田中太郎' }]}
      />
    )
    await uploadCsv(CSV)
    await waitFor(() => expect(screen.getByText(/1件上書き選択/)).toBeDefined())
  })

  it('照合時の既存データに同名が複数あるときは、画面キャッシュの件数によらず上書きを既定にしない(別人の誤上書き防止)', async () => {
    mockCheckCustomers.mockResolvedValue([partial('cust-2', 2)])
    render(
      <CsvImportModal
        type="customer"
        isOpen
        onClose={() => {}}
        onImport={vi.fn()}
        existingRecords={[{ id: 'cust-1', name: '田中太郎' }]}
      />
    )
    await uploadCsv(CSV)
    await waitFor(() => expect(screen.getByText('部分一致（差分あり・上書き候補）')).toBeDefined())
    expect(screen.queryByText(/件上書き選択/)).toBeNull()
  })

  it('CSV内に同名の行が複数あるときは、上書きを既定にしない', async () => {
    mockCheckCustomers.mockResolvedValue([partial('cust-1'), partial('cust-1')])
    render(
      <CsvImportModal
        type="customer"
        isOpen
        onClose={() => {}}
        onImport={vi.fn()}
        existingRecords={[{ id: 'cust-1', name: '田中太郎' }]}
      />
    )
    await uploadCsv('顧客名,フリガナ\n田中太郎,タナカタロウ\n田中太郎,タナカタロウ\n')
    await waitFor(() => expect(screen.getByText('部分一致（差分あり・上書き候補）')).toBeDefined())
    expect(screen.queryByText(/件上書き選択/)).toBeNull()
  })

  it('ID一致行と同名のID無し行が同じ既存レコードを狙うとき、ID無し行は上書きを既定にしない', async () => {
    mockCheckCustomers.mockResolvedValue([partial('cust-1')])
    render(
      <CsvImportModal
        type="customer"
        isOpen
        onClose={() => {}}
        onImport={vi.fn()}
        existingRecords={[{ id: 'cust-1', name: '田中太郎' }]}
      />
    )
    await uploadCsv('id,顧客名,フリガナ\ncust-1,田中花子,タナカハナコ\n,田中太郎,タナカタロウ\n')
    // ID一致行の上書き(1件)だけが選択され、ID無し行(部分一致)は上書き選択されない
    await waitFor(() => expect(screen.getAllByText(/件上書き選択/)).toHaveLength(1))
  })
})

describe('CsvImportModal 正式表記(ADR-0034)', () => {
  beforeEach(() => mockCheckCustomers.mockReset())

  const OLD_CSV = '顧客名,フリガナ\n澤村惠,サワムラメグミ\n'
  const row = (over: Record<string, unknown> = {}, existing: Record<string, unknown> = {}) => ({
    csvData: {
      name: '沢村恵', originalName: '澤村惠', furigana: 'サワムラメグミ',
      careManagerName: '', notes: '', aliases: '', ...over,
    },
    existingData: {
      id: 'cust-1', name: '沢村恵', furigana: 'サワムラメグミ',
      careManagerName: '', notes: '', aliases: '澤村惠', officialName: '', ...existing,
    },
    isDuplicate: true,
    sameNameExistingCount: 1,
    sameReadingExisting: true,
  })

  async function importCsv(rows: unknown[], csv = OLD_CSV, before?: () => void) {
    mockCheckCustomers.mockResolvedValue(rows)
    const onImport = vi.fn().mockResolvedValue({
      added: 0, overwritten: 0, skipped: 0, skippedNames: [], failedNames: [], officialNameRejected: [],
    })
    render(<CsvImportModal type="customer" isOpen onClose={() => {}} onImport={onImport} existingRecords={[]} />)
    await uploadCsv(csv)
    const button = await screen.findByRole('button', { name: /件追加/ })
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
    before?.()
    fireEvent.click(button)
    await waitFor(() => expect(onImport).toHaveBeenCalled())
    return onImport.mock.calls[0]?.[0] as { data: Record<string, unknown>; action: string; officialNameOnly?: boolean }[]
  }

  const clickCheckbox = (index: number) => () => fireEvent.click(screen.getAllByRole('checkbox')[index]!)

  it('正式表記だけが未設定の行は上書きが既定で、officialNameOnlyで送る', async () => {
    const [item] = await importCsv([row()])
    expect(item).toMatchObject({ action: 'overwrite', officialNameOnly: true, data: { officialName: '澤村惠' } })
  })

  it('その行のチェックを外すと skip(別人として追加しない)', async () => {
    // 0番は「全て上書き」、1番が行のチェックボックス
    const [item] = await importCsv([row()], OLD_CSV, clickCheckbox(1))
    expect(item?.action).toBe('skip')
  })

  it('「全て上書き」を外しても skip', async () => {
    const [item] = await importCsv([row()], OLD_CSV, clickCheckbox(0))
    expect(item?.action).toBe('skip')
  })

  it('登録済みの値と同じなら完全一致のまま', async () => {
    const [item] = await importCsv([row({}, { officialName: '澤村惠' })])
    expect(item?.action).toBe('skip')
    expect(item?.officialNameOnly).toBeFalsy()
  })

  it('新字体のCSVでは、登録済みの正式表記を変えない', async () => {
    const [item] = await importCsv(
      [row({ originalName: '沢村恵' }, { officialName: '澤村惠' })],
      '顧客名,フリガナ\n沢村恵,サワムラメグミ\n'
    )
    expect(item?.action).toBe('skip')
    expect(item?.data.officialName).toBeUndefined()
  })

  it('半角カナのフリガナでも正式表記が付く', async () => {
    const [item] = await importCsv([row({ furigana: 'ｻﾜﾑﾗﾒｸﾞﾐ' })])
    expect(item?.data.officialName).toBe('澤村惠')
  })

  it('フリガナが食い違う行には付けず、手入力の一覧に出す', async () => {
    const [item] = await importCsv([row({ furigana: 'ベツノヨミ' })])
    expect(item?.data.officialName).toBeUndefined()
    await waitFor(() => expect(screen.getByText(/正式表記を手入力していただく行/)).toBeDefined())
  })

  it('同名の既存が複数の完全一致行は、追加に変わらない', async () => {
    const [item] = await importCsv([{ ...row(), sameNameExistingCount: 2 }])
    expect(item?.action).toBe('skip')
    expect(item?.data.officialName).toBeUndefined()
  })

  it('CSV内の同名2行+既存1人で同じ読みなら、どちらも追加しない', async () => {
    const items = await importCsv(
      [row({}, { aliases: '' }), row({}, { aliases: '' })],
      OLD_CSV + '澤村惠,サワムラメグミ\n'
    )
    expect(items.map((i) => i.action)).toEqual(['skip', 'skip'])
  })

  const possible = {
    csvData: { name: '沢邨恵', originalName: '沢邨恵', furigana: 'サワムラメグミ', careManagerName: '', notes: '', aliases: '' },
    existingData: null,
    isDuplicate: false,
    sameNameExistingCount: 0,
    possibleSamePerson: [{ id: 'cust-1', name: '沢村恵', officialName: '' }],
  }

  it('フリガナが同じ利用者がいる行は、既定で取り込まない', async () => {
    const items = await importCsv([row(), possible], OLD_CSV + '沢邨恵,サワムラメグミ\n')
    expect(items.map((i) => i.action)).toEqual(['overwrite', 'skip'])
    expect(screen.getByText(/正式表記を手入力していただく行/)).toBeDefined()
  })

  it('チェックすれば新規追加できる', async () => {
    const [item] = await importCsv([possible], '顧客名,フリガナ\n沢邨恵,サワムラメグミ\n', clickCheckbox(0))
    expect(item?.action).toBe('add')
  })

  it('フリガナが全行で空のCSVは注意を出す', async () => {
    mockCheckCustomers.mockResolvedValue([{ ...possible, possibleSamePerson: undefined }])
    render(<CsvImportModal type="customer" isOpen onClose={() => {}} onImport={vi.fn()} existingRecords={[]} />)
    await uploadCsv('顧客名\n沢邨恵\n')
    await waitFor(() => expect(screen.getByText(/フリガナの列が読み取れません/)).toBeDefined())
  })

  it('CSVが半角カナで保存値が全角カナでも、正式表記だけの差分として扱う', async () => {
    const [item] = await importCsv([row({ furigana: 'ｻﾜﾑﾗﾒｸﾞﾐ' })], OLD_CSV, clickCheckbox(1))
    expect(item).toMatchObject({ action: 'skip', officialNameOnly: true })
  })

  it('旧字体の行でフリガナが食い違う場合は、既定で上書きしない(再取込で付いてしまわないように)', async () => {
    const [item] = await importCsv([row({ furigana: 'ベツノヨミ' })])
    expect(item?.action).toBe('skip')
  })

  it('新規追加の行は、保存される正式表記をプレビューに出す', async () => {
    const [item] = await importCsv([
      { csvData: row().csvData, existingData: null, isDuplicate: false, sameNameExistingCount: 0 },
    ], OLD_CSV, () => expect(screen.getByRole('cell', { name: '澤村惠' })).toBeDefined())
    expect(item?.action).toBe('add')
  })

  it('ID一致の行で、保存済みの別表記が文字列でも取り込める', async () => {
    const onImport = vi.fn()
    render(
      <CsvImportModal
        type="customer"
        isOpen
        onClose={() => {}}
        onImport={onImport}
        existingRecords={[{ id: 'cust-1', name: '沢村恵', aliases: '澤村惠' } as never]}
      />
    )
    mockCheckCustomers.mockResolvedValue([])
    await uploadCsv('id,顧客名,フリガナ\ncust-1,澤村惠,サワムラメグミ\n')
    await waitFor(() => expect(screen.getByText('IDが一致（既存データを更新）')).toBeDefined())
  })

  it('ID一致の行でも、保存値が変わらないフリガナの表記差は正式表記だけの差分にする', async () => {
    mockCheckCustomers.mockResolvedValue([])
    const onImport = vi.fn().mockResolvedValue({
      added: 0, overwritten: 1, skipped: 0, skippedNames: [], failedNames: [],
    })
    render(
      <CsvImportModal
        type="customer"
        isOpen
        onClose={() => {}}
        onImport={onImport}
        existingRecords={[{ id: 'cust-1', name: '沢村恵', furigana: 'サワムラメグミ', aliases: ['澤村惠'] } as never]}
      />
    )
    await uploadCsv('id,顧客名,フリガナ\ncust-1,澤村惠,ｻﾜﾑﾗﾒｸﾞﾐ\n')
    fireEvent.click(await screen.findByRole('button', { name: /件上書き/ }))
    await waitFor(() => expect(onImport).toHaveBeenCalled())
    expect(onImport.mock.calls[0]?.[0][0]).toMatchObject({ officialNameOnly: true, data: { officialName: '澤村惠' } })
  })

  it('追加になる行は、同名が複数でも保存される正式表記を出す', async () => {
    await importCsv(
      [{ ...row({ furigana: 'ベツノヨミ' }, { aliases: '' }), sameNameExistingCount: 2, sameReadingExisting: false }],
      OLD_CSV,
      () => expect(screen.getByRole('cell', { name: '澤村惠' })).toBeDefined()
    )
  })
})
