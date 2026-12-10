export type SaleItemTrackingFields = {
  imei?: string | null
  serial?: string | null
}

export type SaleItemTrackingTag = {
  kind: 'IMEI' | 'SERIE'
  label: string
  value: string
}

export function getSaleItemTrackingTags(item: SaleItemTrackingFields): SaleItemTrackingTag[] {
  const tags: SaleItemTrackingTag[] = []
  const imei = String(item.imei || '').trim()
  const serial = String(item.serial || '').trim()
  if (imei) tags.push({ kind: 'IMEI', label: 'IMEI', value: imei })
  if (serial) tags.push({ kind: 'SERIE', label: 'Serie', value: serial })
  return tags
}

export function formatSaleItemTrackingDetail(item: SaleItemTrackingFields): string | null {
  const tags = getSaleItemTrackingTags(item)
  if (tags.length === 0) return null
  return tags.map(tag => `${tag.label}: ${tag.value}`).join(' · ')
}