/**
 * CsvImportModal: 外字(私用領域)・置換文字を含む行の警告(かなめ様の相談⑤・Issue #1263)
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

async function uploadCsv(csv: string) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  const file = new File([csv], 'customers.csv', { type: 'text/csv' })
  Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.resolve(new TextEncoder().encode(csv).buffer) })
  fireEvent.change(input, { target: { files: [file] } })
}

const renderModal = () =>
  render(<CsvImportModal type="customer" isOpen onClose={() => {}} onImport={vi.fn()} existingRecords={[]} />)

describe('CsvImportModal 外字・置換文字の警告', () => {
  beforeEach(() => {
    mockCheckCustomers.mockReset()
    // 既存との重複なし(全行が新規追加としてプレビューに出る)
    mockCheckCustomers.mockImplementation(async (items: unknown[]) =>
      items.map(csvData => ({ csvData, existingData: null, isDuplicate: false }))
    )
  })

  it('外字(私用領域)を含む行があると、警告を出し、取込のプレビューも続ける', async () => {
    renderModal()
    await uploadCsv('顧客名,フリガナ\n山田郎,ヤマダタロウ\n鈴木花子,スズキハナコ\n')
    await waitFor(() => expect(screen.getByText('名前を正しく読み取れていない行があります')).toBeDefined())
    expect(screen.getByText(/外字\(特殊な文字\)を含む行が1行あります/)).toBeDefined()
    expect(screen.queryByText(/「�」になっている/)).toBeNull()
    // 取込自体は止めない(2行ともプレビューに出る)
    await waitFor(() => expect(screen.getByText(/鈴木花子/)).toBeDefined())
  })

  it('置換文字(U+FFFD)を含む行があっても、UTF-8のCSV全体は化けず、警告が出る', async () => {
    renderModal()
    await uploadCsv('顧客名,フリガナ\n山田�郎,ヤマダタロウ\n鈴木花子,スズキハナコ\n')
    await waitFor(() => expect(screen.getByText(/変換できずに「�」になっている文字を含む行が1行あります/)).toBeDefined())
    await waitFor(() => expect(screen.getByText(/鈴木花子/)).toBeDefined())
  })

  it('問題のないCSVでは警告を出さない', async () => {
    renderModal()
    await uploadCsv('顧客名,フリガナ\n山田太郎,ヤマダタロウ\n')
    await waitFor(() => expect(screen.getByText(/山田太郎/)).toBeDefined())
    expect(screen.queryByText('名前を正しく読み取れていない行があります')).toBeNull()
  })
})
