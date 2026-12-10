import { useEffect, useState } from 'react'
import { updateSaleInvoiceNo } from '../api'

type SaleInvoiceNoFieldProps = {
  saleId: number
  invoiceNo?: string | null
  readOnly?: boolean
  onSaved?: (invoiceNo: string) => void
}

export default function SaleInvoiceNoField({ saleId, invoiceNo, readOnly = false, onSaved }: SaleInvoiceNoFieldProps) {
  const [value, setValue] = useState(String(invoiceNo || '').trim())
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setValue(String(invoiceNo || '').trim())
  }, [saleId, invoiceNo])

  const saveInvoiceNo = async () => {
    const normalized = value.trim()
    if (!normalized) {
      alert('Ingrese el numero de factura')
      return
    }
    setSaving(true)
    try {
      const response = await updateSaleInvoiceNo(saleId, normalized)
      const saved = String(response?.invoice_no || normalized).trim()
      setValue(saved)
      onSaved?.(saved)
      alert('Numero de factura guardado')
    } catch (error: any) {
      const message = error?.response?.data?.error || 'No se pudo guardar el numero de factura'
      alert(message)
    } finally {
      setSaving(false)
    }
  }

  if (readOnly) {
    return (
      <div>
        <strong style={{ display: 'block', fontSize: 13, color: 'var(--muted)', marginBottom: 2 }}>No. factura</strong>
        <span>{value || '—'}</span>
      </div>
    )
  }

  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <label style={{ display: 'grid', gap: 6 }}>
        <strong style={{ fontSize: 13, color: 'var(--muted)' }}>No. factura</strong>
        <input
          className="input"
          value={value}
          onChange={event => setValue(event.target.value)}
          placeholder="Ej. FEL-123456"
          maxLength={80}
        />
      </label>
      <div>
        <button type="button" className="btn-primary" onClick={() => void saveInvoiceNo()} disabled={saving}>
          {saving ? 'Guardando...' : 'Guardar factura'}
        </button>
      </div>
    </div>
  )
}