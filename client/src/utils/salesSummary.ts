export type MethodBuckets = {
  CASH: number
  CARD: number
  DEPOSIT: number
  CREDIT: number
  PENDING: number
}

const EMPTY_BUCKETS: MethodBuckets = {
  CASH: 0,
  CARD: 0,
  DEPOSIT: 0,
  CREDIT: 0,
  PENDING: 0,
}

export function normalizeSalesByMethod(byMethod?: Record<string, number> | null): MethodBuckets {
  const src = byMethod || {}
  return {
    CASH: Number(src.CASH || 0),
    CARD: Number(src.CARD || 0),
    DEPOSIT: Number(src.DEPOSIT || 0),
    CREDIT: Number(src.CREDIT || 0),
    PENDING: Number(src.PENDING || 0),
  }
}

export function sumMethodBuckets(buckets: MethodBuckets) {
  return buckets.CASH + buckets.CARD + buckets.DEPOSIT + buckets.CREDIT + buckets.PENDING
}

export function resolveSaleMethodBucket(sale: {
  payment_method?: string | null
  is_credit?: number | null
  status?: string | null
  pending_payment_method?: string | null
}) {
  const status = String(sale.status || '').toUpperCase()
  const method = String(sale.payment_method || '').toUpperCase()
  if (method === 'CREDIT' || Number(sale.is_credit || 0) === 1) return 'CREDIT'
  if (status === 'PENDING_PAYMENT' || method === 'PENDING') {
    const planned = String(sale.pending_payment_method || '').toUpperCase()
    if (planned === 'CREDIT' || planned === 'CARD' || planned === 'DEPOSIT' || planned === 'CASH') return planned
    return 'PENDING'
  }
  if (method === 'TRANSFER') return 'DEPOSIT'
  if (method === 'CASH' || method === 'CARD' || method === 'DEPOSIT') return method
  return 'OTHER'
}

export function aggregateSalesByMethod(
  sales: Array<{
    total?: number
    status?: string | null
    payment_method?: string | null
    is_credit?: number | null
    pending_payment_method?: string | null
  }>,
  statusFilter: 'ACTIVE' | 'CANCELLED' | 'ALL' = 'ACTIVE'
) {
  const buckets = { ...EMPTY_BUCKETS }
  for (const sale of sales) {
    const status = String(sale.status || 'COMPLETED').toUpperCase()
    const total = Number(sale.total || 0)
    if (statusFilter === 'ACTIVE' && status === 'CANCELLED') continue
    if (statusFilter === 'CANCELLED' && status !== 'CANCELLED') continue
    const amount = statusFilter === 'CANCELLED' ? total : (status === 'CANCELLED' ? 0 : total)
    if (amount <= 0) continue
    const bucket = resolveSaleMethodBucket(sale)
    if (bucket === 'OTHER') continue
    if (bucket in buckets) buckets[bucket as keyof MethodBuckets] += amount
  }
  return buckets
}