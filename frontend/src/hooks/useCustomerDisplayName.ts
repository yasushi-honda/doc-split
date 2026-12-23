/**
 * 利用者名の表示(ADR-0034)。正式表記があればそれを、無ければ保存名を返す。
 * useCustomers()のキャッシュを共有する。行コンポーネントへはpropで渡すこと。
 */
import { useMemo } from 'react'
import { useCustomers } from '@/hooks/useMasters'
import { formatCustomerNameForDisplay } from '@/lib/documentUtils'
import { buildOfficialNameResolver, type OfficialNameResolver } from '@shared/customerOfficialName'

export type CustomerDisplayName = (
  customerId: string | null | undefined,
  customerName: string | null | undefined
) => string

export function useOfficialNameResolver(enabled = true): OfficialNameResolver {
  const { data: customers } = useCustomers({ enabled })
  return useMemo(() => buildOfficialNameResolver(customers ?? []), [customers])
}

export function useCustomerDisplayName(enabled = true): CustomerDisplayName {
  const resolve = useOfficialNameResolver(enabled)
  return useMemo<CustomerDisplayName>(
    () => (id, name) => formatCustomerNameForDisplay(resolve(id, name) ?? name),
    [resolve]
  )
}
