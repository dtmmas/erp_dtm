import { useEffect, useRef, useState } from 'react'
import { Navigate } from 'react-router-dom'
import { getMySalesReport, getSaleDetails } from '../api'
import { useAuthStore } from '../store/auth'
import SaleInvoiceNoField from '../components/SaleInvoiceNoField'
import { useConfigStore } from '../store/config'
import { formatDate, formatDateTime } from '../utils/date'
import { formatMoney as formatCurrency, formatNumber } from '../utils/currency'
import { aggregateSalesByMethod, normalizeSalesByMethod, sumMethodBuckets } from '../utils/salesSummary'
import SaleItemProductMeta from '../components/SaleItemProductMeta'
import { resolveSaleItemDescription } from '../utils/saleTicketItem'

interface Sale {
  id: number
  doc_no: string
  total: number
  created_at: string
  credit_fully_paid_at?: string | null
  payment_method: string
  customer_name?: string
  received_amount?: number
  change_amount?: number
  reference_number?: string
  is_credit?: number
  credit_fully_paid?: number
  status?: string
  cancellation_reason?: string
  pending_payment_method?: string | null
  seller_name?: string | null
  seller_id?: number | null
  invoice_no?: string | null
}

interface SaleItem {
  id: number
  product_name: string
  sku?: string
  quantity: number
  unit_price: number
  total: number
  imei?: string | null
  serial?: string | null
  product_code?: string | null
  description?: string | null
  product_description?: string | null
  alt_name?: string | null
  generic_name?: string | null
  batch_no?: string | null
  expiry_date?: string | null
}

interface SaleDetail extends Sale {
  items: SaleItem[]
  customer_document?: string
  customer_address?: string
  customer_phone?: string
  seller_id?: number | null
  invoice_no?: string | null
}

interface ReportSummary {
  records: number
  netTotal: number
  cancelledCount: number
  cancelledTotal: number
  byMethod: Record<string, number>
}

type PeriodMode = 'all' | 'day' | 'month' | 'year' | 'range'
type PaymentFilter = 'NON_CREDIT' | 'CASH' | 'CARD' | 'DEPOSIT' | 'CREDIT' | 'CREDIT_PAID' | 'REALIZED' | 'ALL'
type StatusFilter = 'ACTIVE' | 'CANCELLED' | 'ALL'

const EMPTY_SUMMARY: ReportSummary = {
  records: 0,
  netTotal: 0,
  cancelledCount: 0,
  cancelledTotal: 0,
  byMethod: {},
}

function getPaymentMethodStyles(method?: string) {
  if (method === 'CASH') {
    return { borderColor: 'rgba(34, 197, 94, 0.55)', textColor: '#15803d' }
  }
  if (method === 'CARD') {
    return { borderColor: 'rgba(59, 130, 246, 0.55)', textColor: '#1d4ed8' }
  }
  if (method === 'DEPOSIT') {
    return { borderColor: 'rgba(245, 158, 11, 0.55)', textColor: '#b45309' }
  }
  if (method === 'CREDIT') {
    return { borderColor: 'rgba(168, 85, 247, 0.55)', textColor: '#7e22ce' }
  }
  if (method === 'PENDING') {
    return { borderColor: 'rgba(37, 99, 235, 0.55)', textColor: '#1d4ed8' }
  }
  return { borderColor: 'rgba(100, 116, 139, 0.45)', textColor: '#475569' }
}

function pad2(value: number) {
  return String(value).padStart(2, '0')
}

function formatInputDate(date: Date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function getMonthBounds(value: string) {
  const [yearRaw, monthRaw] = value.split('-')
  const year = Number(yearRaw)
  const month = Number(monthRaw)
  if (!year || !month) return { startDate: '', endDate: '', label: 'Todas las fechas' }
  const lastDay = new Date(year, month, 0).getDate()
  return {
    startDate: `${year}-${pad2(month)}-01`,
    endDate: `${year}-${pad2(month)}-${pad2(lastDay)}`,
    label: `Mes ${pad2(month)}/${year}`,
  }
}

function getYearBounds(value: string) {
  const year = Number(value)
  if (!year) return { startDate: '', endDate: '', label: 'Todas las fechas' }
  return {
    startDate: `${year}-01-01`,
    endDate: `${year}-12-31`,
    label: `Año ${year}`,
  }
}

function getDateRangeLabel(startDate: string, endDate: string) {
  if (startDate && endDate) return `${startDate} a ${endDate}`
  if (startDate) return `Desde ${startDate}`
  if (endDate) return `Hasta ${endDate}`
  return 'Todas las fechas'
}

function getPaymentMethodLabel(method?: string, isCredit?: number) {
  if (method === 'PENDING') return 'Por cobrar en caja'
  if (method === 'CASH') return 'Efectivo'
  if (method === 'CARD') return 'Tarjeta'
  if (method === 'DEPOSIT') return 'Depósito'
  if (method === 'CREDIT' || isCredit) return 'Crédito'
  return method || 'N/D'
}

function getPaymentFilterLabel(filter: PaymentFilter) {
  if (filter === 'NON_CREDIT') return 'Sin crédito'
  if (filter === 'CASH') return 'Efectivo'
  if (filter === 'CARD') return 'Tarjeta'
  if (filter === 'DEPOSIT') return 'Depósito'
  if (filter === 'CREDIT') return 'Crédito'
  if (filter === 'CREDIT_PAID') return 'Crédito liquidado'
  if (filter === 'REALIZED') return 'Cobrado + liquidados'
  return 'Todos'
}

function getStatusFilterLabel(filter: StatusFilter) {
  if (filter === 'ACTIVE') return 'Activas'
  if (filter === 'CANCELLED') return 'Canceladas'
  return 'Todas'
}

function isCreditSale(sale?: Pick<Sale, 'payment_method' | 'is_credit'> | null) {
  return sale?.payment_method === 'CREDIT' || Boolean(sale?.is_credit)
}

function getSaleStatusLabel(sale: Pick<Sale, 'status' | 'payment_method' | 'is_credit' | 'credit_fully_paid'>, filter: PaymentFilter) {
  if (sale.status === 'CANCELLED') return 'CANCELADO'
  if (sale.status === 'PENDING_PAYMENT') return 'POR COBRAR'
  if (filter === 'CREDIT_PAID') return 'LIQUIDADO'
  if (filter === 'REALIZED' && isCreditSale(sale)) return 'LIQUIDADO'
  if (isCreditSale(sale) && !sale.credit_fully_paid) return 'PENDIENTE'
  if (isCreditSale(sale)) return 'LIQUIDADO'
  return 'PAGADO'
}

export default function MySalesReport() {
  const user = useAuthStore(s => s.user)
  const hasExplicitPermission = useAuthStore(s => s.hasExplicitPermission)
  const isCashierRole = String(user?.role || '').toUpperCase() === 'CAJERO'
  const isAdminUser = String(user?.role || '').toUpperCase() === 'ADMIN'
  const canRegisterInvoice = !isAdminUser && hasExplicitPermission('sales:invoice:write')
  const canViewInvoice = canRegisterInvoice || hasExplicitPermission('sales:invoice:read')

  const canEditSaleInvoice = (sale: Sale | SaleDetail) => {
    if (!canRegisterInvoice) return false
    if (Number(sale.seller_id || 0) !== Number(user?.id || 0)) return false
    const status = String(sale.status || 'COMPLETED').toUpperCase()
    if (status === 'CANCELLED' || status === 'PENDING_PAYMENT') return false
    return true
  }

  const today = new Date()
  const todayString = formatInputDate(today)
  const currentMonth = `${today.getFullYear()}-${pad2(today.getMonth() + 1)}`
  const defaultMonthRange = getMonthBounds(currentMonth)

  const [sales, setSales] = useState<Sale[]>([])
  const [loading, setLoading] = useState(false)
  const [summary, setSummary] = useState<ReportSummary>(EMPTY_SUMMARY)
  const [pagination, setPagination] = useState({ total: 0, limit: 20, offset: 0 })
  const [searchInput, setSearchInput] = useState('')
  const [periodMode, setPeriodMode] = useState<PeriodMode>('day')
  const [selectedDay, setSelectedDay] = useState(todayString)
  const [selectedMonth, setSelectedMonth] = useState(currentMonth)
  const [selectedYear, setSelectedYear] = useState(String(today.getFullYear()))
  const [rangeStart, setRangeStart] = useState(todayString)
  const [rangeEnd, setRangeEnd] = useState(todayString)
  const [paymentFilter, setPaymentFilter] = useState<PaymentFilter>('ALL')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ACTIVE')
  const [appliedFilters, setAppliedFilters] = useState({
    search: '',
    startDate: todayString,
    endDate: todayString,
    paymentMethod: 'ALL' as PaymentFilter,
    statusFilter: 'ACTIVE' as StatusFilter,
    label: `${todayString} | Método: ${getPaymentFilterLabel('ALL')} | Estado: ${getStatusFilterLabel('ACTIVE')}`,
  })
  const [selectedSale, setSelectedSale] = useState<SaleDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [isMobileViewport, setIsMobileViewport] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)

  const config = useConfigStore(s => s.config)

  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 768px)')
    const syncViewport = () => setIsMobileViewport(mediaQuery.matches)
    syncViewport()
    mediaQuery.addEventListener('change', syncViewport)
    return () => mediaQuery.removeEventListener('change', syncViewport)
  }, [])

  useEffect(() => {
    loadSales()
  }, [pagination.offset, appliedFilters])

  async function loadSales() {
    setLoading(true)
    try {
      const query = {
        limit: pagination.limit,
        offset: pagination.offset,
        search: appliedFilters.search,
        startDate: appliedFilters.startDate || undefined,
        endDate: appliedFilters.endDate || undefined,
        paymentMethod: appliedFilters.paymentMethod !== 'ALL' ? appliedFilters.paymentMethod : undefined,
        statusFilter: appliedFilters.statusFilter,
      }
      const res = await getMySalesReport(query)
      let byMethod = normalizeSalesByMethod(res.summary?.byMethod)
      const netTotal = Number(res.summary?.netTotal || 0)
      if (netTotal > 0.01 && sumMethodBuckets(byMethod) < 0.01) {
        const full = await getMySalesReport({ ...query, limit: 5000, offset: 0 })
        byMethod = aggregateSalesByMethod(full.data, appliedFilters.statusFilter)
      }
      setSales(res.data)
      setPagination(prev => ({ ...prev, total: res.pagination.total }))
      setSummary({
        ...EMPTY_SUMMARY,
        ...(res.summary ?? {}),
        netTotal,
        cancelledTotal: Number(res.summary?.cancelledTotal || 0),
        cancelledCount: Number(res.summary?.cancelledCount || 0),
        records: Number(res.summary?.records || 0),
        byMethod,
      })
    } catch (error) {
      console.error('Error loading my sales:', error)
      setSummary(EMPTY_SUMMARY)
    } finally {
      setLoading(false)
    }
  }

  function applyFilters(e?: React.FormEvent) {
    e?.preventDefault()

    let nextStartDate = ''
    let nextEndDate = ''
    let label = 'Todas las fechas'

    if (periodMode === 'day') {
      nextStartDate = selectedDay
      nextEndDate = selectedDay
      label = selectedDay || 'Día seleccionado'
    } else if (periodMode === 'month') {
      const monthRange = getMonthBounds(selectedMonth)
      nextStartDate = monthRange.startDate
      nextEndDate = monthRange.endDate
      label = monthRange.label
    } else if (periodMode === 'year') {
      const yearRange = getYearBounds(selectedYear)
      nextStartDate = yearRange.startDate
      nextEndDate = yearRange.endDate
      label = yearRange.label
    } else if (periodMode === 'range') {
      nextStartDate = rangeStart
      nextEndDate = rangeEnd
      label = getDateRangeLabel(rangeStart, rangeEnd)
    }

    setPagination(prev => ({ ...prev, offset: 0 }))
    setAppliedFilters({
      search: searchInput.trim(),
      startDate: nextStartDate,
      endDate: nextEndDate,
      paymentMethod: paymentFilter,
      statusFilter,
      label: `${label} | Método: ${getPaymentFilterLabel(paymentFilter)} | Estado: ${getStatusFilterLabel(statusFilter)}`,
    })
  }

  function resetFilters() {
    setSearchInput('')
    setPaymentFilter('ALL')
    setStatusFilter('ACTIVE')
    setPeriodMode('day')
    setSelectedDay(todayString)
    setSelectedMonth(currentMonth)
    setSelectedYear(String(today.getFullYear()))
    setRangeStart(todayString)
    setRangeEnd(todayString)
    setPagination(prev => ({ ...prev, offset: 0 }))
    setAppliedFilters({
      search: '',
      startDate: todayString,
      endDate: todayString,
      paymentMethod: 'ALL',
      statusFilter: 'ACTIVE',
      label: `${todayString} | Método: ${getPaymentFilterLabel('ALL')} | Estado: ${getStatusFilterLabel('ACTIVE')}`,
    })
  }

  async function handleViewDetails(saleId: number) {
    setDetailLoading(true)
    setIsModalOpen(true)
    try {
      const data = await getSaleDetails(saleId)
      setSelectedSale(data)
    } catch (error) {
      console.error('Error details:', error)
      alert('Error cargando detalles')
      setIsModalOpen(false)
    } finally {
      setDetailLoading(false)
    }
  }

  const totalPages = Math.ceil(pagination.total / pagination.limit)
  const currentPage = Math.floor(pagination.offset / pagination.limit) + 1
  const formatMoney = (value?: number) => formatCurrency(Number(value || 0), config?.currency)

  if (isCashierRole) {
    return <Navigate to="/my-collections" replace />
  }

  return (
    <div className="page-shell">
      <iframe ref={iframeRef} style={{ position: 'absolute', width: 0, height: 0, border: 'none', visibility: 'hidden' }} />

      <div className="page-toolbar" style={{ marginBottom: 20 }}>
        <div>
          <h2 style={{ margin: 0 }}>Mi Reporte de Ventas</h2>
          <div style={{ color: 'var(--muted)', fontSize: 13, marginTop: 6 }}>
            Solo muestra tus ventas. No incluye utilidades. Periodo: {appliedFilters.label}
          </div>
        </div>
        <form onSubmit={applyFilters} className="page-toolbar-actions" style={{ width: '100%' }}>
          <input
            type="text"
            placeholder="Buscar por Doc / Cliente / ID"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            style={{ padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit', minWidth: 220, maxWidth: '100%' }}
          />
          <select value={paymentFilter} onChange={e => setPaymentFilter(e.target.value as PaymentFilter)} style={{ padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit' }}>
            <option value="ALL">Todos</option>
            <option value="NON_CREDIT">Sin crédito</option>
            <option value="CASH">Efectivo</option>
            <option value="DEPOSIT">Depósito</option>
            <option value="CARD">Tarjeta</option>
            <option value="CREDIT">Crédito</option>
            <option value="CREDIT_PAID">Crédito liquidado</option>
            <option value="REALIZED">Efectivo/Depósito/Tarjeta + Créditos liquidados</option>
          </select>
          <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as StatusFilter)} style={{ padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit' }}>
            <option value="ACTIVE">Activas</option>
            <option value="CANCELLED">Canceladas</option>
            <option value="ALL">Todas</option>
          </select>
          <select value={periodMode} onChange={e => setPeriodMode(e.target.value as PeriodMode)} style={{ padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit' }}>
            <option value="all">Todas las fechas</option>
            <option value="day">Día</option>
            <option value="month">Mes</option>
            <option value="year">Año</option>
            <option value="range">Rango</option>
          </select>
          {periodMode === 'day' && <input type="date" value={selectedDay} onChange={e => setSelectedDay(e.target.value)} style={{ padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit' }} />}
          {periodMode === 'month' && <input type="month" value={selectedMonth} onChange={e => setSelectedMonth(e.target.value)} style={{ padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit' }} />}
          {periodMode === 'year' && <input type="number" min="2020" max="2100" step="1" value={selectedYear} onChange={e => setSelectedYear(e.target.value)} style={{ padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit', width: 120 }} />}
          {periodMode === 'range' && (
            <>
              <input type="date" value={rangeStart} onChange={e => setRangeStart(e.target.value)} style={{ padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit' }} />
              <input type="date" value={rangeEnd} onChange={e => setRangeEnd(e.target.value)} style={{ padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'inherit' }} />
            </>
          )}
          <button type="submit" className="primary-btn">Filtrar</button>
          <button type="button" className="secondary-btn" onClick={resetFilters}>Limpiar</button>
        </form>
      </div>

      <p style={{ margin: '0 0 12px', color: 'var(--muted)', fontSize: '0.88rem', fontWeight: 600 }}>
        Los montos de cada recuadro se calculan con el mismo filtro que la tabla (fecha, método y estado).
      </p>

      <div className="responsive-form-grid" style={{ marginBottom: 20 }}>
        <div style={{ background: 'var(--modal)', border: '1px solid var(--border)', borderRadius: 12, padding: 16 }}>
          <div style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 6 }}>
            {appliedFilters.statusFilter === 'CANCELLED' ? 'Total cancelado (listado)' : 'Total vendido (listado)'}
          </div>
          <div style={{ fontWeight: 700, fontSize: 22 }}>{formatMoney(summary.netTotal)}</div>
        </div>
        <div style={{ background: 'var(--modal)', border: '1px solid var(--border)', borderRadius: 12, padding: 16 }}>
          <div style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 6 }}>Ventas registradas</div>
          <div style={{ fontWeight: 700, fontSize: 22 }}>{summary.records}</div>
        </div>
        <div style={{ background: 'var(--modal)', border: '1px solid var(--border)', borderRadius: 12, padding: 16 }}>
          <div style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 6 }}>Canceladas (cantidad)</div>
          <div style={{ fontWeight: 700, fontSize: 22, color: summary.cancelledCount ? '#ef4444' : 'inherit' }}>{summary.cancelledCount}</div>
        </div>
        <div style={{ background: 'var(--modal)', border: '1px solid rgba(239, 68, 68, 0.35)', borderRadius: 12, padding: 16 }}>
          <div style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 6 }}>Montos cancelados</div>
          <div style={{ fontWeight: 700, fontSize: 22, color: summary.cancelledTotal ? '#ef4444' : 'inherit' }}>{formatMoney(summary.cancelledTotal)}</div>
        </div>
      </div>

      <div className="responsive-form-grid" style={{ marginBottom: 20 }}>
        {(['CASH', 'DEPOSIT', 'CARD', 'CREDIT', ...(Number(summary.byMethod?.PENDING || 0) > 0 ? ['PENDING' as const] : [])]).map(method => {
          const styles = getPaymentMethodStyles(method)
          const label = method === 'CASH'
            ? 'Efectivo'
            : (method === 'DEPOSIT'
              ? 'Depósito'
              : (method === 'CARD'
                ? 'Tarjeta'
                : (method === 'PENDING' ? 'Por cobrar' : 'Crédito')))
          return (
            <div
              key={method}
              style={{
                background: 'var(--modal)',
                border: `1px solid ${styles.borderColor}`,
                borderRadius: 12,
                padding: 16,
                boxShadow: `inset 4px 0 0 ${styles.borderColor}`,
              }}
            >
              <div style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 6 }}>{label}</div>
              <div style={{ fontWeight: 700, fontSize: 22, color: styles.textColor }}>{formatMoney(summary.byMethod?.[method])}</div>
            </div>
          )
        })}
      </div>

      <div className="table-scroll" style={{ background: 'var(--modal)', borderRadius: 12, border: '1px solid var(--border)' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '1px solid var(--border)' }}>
              <th style={{ padding: 12, textAlign: 'left' }}>ID</th>
              <th style={{ padding: 12, textAlign: 'left' }}>Fecha</th>
              <th style={{ padding: 12, textAlign: 'left' }}>Cliente</th>
              <th style={{ padding: 12, textAlign: 'left' }}>Método</th>
              {canViewInvoice && <th style={{ padding: 12, textAlign: 'left' }}>Factura</th>}
              <th style={{ padding: 12, textAlign: 'center' }}>Estado</th>
              <th style={{ padding: 12, textAlign: 'right' }}>Total</th>
              <th style={{ padding: 12, textAlign: 'center' }}>Acciones</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={canViewInvoice ? 8 : 7} style={{ padding: 24, textAlign: 'center', color: 'var(--muted)' }}>Cargando...</td></tr>
            ) : sales.length === 0 ? (
              <tr><td colSpan={canViewInvoice ? 8 : 7} style={{ padding: 24, textAlign: 'center', color: 'var(--muted)' }}>No se encontraron ventas</td></tr>
            ) : (
              sales.map(sale => (
                <tr key={sale.id} style={{ borderBottom: '1px solid var(--border)' }}>
                  <td style={{ padding: 12 }}>#{sale.id}</td>
                  <td style={{ padding: 12 }}>
                    <div>{formatDateTime((appliedFilters.paymentMethod === 'CREDIT_PAID' || (appliedFilters.paymentMethod === 'REALIZED' && isCreditSale(sale))) ? (sale.credit_fully_paid_at || sale.created_at) : sale.created_at)}</div>
                    {isCreditSale(sale) && sale.credit_fully_paid_at && (
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                        Liquidado: {formatDateTime(sale.credit_fully_paid_at)}
                      </div>
                    )}
                  </td>
                  <td style={{ padding: 12 }}>{sale.customer_name || 'General'}</td>
                  <td style={{ padding: 12 }}>{getPaymentMethodLabel(sale.payment_method, sale.is_credit)}</td>
                  {canViewInvoice && (
                    <td style={{ padding: 12 }}>{sale.invoice_no || '—'}</td>
                  )}
                  <td style={{ padding: 12, textAlign: 'center' }}>
                    {getSaleStatusLabel(sale, appliedFilters.paymentMethod)}
                  </td>
                  <td style={{ padding: 12, textAlign: 'right', fontWeight: 600 }}>{formatMoney(sale.total)}</td>
                  <td style={{ padding: 12, textAlign: 'center' }}>
                    <button onClick={() => handleViewDetails(sale.id)} className="icon-btn primary" title="Ver detalles">Ver</button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div style={{ marginTop: 20, display: 'flex', justifyContent: 'center', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="icon-btn" disabled={pagination.offset === 0} onClick={() => setPagination(prev => ({ ...prev, offset: prev.offset - prev.limit }))} style={{ opacity: pagination.offset === 0 ? 0.5 : 1 }}>Anterior</button>
        <span style={{ color: 'var(--muted)' }}>Página {currentPage} de {totalPages || 1}</span>
        <button className="icon-btn" disabled={pagination.offset + pagination.limit >= pagination.total} onClick={() => setPagination(prev => ({ ...prev, offset: prev.offset + prev.limit }))} style={{ opacity: pagination.offset + pagination.limit >= pagination.total ? 0.5 : 1 }}>Siguiente</button>
      </div>

      {isModalOpen && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
          <div className="responsive-modal" style={{ background: 'var(--modal)', border: '1px solid var(--border)', borderRadius: 12, padding: 24, width: '90%', maxWidth: 700, maxHeight: '90vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 20, alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <h3 style={{ margin: 0 }}>Detalle de Venta #{selectedSale?.id}</h3>
              <button onClick={() => setIsModalOpen(false)} className="icon-btn" title="Cerrar">Cerrar</button>
            </div>
            {detailLoading || !selectedSale ? (
              <p style={{ textAlign: 'center', color: 'var(--muted)', padding: 20 }}>Cargando detalles...</p>
            ) : (
              <div>
                <div className="responsive-form-grid" style={{ marginBottom: 24, background: 'var(--bg)', padding: 16, borderRadius: 8, border: '1px solid var(--border)' }}>
                  <div><strong style={{ display: 'block', fontSize: 13, color: 'var(--muted)', marginBottom: 2 }}>Fecha</strong>{formatDate(selectedSale.created_at)}</div>
                  <div><strong style={{ display: 'block', fontSize: 13, color: 'var(--muted)', marginBottom: 2 }}>Cliente</strong>{selectedSale.customer_name || 'General'}</div>
                  <div><strong style={{ display: 'block', fontSize: 13, color: 'var(--muted)', marginBottom: 2 }}>Método Pago</strong>{getPaymentMethodLabel(selectedSale.payment_method, selectedSale.is_credit)}</div>
                  <div><strong style={{ display: 'block', fontSize: 13, color: 'var(--muted)', marginBottom: 2 }}>Total</strong><span style={{ fontWeight: 600, fontSize: 16 }}>{formatMoney(selectedSale.total)}</span></div>
                  <div><strong style={{ display: 'block', fontSize: 13, color: 'var(--muted)', marginBottom: 2 }}>Responsable</strong>{selectedSale.seller_name || 'SIN USUARIO'}</div>
                </div>

                {canViewInvoice && (
                  <div style={{ marginBottom: 24, background: 'var(--bg)', padding: 16, borderRadius: 8, border: '1px solid var(--border)' }}>
                    <SaleInvoiceNoField
                      saleId={selectedSale.id}
                      invoiceNo={selectedSale.invoice_no}
                      readOnly={!canEditSaleInvoice(selectedSale)}
                      onSaved={invoice_no => {
                        setSelectedSale(prev => prev ? { ...prev, invoice_no } : prev)
                        setSales(prev => prev.map(sale => sale.id === selectedSale.id ? { ...sale, invoice_no } : sale))
                      }}
                    />
                    {canRegisterInvoice && !canEditSaleInvoice(selectedSale) && (
                      <p style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--muted)' }}>
                        {Number(selectedSale.seller_id || 0) !== Number(user?.id || 0)
                          ? 'Solo puedes registrar factura en ventas realizadas por ti.'
                          : 'No se puede registrar factura en ventas canceladas o pendientes de cobro.'}
                      </p>
                    )}
                  </div>
                )}

                {isMobileViewport ? (
                  <div style={{ display: 'grid', gap: 10, marginBottom: 24 }}>
                    {selectedSale.items.map(item => {
                      const itemDescription = resolveSaleItemDescription(item)
                      return (
                        <div
                          key={item.id}
                          style={{
                            border: '1px solid var(--border)',
                            borderRadius: 10,
                            padding: 12,
                            background: 'var(--bg)',
                            display: 'grid',
                            gap: 8,
                          }}
                        >
                          <div>
                            <div style={{ fontWeight: 700 }}>{item.product_name}</div>
                            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                              <strong>Descripción:</strong> {itemDescription || '—'}
                            </div>
                            <SaleItemProductMeta item={item} showDescription={false} />
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8, fontSize: '0.9rem' }}>
                            <div>
                              <span style={{ color: 'var(--muted)' }}>Cant.</span>
                              <br />
                              {item.quantity}
                            </div>
                            <div>
                              <span style={{ color: 'var(--muted)' }}>Precio</span>
                              <br />
                              {formatNumber(Number(item.unit_price))}
                            </div>
                            <div>
                              <span style={{ color: 'var(--muted)' }}>Total</span>
                              <br />
                              {formatNumber(Number(item.total))}
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div className="table-scroll" style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden', marginBottom: 24 }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                      <thead style={{ background: 'var(--bg)' }}>
                        <tr style={{ borderBottom: '1px solid var(--border)' }}>
                          <th style={{ padding: '10px 16px', textAlign: 'left', fontSize: 13 }}>Producto</th>
                          <th style={{ padding: '10px 16px', textAlign: 'left', fontSize: 13 }}>Descripción</th>
                          <th style={{ padding: '10px 16px', textAlign: 'right', fontSize: 13 }}>Cant.</th>
                          <th style={{ padding: '10px 16px', textAlign: 'right', fontSize: 13 }}>Precio</th>
                          <th style={{ padding: '10px 16px', textAlign: 'right', fontSize: 13 }}>Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selectedSale.items.map(item => {
                          const itemDescription = resolveSaleItemDescription(item)
                          return (
                            <tr key={item.id} style={{ borderBottom: '1px solid var(--border)' }}>
                              <td style={{ padding: '10px 16px', verticalAlign: 'top' }}>
                                <div>{item.product_name}</div>
                                <SaleItemProductMeta item={item} showDescription={false} />
                              </td>
                              <td style={{ padding: '10px 16px', fontSize: 13, color: 'var(--muted)', verticalAlign: 'top', maxWidth: 280 }}>
                                {itemDescription || '—'}
                              </td>
                              <td style={{ padding: '10px 16px', textAlign: 'right' }}>{item.quantity}</td>
                              <td style={{ padding: '10px 16px', textAlign: 'right' }}>{formatNumber(Number(item.unit_price))}</td>
                              <td style={{ padding: '10px 16px', textAlign: 'right' }}>{formatNumber(Number(item.total))}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
