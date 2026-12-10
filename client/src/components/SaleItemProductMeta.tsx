import SaleItemTrackingBadges from './SaleItemTrackingBadges'
import { resolveSaleItemDescription, type SaleItemDetailFields } from '../utils/saleTicketItem'

type SaleItemProductMetaProps = {
  item: SaleItemDetailFields
  showDescription?: boolean
}

export default function SaleItemProductMeta({ item, showDescription = true }: SaleItemProductMetaProps) {
  const code = String(item.product_code || item.productCode || '').trim()
  const batch = String(item.batch_no || item.batchNo || '').trim()
  const expiry = String(item.expiry_date || item.expiryDate || '').trim()
  const description = resolveSaleItemDescription(item)

  const hasHeaderMeta = code || batch || expiry

  return (
    <>
      {hasHeaderMeta && (
        <div
          style={{
            fontSize: 12,
            color: 'var(--muted)',
            marginTop: 4,
            display: 'flex',
            flexWrap: 'wrap',
            gap: '4px 10px',
          }}
        >
          {code && (
            <span>
              <strong>Cód:</strong> {code}
            </span>
          )}
          {batch && (
            <span>
              <strong>Lote:</strong> {batch}
            </span>
          )}
          {expiry && (
            <span>
              <strong>Vence:</strong> {expiry}
            </span>
          )}
        </div>
      )}
      {showDescription && description && (
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
          <strong>Descripción:</strong> {description}
        </div>
      )}
      <SaleItemTrackingBadges item={item} />
    </>
  )
}