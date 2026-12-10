import { getSaleItemTrackingTags, type SaleItemTrackingFields } from '../utils/saleItemDetail'

const tagStyles: Record<'IMEI' | 'SERIE', { border: string; background: string; labelColor: string }> = {
  IMEI: {
    border: '1px solid #93c5fd',
    background: 'rgba(59, 130, 246, 0.12)',
    labelColor: '#1d4ed8',
  },
  SERIE: {
    border: '1px solid #fcd34d',
    background: 'rgba(245, 158, 11, 0.14)',
    labelColor: '#b45309',
  },
}

type SaleItemTrackingBadgesProps = {
  item: SaleItemTrackingFields
}

export default function SaleItemTrackingBadges({ item }: SaleItemTrackingBadgesProps) {
  const tags = getSaleItemTrackingTags(item)
  if (tags.length === 0) return null

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
      {tags.map(tag => {
        const palette = tagStyles[tag.kind]
        return (
          <span
            key={`${tag.kind}-${tag.value}`}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '3px 8px',
              borderRadius: 6,
              border: palette.border,
              background: palette.background,
              fontSize: 12,
              lineHeight: 1.35,
              maxWidth: '100%',
            }}
          >
            <span
              style={{
                fontWeight: 700,
                fontSize: 10,
                letterSpacing: '0.04em',
                textTransform: 'uppercase',
                color: palette.labelColor,
                flexShrink: 0,
              }}
            >
              {tag.label}
            </span>
            <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', wordBreak: 'break-all' }}>
              {tag.value}
            </span>
          </span>
        )
      })}
    </div>
  )
}