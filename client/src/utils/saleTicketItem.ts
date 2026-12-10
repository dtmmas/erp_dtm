import type { jsPDF } from 'jspdf'
import { formatSaleItemTrackingDetail, type SaleItemTrackingFields } from './saleItemDetail'

function pushWrappedLines(lines: string[], text: string, maxLen = 56) {
  const normalized = String(text || '').trim()
  if (!normalized) return
  if (normalized.length <= maxLen) {
    lines.push(normalized)
    return
  }
  for (let i = 0; i < normalized.length; i += maxLen) {
    lines.push(normalized.slice(i, i + maxLen))
  }
}

export type SaleItemDetailFields = SaleItemTrackingFields & {
  product_code?: string | null
  productCode?: string | null
  batch_no?: string | null
  batchNo?: string | null
  expiry_date?: string | null
  expiryDate?: string | null
  description?: string | null
  product_description?: string | null
  alt_name?: string | null
  generic_name?: string | null
}

export function resolveSaleItemDescription(item: SaleItemDetailFields): string {
  return String(item.product_description || item.description || '').trim()
}

export function buildSaleItemTicketDetailLines(item: SaleItemDetailFields, options?: { includeDescription?: boolean }): string[] {
  const lines: string[] = []
  const code = String(item.product_code || item.productCode || '').trim()
  if (code) lines.push(`Cód: ${code}`)

  if (options?.includeDescription !== false) {
    pushWrappedLines(lines, resolveSaleItemDescription(item))
  }

  const batch = String(item.batch_no || item.batchNo || '').trim()
  if (batch) lines.push(`Lote: ${batch}`)

  const expiry = String(item.expiry_date || item.expiryDate || '').trim()
  if (expiry) lines.push(`Vence: ${expiry}`)

  const tracking = formatSaleItemTrackingDetail(item)
  if (tracking) lines.push(tracking)

  return lines
}

type ThermalTicketItem = SaleItemDetailFields & {
  product_name?: string
  name?: string
  quantity: number
  unit_price?: number
  price?: number
}

export function getThermalTicketItemName(item: ThermalTicketItem) {
  return String(item.product_name || item.name || '').trim()
}

export function countSaleItemTicketDetailLines(items: ThermalTicketItem[]) {
  return items.reduce((sum, item) => sum + buildSaleItemTicketDetailLines(item).length, 0)
}

export function estimateThermalTicketHeight(items: ThermalTicketItem[], baseHeight = 98) {
  const detailLines = countSaleItemTicketDetailLines(items)
  return Math.max(200, baseHeight + items.length * 5 + detailLines * 3.5)
}

export function appendThermalTicketItems(
  doc: jsPDF,
  startY: number,
  items: ThermalTicketItem[],
  formatQuantity: (value: number) => string,
  formatAmount: (value: number) => string
) {
  let y = startY
  items.forEach(item => {
    const name = getThermalTicketItemName(item)
    const quantity = Number(item.quantity || 0)
    const unitPrice = Number(item.unit_price ?? item.price ?? 0)
    const lineTotal = unitPrice * quantity

    doc.setFontSize(8)
    doc.text(name.substring(0, 22), 5, y)
    doc.text(`${formatQuantity(quantity)} x ${formatAmount(unitPrice)}`, 50, y, { align: 'right' })
    doc.text(formatAmount(lineTotal), 75, y, { align: 'right' })
    y += 5

    const detailLines = buildSaleItemTicketDetailLines(item)
    if (detailLines.length > 0) {
      doc.setFontSize(7)
      detailLines.forEach(line => {
        doc.text(line.substring(0, 42), 5, y)
        y += 3.5
      })
      doc.setFontSize(8)
    }
  })
  return y
}