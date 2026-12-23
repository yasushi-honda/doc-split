import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

vi.mock('@/hooks/useMasters', () => ({
  checkCustomerDuplicatesWithDetails: vi.fn(),
  checkOfficeDuplicatesWithDetails: vi.fn(),
  checkCareManagerDuplicatesWithDetails: vi.fn(),
  checkDocumentTypeDuplicatesWithDetails: vi.fn(),
}))

import { CsvImportModal } from '../CsvImportModal'

describe('CsvImportModal: カイポケ形式のファイル', () => {
  it('専用画面へ案内し、取り込んだ場合の文字の注意は出さない', async () => {
    render(<CsvImportModal type="customer" isOpen onClose={() => {}} onImport={vi.fn()} existingRecords={[]} />)
    const csv = '利用者名,利用者カナ,利用者状態\n\uE000田,タ,利用中\n'
    const file = new File([csv], 'k.csv')
    Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.resolve(new TextEncoder().encode(csv).buffer) })
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } })
    expect(await screen.findByRole('link', { name: 'カイポケから取り込む' })).toBeDefined()
    expect(screen.queryByText('文字を正しく読み取れていない行があります')).toBeNull()
  })
})
