/**
 * 同名のマスターがある一覧で、絞り込み後に無関係な行が残らないことを確認する
 * (行の key に名前を使うと重複し、React が古い行を消し残す)
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const { update, mutation, list, sameName } = vi.hoisted(() => {
  const update = vi.fn()
  const mutation = () => ({ mutateAsync: update, isPending: false })
  const list = (data: unknown[]) => () => ({ data, isLoading: false, isError: false })

  const sameName = (extra: object = {}) => [
    { id: 'a', name: '同名マスター', ...extra },
    { id: 'b', name: '同名マスター', ...extra },
    { id: 'c', name: '別のマスター', ...extra },
  ]
  return { update, mutation, list, sameName }
})

vi.mock('@/hooks/useMasters', () => ({
  useCustomers: list([]),
  useDocumentTypes: list(sameName({ keywords: [] })),
  useOffices: list(sameName()),
  useCareManagers: list(sameName()),
  useAddCustomer: mutation,
  useUpdateCustomer: mutation,
  useDeleteCustomer: mutation,
  useBulkImportCustomersWithActions: mutation,
  useAddDocumentType: mutation,
  useUpdateDocumentType: mutation,
  useDeleteDocumentType: mutation,
  useBulkImportDocumentTypesWithActions: mutation,
  useAddOffice: mutation,
  useUpdateOffice: mutation,
  useDeleteOffice: mutation,
  useBulkImportOfficesWithActions: mutation,
  useAddCareManager: mutation,
  useUpdateCareManager: mutation,
  useDeleteCareManager: mutation,
  useBulkImportCareManagersWithActions: mutation,
  checkCustomerDuplicate: vi.fn(),
  checkOfficeDuplicate: vi.fn(),
  DuplicateError: class extends Error {},
  ShortMasterRejectedError: class extends Error {},
  MasterEditError: class extends Error {},
}))
vi.mock('@/hooks/useSettings', () => ({
  useSettings: () => ({ data: undefined, isLoading: false }),
  useUpdateSettings: mutation,
}))
vi.mock('@/hooks/useMasterAlias', () => ({
  useMasterAlias: () => ({ syncAliases: vi.fn(), isProcessing: false }),
}))
vi.mock('@/components/CsvImportModal', () => ({ CsvImportModal: () => null }))

import { MastersPage } from '../MastersPage'

const bodyRows = () => within(screen.getAllByRole('rowgroup')[1]!).getAllByRole('row')

describe('MastersPage: 同名マスターがある一覧の絞り込み', () => {
  afterEach(cleanup)

  it.each(['書類種別', '事業所', 'ケアマネ'])('%s: 絞り込みと消去を繰り返しても行が正しい', (tab) => {
    render(<MastersPage />, { wrapper: MemoryRouter })
    fireEvent.mouseDown(screen.getByRole('tab', { name: tab }))
    const input = screen.getByPlaceholderText(/検索/)
    const type = (value: string) => fireEvent.change(input, { target: { value } })

    for (let i = 0; i < 2; i++) {
      type('別の')
      expect(bodyRows()).toHaveLength(1)
      type('')
      expect(bodyRows()).toHaveLength(3)
    }
    type('別の')
    expect(bodyRows()).toHaveLength(1)
  })

  it.each(['書類種別', '事業所', 'ケアマネ'])('%s: 保存に失敗したら編集画面に理由を出す', async (tab) => {
    update.mockRejectedValueOnce(new Error('boom'))
    render(<MastersPage />, { wrapper: MemoryRouter })
    fireEvent.mouseDown(screen.getByRole('tab', { name: tab }))
    fireEvent.click(within(bodyRows()[0]!).getAllByRole('button')[0]!)
    fireEvent.click(screen.getByRole('button', { name: /保存|更新/ }))
    expect((await screen.findByRole('alert')).textContent).toBe('更新に失敗しました')
    expect(screen.queryByRole('dialog')).not.toBeNull()
  })
})
