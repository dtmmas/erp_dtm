import { useState, useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { api, getCashStatus, getCreditContractBySale, getProducts } from '../api'
import { useConfigStore } from '../store/config'
import { useAuthStore } from '../store/auth'
import { useNavigate } from 'react-router-dom'
import jsPDF from 'jspdf'
import { formatDateTime } from '../utils/date'
import { formatMoney as formatCurrency, formatNumber, formatPercent } from '../utils/currency'
import { formatCompanyName } from '../utils/text'
import { getWarehouseHighlightStyle } from '../utils/warehouseHighlight'
import { addLogoToPdf, buildPrintLogoHtml } from '../utils/printBranding'
import { appendThermalTicketItems, buildSaleItemTicketDetailLines, estimateThermalTicketHeight } from '../utils/saleTicketItem'
import MobileBarcodeScannerButton from '../components/MobileBarcodeScannerButton'
import SignaturePad from '../components/SignaturePad'
import { GUATEMALA_DEPARTMENTS, getGuatemalaMunicipalities } from '../data/gt_locations'

interface Product {
  id: number
  name: string
  price: number
  price2?: number
  price3?: number
  cost?: number
  stock: number
  otherStock?: number
  imageUrl?: string
  categoryId?: number
  brandId?: number
  sku?: string
  productCode?: string
  description?: string
  productType?: 'GENERAL' | 'MEDICINAL' | 'IMEI' | 'SERIAL'
}

interface CartItem extends Product {
  quantity: number
  originalPrice?: number
  priceSource?: 'BASE' | 'PRICE2' | 'PRICE3' | 'MANUAL'
  batchNo?: string
  expiryDate?: string
  maxQuantity?: number
  imei?: string
  serial?: string
}

interface Category {
  id: number
  name: string
  departmentId?: number
}

interface Brand {
  id: number
  name: string
}

interface Department {
  id: number
  name: string
}

interface Customer {
  id: number
  name: string
  document?: string
  phone?: string
  address?: string
  age?: number | null
  nationality?: string
  civil_status?: string
  occupation?: string
  municipality?: string
  department?: string
}

interface ServerDraftSale {
  id: number
  total: number
  doc_no?: string | null
  customer_id: number
  user_id: number
  warehouse_id: number
  created_at?: string
  customer_name?: string
  seller_name?: string
}

interface HeldSale {
  id: string
  name: string
  savedAt: string
  customerId: number | null
  customerName?: string
  cart: CartItem[]
  paymentMethod: 'CASH' | 'CARD' | 'DEPOSIT' | 'CREDIT'
  receivedAmount: string
  referenceNumber: string
  creditDownPayment?: string
  creditInstallments?: CreditInstallmentDraft[]
  creditPlanConfirmed?: boolean
  creditContractPayload?: any | null
  creditContractCustomer?: {
    phone: string
    address: string
    dpi: string
    age: string
    nationality: string
    civilStatus: string
    occupation: string
    municipality: string
    department: string
  }
  creditContractWarrantyTime?: string
  creditContractRefs?: Array<{ name: string; phone: string }>
  total: number
}

type CreditInstallmentDraft = {
  amount: string
  dueDate: string
}

type CompletedSale = {
  saleId: number
  date: string
  items: CartItem[]
  total: number
  paymentDetails: any
  customer?: Customer
}

type GeneratedQuote = {
  quoteNo: string
  date: string
  items: CartItem[]
  total: number
  customer?: Customer
}

type POSMode = 'sale' | 'quote'

function formatInputDate(date: Date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function addDaysToInputDate(baseDate: string | Date, days: number) {
  const base = typeof baseDate === 'string'
    ? new Date(`${(baseDate || formatInputDate(new Date())).slice(0, 10)}T12:00:00`)
    : new Date(baseDate)
  base.setDate(base.getDate() + days)
  return formatInputDate(base)
}

function buildCreditInstallmentDrafts(total: number, count: number, firstDueDate?: string): CreditInstallmentDraft[] {
  const safeCount = Math.max(1, Math.min(36, Number(count) || 1))
  const totalCents = Math.max(0, Math.round(Number(total || 0) * 100))
  const baseAmount = Math.floor(totalCents / safeCount)
  let remainder = totalCents - (baseAmount * safeCount)
  const startDate = firstDueDate || addDaysToInputDate(new Date(), 30)

  return Array.from({ length: safeCount }, (_, index) => {
    const cents = baseAmount + (remainder > 0 ? 1 : 0)
    remainder = Math.max(0, remainder - 1)
    return {
      amount: (cents / 100).toFixed(2),
      dueDate: index === 0 ? startDate : addDaysToInputDate(startDate, index * 30),
    }
  })
}

function normalizeStoredCreditInstallments(value: unknown): CreditInstallmentDraft[] {
  if (!Array.isArray(value) || value.length === 0) return []
  return value
    .map((installment: any) => ({
      amount: String(installment?.amount ?? ''),
      dueDate: String(installment?.dueDate ?? installment?.due_date ?? ''),
    }))
    .filter(installment => installment.amount || installment.dueDate)
}

function validateCreditInstallments(installments: CreditInstallmentDraft[], total: number) {
  if (!Array.isArray(installments) || installments.length === 0) {
    return { valid: false, error: 'Debes registrar al menos una cuota para la venta a crédito' }
  }

  const normalized = installments.map((installment, index) => {
    const amount = Math.round(Number(installment.amount || 0) * 100) / 100
    const dueDate = String(installment.dueDate || '').trim()

    if (!Number.isFinite(amount) || amount <= 0) {
      return { error: `La cuota #${index + 1} debe tener un monto válido` }
    }

    if (!dueDate) {
      return { error: `La cuota #${index + 1} debe tener fecha de vencimiento` }
    }

    return {
      amount,
      dueDate,
    }
  })

  const invalid = normalized.find(item => 'error' in item)
  if (invalid && 'error' in invalid) {
    return { valid: false, error: invalid.error }
  }

  const installmentsTotal = Math.round(
    (normalized as Array<{ amount: number; dueDate: string }>).reduce((sum, installment) => sum + installment.amount, 0) * 100
  ) / 100
  const expectedTotal = Math.round(Number(total || 0) * 100) / 100

  if (Math.abs(installmentsTotal - expectedTotal) > 0.01) {
    return { valid: false, error: 'La suma de las cuotas no coincide con el total de la venta' }
  }

  return {
    valid: true,
    installments: normalized as Array<{ amount: number; dueDate: string }>,
  }
}

async function fileToDataUrl(file: File) {
  const buf = await file.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  const b64 = btoa(binary)
  const mime = String(file.type || '').toLowerCase()
  const safeMime = mime.startsWith('image/') ? mime : 'image/png'
  return `data:${safeMime};base64,${b64}`
}

export default function POS({ mode = 'sale' }: { mode?: POSMode }) {
  const isQuoteMode = mode === 'quote'
  const productsPerPage = 40
  const [products, setProducts] = useState<Product[]>([])
  const [loadedImages, setLoadedImages] = useState<Record<number, boolean>>({})
  const [categories, setCategories] = useState<Category[]>([])
  const [brands, setBrands] = useState<Brand[]>([])
  const [departments, setDepartments] = useState<Department[]>([])
  const [customers, setCustomers] = useState<Customer[]>([])
  const [cart, setCart] = useState<CartItem[]>([])
  const [searchTerm, setSearchTerm] = useState('')
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState('')
  const [selectedCategory, setSelectedCategory] = useState<number | null>(null)
  const [selectedBrand, setSelectedBrand] = useState<number | null>(null)
  const [selectedDepartment, setSelectedDepartment] = useState<number | null>(null)
  const [currentPage, setCurrentPage] = useState(1)
  const [totalProducts, setTotalProducts] = useState(0)
  const [selectedCustomer, setSelectedCustomer] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'CARD' | 'DEPOSIT' | 'CREDIT'>('CASH')
  const [receivedAmount, setReceivedAmount] = useState<string>('')
  const [referenceNumber, setReferenceNumber] = useState<string>('')
  const [creditDownPayment, setCreditDownPayment] = useState<string>('0')
  const [creditInstallments, setCreditInstallments] = useState<CreditInstallmentDraft[]>(() => buildCreditInstallmentDrafts(0, 1))
  const [creditInlineAlert, setCreditInlineAlert] = useState<{ kind: 'error' | 'warn' | 'ok'; text: string } | null>(null)
  const [creditPlanConfirmed, setCreditPlanConfirmed] = useState(false)
  const [creditContractModalOpen, setCreditContractModalOpen] = useState(false)
  const [creditContractPayload, setCreditContractPayload] = useState<any | null>(null)
  const [creditContractSignatureFile, setCreditContractSignatureFile] = useState<File | null>(null)
  const [creditContractCustomer, setCreditContractCustomer] = useState({
    phone: '',
    address: '',
    dpi: '',
    age: '',
    nationality: 'guatemalteco(a)',
    civilStatus: '',
    occupation: '',
    municipality: '',
    department: '',
  })
  const [creditContractWarrantyTime, setCreditContractWarrantyTime] = useState('')
  const [creditContractRefs, setCreditContractRefs] = useState<Array<{ name: string; phone: string }>>([
    { name: '', phone: '' },
    { name: '', phone: '' },
    { name: '', phone: '' },
    { name: '', phone: '' },
  ])
  const guatemalaDepartments = useMemo(() => GUATEMALA_DEPARTMENTS.map(d => d.name), [])
  const guatemalaMunicipalities = useMemo(() => getGuatemalaMunicipalities(creditContractCustomer.department), [creditContractCustomer.department])
  const [customerDialogOpen, setCustomerDialogOpen] = useState(false)
  const [customerDialogView, setCustomerDialogView] = useState<'pick' | 'create'>('pick')
  const [customerPickerSearch, setCustomerPickerSearch] = useState('')
  const [isMobileCartOpen, setIsMobileCartOpen] = useState(false)
  const [isPhoneViewport, setIsPhoneViewport] = useState(false)
  const [isCompactPosViewport, setIsCompactPosViewport] = useState(false)
  const [isPhonePaymentPanelOpen, setIsPhonePaymentPanelOpen] = useState(false)
  const [isHeldSalesModalOpen, setIsHeldSalesModalOpen] = useState(false)
  const [isSendIntentModalOpen, setIsSendIntentModalOpen] = useState(false)
  const [isCreditPlanModalOpen, setIsCreditPlanModalOpen] = useState(false)
  const [sendCreditFlowActive, setSendCreditFlowActive] = useState(false)
  const [isServerDraftsOpen, setIsServerDraftsOpen] = useState(false)
  const [serverDrafts, setServerDrafts] = useState<ServerDraftSale[]>([])
  const [serverDraftsLoading, setServerDraftsLoading] = useState(false)
  const [serverDraftsLoaded, setServerDraftsLoaded] = useState(false)
  const [currentServerDraftId, setCurrentServerDraftId] = useState<number | null>(null)

  // Batch Selection State
  const [selectedProductForBatch, setSelectedProductForBatch] = useState<Product | null>(null)
  const [availableBatches, setAvailableBatches] = useState<{batchNo: string, expiryDate: string, quantity: number}[]>([])
  const [loadingBatches, setLoadingBatches] = useState(false)

  // IMEI/Serial Selection State
  const [selectedProductForImei, setSelectedProductForImei] = useState<Product | null>(null)
  const [availableImeis, setAvailableImeis] = useState<string[]>([])

  const [selectedProductForSerial, setSelectedProductForSerial] = useState<Product | null>(null)
  const [availableSerials, setAvailableSerials] = useState<string[]>([])

  // Modal Search State
  const [modalSearchTerm, setModalSearchTerm] = useState('')

  // Warehouse Stock View
  const [viewStockProduct, setViewStockProduct] = useState<Product | null>(null)
  const [warehouseStocks, setWarehouseStocks] = useState<{warehouseId: number, warehouseName: string, quantity: number}[]>([])
  const [loadingStocks, setLoadingStocks] = useState(false)
  const [isCashOpen, setIsCashOpen] = useState<boolean | null>(null)

  const user = useAuthStore(s => s.user)
  const hasPermission = useAuthStore(s => s.hasPermission)
  const hasExplicitPermission = useAuthStore(s => s.hasExplicitPermission)
  const isAdmin = String(user?.role || '').toUpperCase() === 'ADMIN'
  const canChangePosPrice = hasExplicitPermission('pos:change_price')
  const canUseManualPosPrice = hasExplicitPermission('pos:manual_price')
  const canViewProjectedProfit = isAdmin || hasPermission('products:sensitive:read')
  const canOperateCash = isAdmin
    || hasPermission('cash:view')
    || hasPermission('cash:open')
    || hasPermission('cash:movements')
    || hasPermission('cash:close')
  // Print Settings
  const [lastSale, setLastSale] = useState<CompletedSale | null>(null)
  const [lastQuote, setLastQuote] = useState<GeneratedQuote | null>(null)
  const [heldSales, setHeldSales] = useState<HeldSale[]>([])
  const [heldSalesLoaded, setHeldSalesLoaded] = useState(false)

  const iframeRef = useRef<HTMLIFrameElement>(null)

  const config = useConfigStore(s => s.config)
  const companyName = formatCompanyName(config?.name)
    const [newCustomer, setNewCustomer] = useState({
    name: '',
    document: '',
    phone: '',
    email: '',
    address: ''
  })

  const navigate = useNavigate()
  const heldSalesStorageKey = `dtmpos_${isQuoteMode ? 'quotes' : 'pos'}_held_sales_${user?.id || 'guest'}`
  const currentOrderLabel = isQuoteMode ? 'Cotización Actual' : 'Orden Actual'
  const heldOrderLabel = isQuoteMode ? 'Cotizaciones En Espera' : 'Ventas En Espera'
  const emptyHeldOrderLabel = isQuoteMode ? 'No hay cotizaciones guardadas en espera.' : 'No hay ventas guardadas en espera.'
  const backButtonLabel = isQuoteMode ? 'Cerrar cotizador' : 'Cerrar POS'
  const scannerTitle = isQuoteMode ? 'Escanear producto en cotización' : 'Escanear producto en POS'
  const modeChipLabel = isQuoteMode ? 'Modo cotización' : 'Modo venta'

  useEffect(() => {
    if (isQuoteMode || !canOperateCash) {
      setIsCashOpen(null)
      return
    }
    checkCashStatus()
  }, [isQuoteMode, canOperateCash])

  useEffect(() => {
    if (paymentMethod !== 'CREDIT') {
      setCreditContractPayload(null)
      setCreditContractModalOpen(false)
      setCreditContractSignatureFile(null)
      setCreditPlanConfirmed(false)
    }
  }, [paymentMethod])

  useEffect(() => {
    if (paymentMethod !== 'CREDIT') return
    if (!selectedCustomer) {
      setCreditContractPayload(null)
      return
    }
    const payloadCustomerId = Number((creditContractPayload as any)?.customerId || 0)
    if (payloadCustomerId && payloadCustomerId === Number(selectedCustomer)) return
    setCreditContractPayload(null)
  }, [selectedCustomer])

  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 768px)')
    const syncMobileCart = (event?: MediaQueryListEvent) => {
      const isMobile = event ? event.matches : mediaQuery.matches
      setIsCompactPosViewport(isMobile)
      if (!isMobile) {
        setIsMobileCartOpen(false)
      }
    }

    syncMobileCart()
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', syncMobileCart)
      return () => mediaQuery.removeEventListener('change', syncMobileCart)
    }

    mediaQuery.addListener(syncMobileCart)
    return () => mediaQuery.removeListener(syncMobileCart)
  }, [])

  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 480px)')
    const syncPhoneViewport = (event?: MediaQueryListEvent) => {
      const isPhone = event ? event.matches : mediaQuery.matches
      setIsPhoneViewport(isPhone)
      if (!isPhone) {
        setIsPhonePaymentPanelOpen(false)
      }
    }

    syncPhoneViewport()
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', syncPhoneViewport)
      return () => mediaQuery.removeEventListener('change', syncPhoneViewport)
    }

    mediaQuery.addListener(syncPhoneViewport)
    return () => mediaQuery.removeListener(syncPhoneViewport)
  }, [])

  useEffect(() => {
    if (cart.length === 0) {
      setIsPhonePaymentPanelOpen(false)
    }
  }, [cart.length])

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setDebouncedSearchTerm(searchTerm.trim())
    }, 300)

    return () => window.clearTimeout(timeoutId)
  }, [searchTerm])

  useEffect(() => {
    setCurrentPage(1)
  }, [debouncedSearchTerm, selectedCategory, selectedBrand, selectedDepartment, user?.warehouseId])

  useEffect(() => {
    loadData()
  }, [user?.warehouseId, currentPage, debouncedSearchTerm, selectedCategory, selectedBrand, selectedDepartment])

  useEffect(() => {
    setHeldSalesLoaded(false)
    try {
      const raw = localStorage.getItem(heldSalesStorageKey)
      const parsed = raw ? JSON.parse(raw) : []
      setHeldSales(Array.isArray(parsed) ? parsed.map((sale: any) => ({
        ...sale,
        creditInstallments: normalizeStoredCreditInstallments(sale?.creditInstallments),
      })) : [])
    } catch (err) {
      console.error('Error loading held POS sales:', err)
      setHeldSales([])
    } finally {
      setHeldSalesLoaded(true)
    }
  }, [heldSalesStorageKey])

  useEffect(() => {
    if (!heldSalesLoaded) return
    try {
      localStorage.setItem(heldSalesStorageKey, JSON.stringify(heldSales))
    } catch (err) {
      console.error('Error saving held POS sales:', err)
    }
  }, [heldSales, heldSalesStorageKey, heldSalesLoaded])

  useEffect(() => {
    if (isQuoteMode || !canOperateCash) return
    const refreshCashStatus = () => {
      checkCashStatus()
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshCashStatus()
      }
    }

    window.addEventListener('focus', refreshCashStatus)
    document.addEventListener('visibilitychange', handleVisibilityChange)

    const intervalId = window.setInterval(refreshCashStatus, 15000)

    return () => {
      window.removeEventListener('focus', refreshCashStatus)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.clearInterval(intervalId)
    }
  }, [isQuoteMode, canOperateCash])

  const checkCashStatus = async () => {
    if (!canOperateCash) {
      setIsCashOpen(null)
      return
    }
    try {
      const status = await getCashStatus()
      setIsCashOpen(status.isOpen)
    } catch (err) {
      console.error(err)
    }
  }

  const loadData = async () => {
    try {
      const wId = user?.warehouseId ? Number(user.warehouseId) : null
      if (!isAdmin && !wId) {
        setProducts([])
        setTotalProducts(0)
        return
      }

      const categoryIdsForDepartment = selectedDepartment
        ? categories.filter(c => c.departmentId === selectedDepartment).map(c => c.id)
        : []
      const effectiveCategoryId = selectedCategory || (categoryIdsForDepartment.length === 1 ? categoryIdsForDepartment[0] : null)

      const [prodRes, catRes, brandRes, deptRes, custRes] = await Promise.all([
        getProducts({
          paged: true,
          page: currentPage,
          limit: productsPerPage,
          search: debouncedSearchTerm || undefined,
          categoryId: effectiveCategoryId,
          brandId: selectedBrand,
          departmentId: selectedDepartment,
          stockFilter: isQuoteMode ? undefined : 'with_stock',
          warehouseId: wId,
        }),
        api.get('/categories'),
        api.get('/brands'),
        api.get('/departments'),
        api.get('/customers')
      ])
      const nextProducts = Array.isArray(prodRes?.data) ? prodRes.data : []
      setProducts(nextProducts)
      setTotalProducts(Number(prodRes?.pagination?.total || 0))
      setCategories(catRes.data)
      setBrands(brandRes.data)
      setDepartments(deptRes.data)
      setCustomers(custRes.data)
    } catch (err) {
      console.error('Error loading POS data:', err)
      setProducts([])
      setTotalProducts(0)
    }
  }

  const handleViewStock = async (e: React.MouseEvent, product: Product) => {
    e.stopPropagation()
    setViewStockProduct(product)
    setLoadingStocks(true)
    try {
      const res = await api.get(`/products/${product.id}/warehouse-stock`)
      setWarehouseStocks(res.data)
    } catch (err) {
      console.error(err)
      alert('Error al cargar existencias')
    } finally {
      setLoadingStocks(false)
    }
  }

  const addToCart = async (product: Product) => {
    if (!isQuoteMode && product.stock <= 0) {
      alert('Producto sin stock disponible')
      return
    }

        if (isQuoteMode) {
            setCart(prev => {
              const existing = prev.find(item => item.id === product.id && !item.batchNo && !item.imei && !item.serial)
              if (existing) {
                return prev.map(item =>
                  (item.id === product.id && !item.batchNo && !item.imei && !item.serial)
                    ? { ...item, quantity: item.quantity + 1 }
                    : item
                )
              }
              return [...prev, { ...product, quantity: 1, originalPrice: product.price, priceSource: 'BASE' }]
            })
            return
        }

        if (product.productType === 'MEDICINAL') {
            setLoadingBatches(true)
            try {
                const wId = user?.warehouseId ? Number(user.warehouseId) : null
                if (!wId && !isAdmin) {
                    alert('Tu usuario no tiene una tienda asignada')
                    return
                }
                const res = await api.get(`/products/${product.id}`, wId ? { params: { warehouseId: wId } } : undefined)
                if (res.data.batches && res.data.batches.length > 0) {
                    // Filter batches with positive quantity and sort by expiry date (ASC)
                    const validBatches = res.data.batches
                        .filter((b: any) => b.quantity > 0)
                        .sort((a: any, b: any) => new Date(a.expiryDate).getTime() - new Date(b.expiryDate).getTime())

                    if (validBatches.length > 0) {
                        setAvailableBatches(validBatches)
                        setSelectedProductForBatch(product)
                        setModalSearchTerm('')
                    } else {
                        // Check if stock exists but in other warehouse
                        if (product.otherStock && product.otherStock > 0) {
                             alert(`No hay lotes en este almacén. Disponibles ${product.otherStock} en otros almacenes.`)
                        } else {
                             alert('No hay lotes con stock disponible para este producto')
                        }
                    }
                } else {
                    alert('No hay lotes registrados para este producto')
                }
            } catch (err) {
                console.error(err)
                alert('Error al cargar lotes')
            } finally {
                setLoadingBatches(false)
            }
            return
        }

    if (product.productType === 'IMEI') {
        try {
            const wId = user?.warehouseId ? Number(user.warehouseId) : null
            if (!wId && !isAdmin) {
                alert('Tu usuario no tiene una tienda asignada')
                return
            }
            const res = await api.get(`/products/${product.id}`, wId ? { params: { warehouseId: wId } } : undefined)
            if (res.data.imeis && res.data.imeis.length > 0) {
                // Filter out IMEIs already in cart
                const usedImeis = cart.filter(c => c.id === product.id && c.imei).map(c => c.imei)
                const available = res.data.imeis.filter((i: string) => !usedImeis.includes(i))

                if (available.length > 0) {
                    setAvailableImeis(available)
                    setSelectedProductForImei(product)
                    setModalSearchTerm('')
                } else {
                     if (product.otherStock && product.otherStock > 0) {
                          alert(`No hay IMEIs en este almacén. Disponibles ${product.otherStock} en otros.`)
                     } else {
                          alert('Todos los IMEIs ya están en el carrito o no hay disponibles en este almacén')
                     }
                }
            } else {
                if (product.otherStock && product.otherStock > 0) {
                    alert(`No hay IMEIs en este almacén. Disponibles ${product.otherStock} en otros.`)
                } else {
                    alert('No hay IMEIs registrados para este producto en este almacén')
                }
            }
        } catch (err) {
            console.error(err)
            alert('Error al cargar IMEIs')
        }
        return
    }

    if (product.productType === 'SERIAL') {
        try {
            const wId = user?.warehouseId ? Number(user.warehouseId) : null
            if (!wId && !isAdmin) {
                alert('Tu usuario no tiene una tienda asignada')
                return
            }
            const res = await api.get(`/products/${product.id}`, wId ? { params: { warehouseId: wId } } : undefined)
            if (res.data.serials && res.data.serials.length > 0) {
                 // Filter out Serials already in cart
                 const usedSerials = cart.filter(c => c.id === product.id && c.serial).map(c => c.serial)
                 const available = res.data.serials.filter((s: string) => !usedSerials.includes(s))

                if (available.length > 0) {
                    setAvailableSerials(available)
                    setSelectedProductForSerial(product)
                    setModalSearchTerm('')
                } else {
                     if (product.otherStock && product.otherStock > 0) {
                          alert(`No hay Seriales en este almacén. Disponibles ${product.otherStock} en otros.`)
                     } else {
                          alert('Todos los Seriales ya están en el carrito o no hay disponibles en este almacén')
                     }
                }
            } else {
                if (product.otherStock && product.otherStock > 0) {
                    alert(`No hay Seriales en este almacén. Disponibles ${product.otherStock} en otros.`)
                } else {
                    alert('No hay Seriales registrados para este producto en este almacén')
                }
            }
        } catch (err) {
            console.error(err)
            alert('Error al cargar Seriales')
        }
        return
    }

    setCart(prev => {
      // General product logic
      const existing = prev.find(item => item.id === product.id && !item.batchNo && !item.imei && !item.serial)
      if (existing) {
        if (existing.quantity >= product.stock) {
          alert(`Stock insuficiente. Solo hay ${product.stock} disponibles.`)
          return prev
        }
        return prev.map(item =>
          (item.id === product.id && !item.batchNo && !item.imei && !item.serial)
            ? { ...item, quantity: item.quantity + 1 }
            : item
        )
      }
      return [...prev, { ...product, quantity: 1, originalPrice: product.price, priceSource: 'BASE' }]
    })
  }

  const handleScannedProductCode = async (rawValue: string) => {
    const scannedValue = String(rawValue || '').trim()
    if (!scannedValue) return

    setSearchTerm(scannedValue)

    const normalizedValue = scannedValue.toLowerCase()
    let exactMatches = products.filter(product => {
      const productCode = String(product.productCode || '').trim().toLowerCase()
      const sku = String(product.sku || '').trim().toLowerCase()
      return productCode === normalizedValue || sku === normalizedValue
    })

    if (exactMatches.length === 0) {
      try {
        const wId = user?.warehouseId ? Number(user.warehouseId) : null
        const response = await getProducts({
          paged: true,
          page: 1,
          limit: 10,
          search: scannedValue,
          stockFilter: isQuoteMode ? undefined : 'with_stock',
          warehouseId: wId,
        })
        const remoteProducts = Array.isArray(response?.data) ? response.data : []
        exactMatches = remoteProducts.filter(product => {
          const productCode = String(product.productCode || '').trim().toLowerCase()
          const sku = String(product.sku || '').trim().toLowerCase()
          return productCode === normalizedValue || sku === normalizedValue
        })
      } catch (error) {
        console.error('Error searching scanned product:', error)
      }
    }

    if (exactMatches.length === 1) {
      await addToCart(exactMatches[0])
    }
  }

  const addBatchToCart = (product: Product, batch: {batchNo: string, expiryDate: string, quantity: number}, qty: number) => {
      setCart(prev => {
          const existing = prev.find(item => item.id === product.id && item.batchNo === batch.batchNo)
          if (existing) {
              const newQty = existing.quantity + qty
              if (newQty > batch.quantity) {
                  alert(`Stock insuficiente en lote. Solo hay ${batch.quantity} disponibles.`)
                  return prev
              }
              return prev.map(item =>
                  (item.id === product.id && item.batchNo === batch.batchNo)
                  ? { ...item, quantity: newQty }
                  : item
              )
          }
          return [...prev, {
              ...product,
              quantity: qty,
              originalPrice: product.price,
              priceSource: 'BASE',
              batchNo: batch.batchNo,
              expiryDate: batch.expiryDate,
              maxQuantity: batch.quantity
          }]
      })
      setSelectedProductForBatch(null)
  }

  const addImeiToCart = (product: Product, imei: string) => {
      setCart(prev => {
          // Check uniqueness just in case
          if (prev.some(item => item.id === product.id && item.imei === imei)) {
              return prev
          }
          return [...prev, {
              ...product,
              quantity: 1,
              originalPrice: product.price,
              priceSource: 'BASE',
              imei: imei,
              maxQuantity: 1 // Unique item
          }]
      })
      setSelectedProductForImei(null)
  }

  const addSerialToCart = (product: Product, serial: string) => {
      setCart(prev => {
          if (prev.some(item => item.id === product.id && item.serial === serial)) {
              return prev
          }
          return [...prev, {
              ...product,
              quantity: 1,
              originalPrice: product.price,
              priceSource: 'BASE',
              serial: serial,
              maxQuantity: 1 // Unique item
          }]
      })
      setSelectedProductForSerial(null)
  }

  const updatePrice = (
    productId: number,
    newPrice: number,
    batchNo?: string,
    imei?: string,
    serial?: string,
    priceSource: CartItem['priceSource'] = 'BASE'
  ) => {
    setCart(prev => prev.map(item => {
      const isTarget = item.id === productId &&
                       item.batchNo === batchNo &&
                       item.imei === imei &&
                       item.serial === serial

      if (isTarget) {
        return { ...item, price: newPrice, priceSource }
      }
      return item
    }))
  }

  const handleManualPriceChange = (productId: number, value: string, batchNo?: string, imei?: string, serial?: string) => {
    const manualPrice = Number(value)
    if (!Number.isFinite(manualPrice) || manualPrice <= 0) return
    updatePrice(productId, manualPrice, batchNo, imei, serial, 'MANUAL')
  }

  const updateQuantity = (productId: number, delta: number, batchNo?: string, imei?: string, serial?: string) => {
    setCart(prev => prev.map(item => {
      const isTarget = item.id === productId &&
                       item.batchNo === batchNo &&
                       item.imei === imei &&
                       item.serial === serial

      if (isTarget) {
        const newQty = item.quantity + delta
        if (newQty < 1) return item

        if (isQuoteMode) {
          return { ...item, quantity: newQty }
        }

        const limit = item.maxQuantity || item.stock
        if (newQty > limit) {
          alert(`Stock insuficiente. Solo hay ${limit} disponibles.`)
          return item
        }
        return { ...item, quantity: newQty }
      }
      return item
    }))
  }

  const handleQuantityChange = (productId: number, value: string, batchNo?: string, imei?: string, serial?: string) => {
    const newQty = parseInt(value)
    if (isNaN(newQty)) return

    setCart(prev => prev.map(item => {
      const isTarget = item.id === productId &&
                       item.batchNo === batchNo &&
                       item.imei === imei &&
                       item.serial === serial

      if (isTarget) {
        if (newQty < 1) return item

        if (isQuoteMode) {
          return { ...item, quantity: newQty }
        }

        const limit = item.maxQuantity || item.stock
        if (newQty > limit) {
          alert(`Stock insuficiente. Solo hay ${limit} disponibles.`)
          return { ...item, quantity: limit }
        }
        return { ...item, quantity: newQty }
      }
      return item
    }))
  }

  const removeFromCart = (productId: number, batchNo?: string, imei?: string, serial?: string) => {
    setCart(prev => prev.filter(item => !(
        item.id === productId &&
        item.batchNo === batchNo &&
        item.imei === imei &&
        item.serial === serial
    )))
  }

  const clearFilters = () => {
    setSearchTerm('')
    setSelectedCategory(null)
    setSelectedBrand(null)
    setSelectedDepartment(null)
    setCurrentPage(1)
  }

  const totalPages = Math.max(1, Math.ceil(totalProducts / productsPerPage))

  const total = useMemo(() => {
    return cart.reduce((sum, item) => sum + (item.price * item.quantity), 0)
  }, [cart])

  const totalUnits = useMemo(() => {
    return cart.reduce((sum, item) => sum + Number(item.quantity || 0), 0)
  }, [cart])

  const creditDownPaymentAmount = useMemo(() => {
    return Math.max(0, Math.round(Number(creditDownPayment || 0) * 100) / 100)
  }, [creditDownPayment])

  const creditBaseTotal = useMemo(() => {
    return Math.round(Math.max(0, total - creditDownPaymentAmount) * 100) / 100
  }, [total, creditDownPaymentAmount])

  useEffect(() => {
    if (paymentMethod !== 'CREDIT') {
      setCreditInlineAlert(null)
    }
  }, [paymentMethod])

  const creditInstallmentsTotal = useMemo(() => {
    return Math.round(creditInstallments.reduce((sum, installment) => sum + (Number(installment.amount || 0) || 0), 0) * 100) / 100
  }, [creditInstallments])

  const creditDifference = useMemo(() => {
    return Math.round((creditBaseTotal - creditInstallmentsTotal) * 100) / 100
  }, [creditBaseTotal, creditInstallmentsTotal])

  useEffect(() => {
    if (paymentMethod !== 'CREDIT') return
    if (creditInstallments.length === 0) {
      setCreditInstallments(buildCreditInstallmentDrafts(creditBaseTotal, 1))
      return
    }

    const allAmountsEmpty = creditInstallments.every(installment => !Number(installment.amount || 0))
    if (allAmountsEmpty && creditBaseTotal > 0) {
      setCreditInstallments(prev => buildCreditInstallmentDrafts(creditBaseTotal, prev.length || 1, prev[0]?.dueDate))
    }
  }, [paymentMethod, creditBaseTotal, creditInstallments])

  useEffect(() => {
    if (paymentMethod !== 'CREDIT') return
    setCreditPlanConfirmed(false)
  }, [paymentMethod, creditDownPayment, creditInstallments])

  const shouldCollapsePhonePayment = isPhoneViewport
  const showPhoneProductsOnly = shouldCollapsePhonePayment && !isPhonePaymentPanelOpen
  const showCartChrome = isPhoneViewport ? !showPhoneProductsOnly : true
  const showDesktopCheckout = !isPhoneViewport && cart.length > 0
  const showExpandedPaymentPanel = !shouldCollapsePhonePayment || isPhonePaymentPanelOpen
  const showCartItemsPanel = !shouldCollapsePhonePayment || !isPhonePaymentPanelOpen
  const showCustomerPicker = !isQuoteMode && (isCompactPosViewport ? isMobileCartOpen : showCartChrome)
  const showCustomerPickerInSummary = Boolean(
    showCustomerPicker
    && isPhoneViewport
    && shouldCollapsePhonePayment
    && !isPhonePaymentPanelOpen,
  )
  const showCustomerPickerAtTop = showCustomerPicker && !showCustomerPickerInSummary

  const selectedCustomerRow = useMemo(
    () => (selectedCustomer ? customers.find(customer => customer.id === selectedCustomer) : undefined),
    [customers, selectedCustomer],
  )

  const filteredCustomersForPicker = useMemo(() => {
    const query = customerPickerSearch.trim().toLowerCase()
    if (!query) return customers
    return customers.filter(customer => {
      const name = String(customer.name || '').toLowerCase()
      const document = String(customer.document || '').toLowerCase()
      const phone = String(customer.phone || '').toLowerCase()
      return name.includes(query) || document.includes(query) || phone.includes(query)
    })
  }, [customers, customerPickerSearch])

  useEffect(() => {
    if (!customerDialogOpen) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [customerDialogOpen])

  const previousCartLengthRef = useRef(0)
  useEffect(() => {
    const previousLength = previousCartLengthRef.current
    previousCartLengthRef.current = cart.length
    if (!isCompactPosViewport) return
    if (previousLength === 0 && cart.length > 0) {
      setIsMobileCartOpen(true)
    }
  }, [cart.length, isCompactPosViewport])

  const projectedCostTotal = useMemo(() => {
    if (!canViewProjectedProfit) return 0
    return cart.reduce((sum, item) => sum + (Number(item.cost || 0) * item.quantity), 0)
  }, [canViewProjectedProfit, cart])

  const projectedProfitTotal = useMemo(() => {
    if (!canViewProjectedProfit) return 0
    return total - projectedCostTotal
  }, [canViewProjectedProfit, total, projectedCostTotal])

  const projectedMargin = useMemo(() => {
    if (!canViewProjectedProfit || total <= 0) return 0
    return (projectedProfitTotal / total) * 100
  }, [canViewProjectedProfit, total, projectedProfitTotal])

  const formatMoney = (value: number) => formatCurrency(Number(value || 0), config?.currency)

  const resetCurrentSale = () => {
    setCart([])
    setSelectedCustomer(null)
    setPaymentMethod('CASH')
    setReceivedAmount('')
    setReferenceNumber('')
    setCreditDownPayment('0')
    setCreditInstallments(buildCreditInstallmentDrafts(0, 1))
    setCreditPlanConfirmed(false)
    setCreditContractPayload(null)
    setCreditInlineAlert(null)
    setSendCreditFlowActive(false)
    setIsSendIntentModalOpen(false)
    setIsCreditPlanModalOpen(false)
    setIsPhonePaymentPanelOpen(false)
    setCurrentServerDraftId(null)
  }

  const regenerateCreditInstallments = (count = creditInstallments.length || 1) => {
    setCreditInstallments(prev => buildCreditInstallmentDrafts(creditBaseTotal, count, prev[0]?.dueDate))
  }

  const updateCreditInstallment = (index: number, field: keyof CreditInstallmentDraft, value: string) => {
    setCreditInstallments(prev => prev.map((installment, installmentIndex) => (
      installmentIndex === index
        ? { ...installment, [field]: value }
        : installment
    )))
  }

  const addCreditInstallment = () => {
    setCreditInstallments(prev => {
      const lastDueDate = prev[prev.length - 1]?.dueDate || addDaysToInputDate(new Date(), 30)
      return [
        ...prev,
        {
          amount: '0.00',
          dueDate: addDaysToInputDate(lastDueDate, 30),
        },
      ]
    })
  }

  const removeCreditInstallment = (index: number) => {
    setCreditInstallments(prev => {
      if (prev.length <= 1) return prev
      return prev.filter((_, installmentIndex) => installmentIndex !== index)
    })
  }

  const downloadTicketPdf = (blobUrl: string, saleId: number) => {
    const link = document.createElement('a')
    link.href = blobUrl
    link.download = `ticket-venta-${saleId}.pdf`
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
  }

  const escapeHtml = (value: unknown) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')

  const getPriceSourceLabel = (source?: CartItem['priceSource']) => {
    if (source === 'PRICE2') return 'P2'
    if (source === 'PRICE3') return 'P3'
    if (source === 'MANUAL') return 'Manual'
    return 'Base'
  }

  const buildPrintableTicketHtml = (
    saleId: number,
    date: string,
    items: CartItem[],
    totalAmount: number,
    paymentDetails?: any,
    customer?: Customer
  ) => {
    const logoBlock = buildPrintLogoHtml(config?.logoUrl, companyName, { maxWidth: 110, maxHeight: 40, marginBottom: 4 })
    const paymentLines: string[] = []
    if (paymentDetails?.paymentMethod === 'CASH') {
      paymentLines.push(`Efectivo: ${formatNumber(Number(paymentDetails.receivedAmount || 0))}`)
      paymentLines.push(`Cambio: ${formatNumber(Number(paymentDetails.changeAmount || 0))}`)
    } else if (paymentDetails?.paymentMethod === 'CARD') {
      paymentLines.push(`Tarjeta Ref: ${paymentDetails.referenceNumber || ''}`)
    } else if (paymentDetails?.paymentMethod === 'DEPOSIT') {
      paymentLines.push(`Deposito Ref: ${paymentDetails.referenceNumber || ''}`)
    } else if (paymentDetails?.paymentMethod === 'CREDIT') {
      paymentLines.push('Venta a credito')
    }

    const itemsHtml = items
      .map(item => {
        const lineTotal = item.price * item.quantity
        const detailLines = buildSaleItemTicketDetailLines(item)
        const detailsHtml = detailLines
          .map(line => `<div class="item-meta">${escapeHtml(line)}</div>`)
          .join('')
        return `
          <div class="item-block">
            <div class="row item">
              <div class="name">${escapeHtml(item.name)}</div>
              <div class="qty">${escapeHtml(formatNumber(item.quantity, 0))} x ${escapeHtml(formatNumber(item.price))}</div>
              <div class="line-total">${escapeHtml(formatNumber(lineTotal))}</div>
            </div>
            ${detailsHtml}
          </div>
        `
      })
      .join('')

    const paymentHtml = paymentLines
      .map(line => `<div class="payment-line">${escapeHtml(line)}</div>`)
      .join('')

    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Ticket Venta ${escapeHtml(saleId)}</title>
    <style>
      @page { size: 80mm auto; margin: 4mm; }
      html, body { margin: 0; padding: 0; background: #fff; }
      body { font-family: Arial, sans-serif; font-size: 11px; color: #000; }
      .ticket { width: 72mm; margin: 0 auto; padding: 2mm 0; }
      .center { text-align: center; }
      .muted { margin-top: 2mm; }
      .divider { border-top: 1px dashed #000; margin: 3mm 0; }
      .row { display: flex; gap: 2mm; align-items: flex-start; }
      .item-block { margin-bottom: 2.5mm; }
      .item { margin-bottom: 0.5mm; }
      .item-meta { font-size: 9px; line-height: 1.25; padding-left: 1mm; color: #222; word-break: break-word; }
      .name { flex: 1; word-break: break-word; }
      .qty, .line-total { white-space: nowrap; }
      .line-total { margin-left: auto; }
      .total { font-weight: 700; font-size: 12px; text-align: right; }
      .payment-line { margin-top: 1mm; }
    </style>
  </head>
  <body>
    <div class="ticket">
      ${logoBlock}
      <div class="center"><strong>${escapeHtml(companyName)}</strong></div>
      <div class="center muted">Fecha: ${escapeHtml(date)}</div>
      <div class="center muted">Venta #${escapeHtml(saleId)}</div>
      ${customer ? `<div class="center muted">Cliente: ${escapeHtml(customer.name)}</div>` : ''}
      <div class="divider"></div>
      ${itemsHtml}
      <div class="divider"></div>
      <div class="total">TOTAL: ${escapeHtml(formatMoney(totalAmount))}</div>
      ${paymentHtml ? `<div class="divider"></div>${paymentHtml}` : ''}
    </div>
    <script>
      window.onload = function () {
        setTimeout(function () {
          try {
            window.focus();
            window.print();
          } catch (error) {}
        }, 150);
      };
    </script>
  </body>
</html>`
  }

  const printTicketHtml = (
    blobUrl: string,
    saleId: number,
    date: string,
    items: CartItem[],
    totalAmount: number,
    paymentDetails?: any,
    customer?: Customer,
    printWindow?: Window | null
  ) => {
    const printableHtml = buildPrintableTicketHtml(saleId, date, items, totalAmount, paymentDetails, customer)

    if (printWindow && !printWindow.closed) {
      try {
        printWindow.document.open()
        printWindow.document.write(printableHtml)
        printWindow.document.close()
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60000)
        return
      } catch (error) {
        try {
          printWindow.close()
        } catch {}
      }
    }

    const iframe = iframeRef.current
    const frameWindow = iframe?.contentWindow
    const frameDocument = frameWindow?.document

    if (!iframe || !frameWindow || !frameDocument) {
      downloadTicketPdf(blobUrl, saleId)
      return
    }

    try {
      frameDocument.open()
      frameDocument.write(printableHtml)
      frameDocument.close()


      window.setTimeout(() => {
        try {
          frameWindow.focus()
          frameWindow.print()
        } catch (error) {
          downloadTicketPdf(blobUrl, saleId)
          return
        }
      }, 300)

      window.setTimeout(() => {
        try {
          iframe.src = 'about:blank'
        } catch {}
        URL.revokeObjectURL(blobUrl)
      }, 60000)
    } catch (error) {
      downloadTicketPdf(blobUrl, saleId)
    }
  }

  const buildQuoteNo = () => {
    const now = new Date()
    return `COT-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`
  }

  const buildPrintableQuoteHtml = (
    quoteNo: string,
    date: string,
    items: CartItem[],
    totalAmount: number,
    customer?: Customer
  ) => {
    const logoBlock = buildPrintLogoHtml(config?.logoUrl, companyName, { maxWidth: 160, maxHeight: 60, marginBottom: 10, align: 'left' })
    const itemsHtml = items
      .map(item => {
        const lineTotal = item.price * item.quantity
        return `
          <tr>
            <td>${escapeHtml(item.name)}</td>
            <td>${escapeHtml(item.sku || item.productCode || '')}</td>
            <td style="text-align:center;">${escapeHtml(formatNumber(item.quantity, 0))}</td>
            <td style="text-align:right;">${escapeHtml(formatNumber(item.price))}</td>
            <td style="text-align:right;">${escapeHtml(formatNumber(lineTotal))}</td>
          </tr>
        `
      })
      .join('')

    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Cotizacion ${escapeHtml(quoteNo)}</title>
    <style>
      @page { size: A4; margin: 12mm; }
      html, body { margin: 0; padding: 0; background: #fff; color: #111827; font-family: Arial, sans-serif; }
      body { font-size: 12px; }
      .sheet { max-width: 180mm; margin: 0 auto; padding: 8mm 0; }
      .header { display: flex; justify-content: space-between; gap: 16px; align-items: flex-start; }
      .title { font-size: 24px; font-weight: 700; margin: 0 0 4px; }
      .company { font-size: 18px; font-weight: 700; margin: 0 0 6px; }
      .meta, .note { color: #4b5563; }
      .note { margin-top: 14px; padding: 10px 12px; border-radius: 10px; background: #f3f4f6; }
      table { width: 100%; border-collapse: collapse; margin-top: 18px; }
      th, td { border-bottom: 1px solid #e5e7eb; padding: 8px; vertical-align: top; }
      th { background: #f9fafb; text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
      .summary { margin-top: 18px; margin-left: auto; width: 90mm; }
      .summary-row { display: flex; justify-content: space-between; padding: 6px 0; border-bottom: 1px solid #e5e7eb; }
      .summary-row.total { font-size: 16px; font-weight: 700; }
      .footer { margin-top: 26px; color: #6b7280; font-size: 11px; }
    </style>
  </head>
  <body>
    <div class="sheet">
      <div class="header">
        <div>
          ${logoBlock}
          <div class="company">${escapeHtml(companyName)}</div>
          <h1 class="title">Cotizacion</h1>
          <div class="meta">Cliente: ${escapeHtml(customer?.name || 'CLIENTE GENERAL')}</div>
          <div class="meta">Fecha: ${escapeHtml(date)}</div>
        </div>
        <div>
          <div class="meta"><strong>No.:</strong> ${escapeHtml(quoteNo)}</div>
          <div class="meta"><strong>Tienda:</strong> ${escapeHtml(user?.warehouseName || 'GENERAL')}</div>
        </div>
      </div>

      <table>
        <thead>
          <tr>
            <th>Producto</th>
            <th>SKU/COD</th>
            <th>Cant.</th>
            <th>Precio</th>
            <th>Total</th>
          </tr>
        </thead>
        <tbody>
          ${itemsHtml}
        </tbody>
      </table>

      <div class="summary">
        <div class="summary-row total"><span>Total cotizado</span><span>${escapeHtml(formatNumber(totalAmount))}</span></div>
      </div>

      <div class="note">Esta cotizacion es informativa y no afecta inventario ni caja. El documento muestra unicamente informacion comercial apta para entregar al cliente.</div>
      <div class="footer">Documento generado desde POS.</div>
    </div>
    <script>
      window.onload = function () {
        setTimeout(function () {
          try {
            window.focus();
            window.print();
          } catch (error) {}
        }, 150);
      };
    </script>
  </body>
</html>`
  }

  const printQuoteHtml = (quoteNo: string, date: string, items: CartItem[], totalAmount: number, customer?: Customer) => {
    const printableHtml = buildPrintableQuoteHtml(quoteNo, date, items, totalAmount, customer)
    const printWindow = window.open('', `dtmpos-quote-${Date.now()}`, 'width=960,height=720,left=120,top=80')

    if (printWindow && !printWindow.closed) {
      try {
        printWindow.document.open()
        printWindow.document.write(printableHtml)
        printWindow.document.close()
        return
      } catch (error) {
        try {
          printWindow.close()
        } catch {}
      }
    }

    const iframe = iframeRef.current
    const frameWindow = iframe?.contentWindow
    const frameDocument = frameWindow?.document

    if (!iframe || !frameWindow || !frameDocument) {
      alert('No se pudo abrir la impresion de la cotizacion. Intenta permitir ventanas emergentes.')
      return
    }

    try {
      frameDocument.open()
      frameDocument.write(printableHtml)
      frameDocument.close()
      window.setTimeout(() => {
        try {
          frameWindow.focus()
          frameWindow.print()
        } catch (error) {
          alert('No se pudo imprimir la cotizacion.')
        }
      }, 300)
    } catch (error) {
      alert('No se pudo generar la cotizacion.')
    }
  }

  const handleGenerateQuote = () => {
    if (cart.length === 0) return

    const quoteData: GeneratedQuote = {
      quoteNo: buildQuoteNo(),
      date: formatDateTime(new Date()),
      items: [...cart],
      total,
      customer: selectedCustomer ? customers.find(c => c.id === selectedCustomer) : undefined,
    }

    setLastQuote(quoteData)
    printQuoteHtml(quoteData.quoteNo, quoteData.date, quoteData.items, quoteData.total, quoteData.customer)
  }

  const buildHeldSale = (): HeldSale => {
    const customer = selectedCustomer ? customers.find(c => c.id === selectedCustomer) : undefined
    const now = new Date()
    return {
      id: `${now.getTime()}_${Math.random().toString(36).slice(2, 8)}`,
      name: `Espera ${now.toLocaleTimeString('es-DO', { hour: '2-digit', minute: '2-digit' })}`,
      savedAt: now.toISOString(),
      customerId: selectedCustomer,
      customerName: customer?.name,
      cart: [...cart],
      paymentMethod,
      receivedAmount,
      referenceNumber,
      creditDownPayment,
      creditInstallments: creditInstallments.map(installment => ({ ...installment })),
      creditPlanConfirmed,
      creditContractPayload,
      creditContractCustomer: { ...creditContractCustomer },
      creditContractWarrantyTime,
      creditContractRefs: creditContractRefs.map(r => ({ ...r })),
      total
    }
  }

  const holdCurrentSale = (silent = false) => {
    if (cart.length === 0) {
      if (!silent) alert(`No hay una ${isQuoteMode ? 'cotización' : 'venta'} activa para poner en espera`)
      return false
    }

    const heldSale = buildHeldSale()
    setHeldSales(prev => [heldSale, ...prev])
    resetCurrentSale()

    if (!silent) {
      alert(`${isQuoteMode ? 'Cotización' : 'Venta'} guardada en espera: ${heldSale.name}`)
    }
    return true
  }

  const deleteHeldSale = (heldSaleId: string) => {
    setHeldSales(prev => prev.filter(sale => sale.id !== heldSaleId))
  }

  const resumeHeldSale = (heldSaleId: string) => {
    const heldSale = heldSales.find(sale => sale.id === heldSaleId)
    if (!heldSale) return

    let currentHeldSale: HeldSale | null = null
    if (cart.length > 0) {
      const confirmSwap = window.confirm('Ya tienes una venta activa. Aceptar guardara la actual en espera y retomara la seleccionada.')
      if (!confirmSwap) return
      currentHeldSale = buildHeldSale()
    }

    setHeldSales(prev => {
      const remaining = prev.filter(sale => sale.id !== heldSaleId)
      return currentHeldSale ? [currentHeldSale, ...remaining] : remaining
    })

    setCart(heldSale.cart)
    setSelectedCustomer(heldSale.customerId)
    setPaymentMethod(heldSale.paymentMethod)
    setReceivedAmount(heldSale.receivedAmount)
    setReferenceNumber(heldSale.referenceNumber)
    setCreditDownPayment(String((heldSale as any)?.creditDownPayment ?? '0'))
    setCreditContractCustomer((heldSale as any)?.creditContractCustomer
      ? { ...(heldSale as any).creditContractCustomer }
      : creditContractCustomer)
    setCreditContractWarrantyTime(String((heldSale as any)?.creditContractWarrantyTime ?? ''))
    setCreditContractRefs(Array.isArray((heldSale as any)?.creditContractRefs) ? (heldSale as any).creditContractRefs : creditContractRefs)
    setCreditContractPayload((heldSale as any)?.creditContractPayload ?? null)
    setCreditPlanConfirmed(Boolean((heldSale as any)?.creditPlanConfirmed))
    setCreditInstallments(normalizeStoredCreditInstallments(heldSale.creditInstallments).length
      ? normalizeStoredCreditInstallments(heldSale.creditInstallments)
      : buildCreditInstallmentDrafts(heldSale.total, 1))
    setIsHeldSalesModalOpen(false)
    alert(`${isQuoteMode ? 'Cotización' : 'Venta'} retomada: ${heldSale.name}`)
  }

  const generateTicket = async (saleId: number, date: string, items: CartItem[], totalAmount: number, paymentDetails?: any, customer?: Customer, printWindow?: Window | null) => {
    if (String(paymentDetails?.paymentMethod || '').toUpperCase() === 'CREDIT') {
      try {
        const meta = await getCreditContractBySale(saleId)
        if (!meta?.contract?.buyer_signed_at) {
          alert('No se puede imprimir el ticket/plan de cuotas sin contrato firmado')
          return
        }
      } catch {
        alert('No se pudo validar contrato para imprimir el ticket/plan de cuotas')
        return
      }
    }

    const totalHeight = estimateThermalTicketHeight(items, customer ? 98 : 93)

    const doc = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: [80, totalHeight]
    })

    const logoHeight = await addLogoToPdf(doc, config?.logoUrl, { x: 28, y: 4, maxWidth: 24, maxHeight: 18 })
    const headerTextY = logoHeight > 0 ? 27 : 5

    doc.setFontSize(10)
    doc.text(companyName, 40, headerTextY, { align: 'center' })
    doc.setFontSize(8)
    doc.text(`Fecha: ${date}`, 5, headerTextY + 10)
    doc.text(`Venta #${saleId}`, 5, headerTextY + 15)

    if (customer) {
      doc.text(`Cliente: ${customer.name}`, 5, headerTextY + 20)
    }

    const dividerY = headerTextY + (customer ? 25 : 20)
    doc.line(5, dividerY, 75, dividerY)

    let y = appendThermalTicketItems(
      doc,
      dividerY + 5,
      items,
      value => formatNumber(value, 0),
      value => formatNumber(value)
    )

    doc.line(5, y, 75, y)
    y += 5
    doc.setFontSize(10)
    doc.text(`TOTAL: ${formatMoney(totalAmount)}`, 75, y, { align: 'right' })

    y += 5
    doc.setFontSize(8)
    if (paymentDetails) {
       if (paymentDetails.paymentMethod === 'CASH') {
          doc.text(`Efectivo: ${formatNumber(Number(paymentDetails.receivedAmount))}`, 5, y)
          y += 4
          doc.text(`Cambio: ${formatNumber(Number(paymentDetails.changeAmount))}`, 5, y)
       } else if (paymentDetails.paymentMethod === 'CARD') {
          doc.text(`Tarjeta Ref: ${paymentDetails.referenceNumber}`, 5, y)
       } else if (paymentDetails.paymentMethod === 'DEPOSIT') {
          doc.text(`Depósito Ref: ${paymentDetails.referenceNumber}`, 5, y)
       } else if (paymentDetails.paymentMethod === 'CREDIT') {
          doc.text(`Venta a Crédito`, 5, y)
       } else if (paymentDetails.paymentMethod === 'PENDING') {
          doc.text(`Pendiente de cobro en caja`, 5, y)
       }
    }

    // Imprimir usando iframe para evitar bloqueo de popups
    const blob = doc.output('blob')
    const blobUrl = URL.createObjectURL(blob)

    printTicketHtml(blobUrl, saleId, date, items, totalAmount, paymentDetails, customer, printWindow)
  }

  const openCreditContractModal = () => {
    if (!selectedCustomer) {
      setCreditInlineAlert({ kind: 'error', text: 'Selecciona un cliente antes de completar el contrato.' })
      return
    }
    const c = customers.find(x => x.id === selectedCustomer)
    setCreditContractCustomer((prev) => ({
      ...prev,
      phone: String((c as any)?.phone || prev.phone || ''),
      address: String((c as any)?.address || prev.address || ''),
      dpi: String((c as any)?.document || prev.dpi || ''),
      age: String((c as any)?.age ?? prev.age ?? ''),
      nationality: String((c as any)?.nationality || prev.nationality || 'guatemalteco(a)'),
      civilStatus: String((c as any)?.civil_status || prev.civilStatus || ''),
      occupation: String((c as any)?.occupation || prev.occupation || ''),
      municipality: String((c as any)?.municipality || prev.municipality || ''),
      department: String((c as any)?.department || prev.department || ''),
    }))
    setCreditContractSignatureFile(null)
    setCreditContractModalOpen(true)
  }

  const submitCreditContract = async () => {
    if (!creditContractSignatureFile) {
      alert('Firma del comprador requerida')
      return
    }
    if (!selectedCustomer) {
      setCreditInlineAlert({ kind: 'error', text: 'Selecciona un cliente antes de guardar el contrato.' })
      return
    }
    const buyerSignatureData = await fileToDataUrl(creditContractSignatureFile)
    setCreditContractPayload({
      customerId: selectedCustomer,
      customer: {
        phone: creditContractCustomer.phone,
        address: creditContractCustomer.address,
        dpi: creditContractCustomer.dpi,
        age: creditContractCustomer.age,
        nationality: creditContractCustomer.nationality,
        civilStatus: creditContractCustomer.civilStatus,
        occupation: creditContractCustomer.occupation,
        municipality: creditContractCustomer.municipality,
        department: creditContractCustomer.department,
      },
      warrantyTime: creditContractWarrantyTime,
      references: creditContractRefs.map(r => ({ name: r.name, phone: r.phone })),
      buyerSignatureData,
    })
    setCreditInlineAlert({ kind: 'ok', text: 'Contrato firmado listo.' })
    setCreditContractModalOpen(false)
    if (sendCreditFlowActive) {
      setIsCreditPlanModalOpen(true)
    }
  }

  const executeSendToCashRegister = async (asCredit: boolean) => {
    const selectedCustomerRow = selectedCustomer ? customers.find(c => c.id === selectedCustomer) : undefined
    if (!selectedCustomerRow || !String(selectedCustomerRow.name || '').trim()) {
      alert('Debes seleccionar un cliente real (con nombre) para enviar la venta a caja')
      return false
    }

    if (asCredit) {
      if (!creditContractPayload) {
        setCreditInlineAlert({ kind: 'error', text: 'Completa y guarda el contrato de crédito.' })
        openCreditContractModal()
        return false
      }
      if (creditDownPaymentAmount >= total - 0.01) {
        setCreditInlineAlert({ kind: 'error', text: 'El enganche debe ser menor al total de la venta.' })
        setIsCreditPlanModalOpen(true)
        return false
      }
      const creditPlan = validateCreditInstallments(creditInstallments, creditBaseTotal)
      if (!creditPlan.valid) {
        setCreditInlineAlert({ kind: 'error', text: creditPlan.error })
        setIsCreditPlanModalOpen(true)
        return false
      }
    }

    setLoading(true)
    try {
      const body: Record<string, unknown> = {
        customerId: selectedCustomer,
        items: cart.map(item => ({
          productId: item.id,
          quantity: item.quantity,
          price: item.price,
          priceSource: item.priceSource || 'BASE',
          batchNo: item.batchNo,
          expiryDate: item.expiryDate,
          imei: item.imei,
          serial: item.serial
        })),
        total,
        sendToCashier: true,
      }

      if (asCredit) {
        const creditPlan = validateCreditInstallments(creditInstallments, creditBaseTotal)
        body.paymentMethod = 'CREDIT'
        body.downPaymentAmount = creditDownPaymentAmount
        body.creditInstallments = creditPlan.installments
        body.creditContract = creditContractPayload
      }

      const res = await api.post('/sales', body)

      if (res.data.success) {
        const saleData: CompletedSale = {
          saleId: res.data.saleId,
          date: formatDateTime(new Date()),
          items: [...cart],
          total,
          paymentDetails: {
            paymentMethod: 'PENDING',
          },
          customer: selectedCustomerRow
        }

        setLastSale(saleData)
        resetCurrentSale()
        void loadData()
        alert(
          asCredit
            ? `Venta a crédito #${saleData.saleId} enviada a caja (contrato y cuotas incluidos).`
            : `Venta #${saleData.saleId} enviada a caja para cobro.`
        )
        return true
      }
    } catch (err) {
      console.error(err)
      alert((err as any)?.response?.data?.error || 'Error al enviar la venta a caja')
    } finally {
      setLoading(false)
    }
    return false
  }

  const handleSendToCashRegister = () => {
    if (cart.length === 0) return

    const selectedCustomerRow = selectedCustomer ? customers.find(c => c.id === selectedCustomer) : undefined
    if (!selectedCustomerRow || !String(selectedCustomerRow.name || '').trim()) {
      alert('Debes seleccionar un cliente real (con nombre) para enviar la venta a caja')
      return
    }

    setIsSendIntentModalOpen(true)
  }

  const handleSendAsStandard = async () => {
    setIsSendIntentModalOpen(false)
    setSendCreditFlowActive(false)
    setPaymentMethod('CASH')
    await executeSendToCashRegister(false)
  }

  const handleSendAsCredit = () => {
    setIsSendIntentModalOpen(false)
    setSendCreditFlowActive(true)
    setPaymentMethod('CREDIT')
    setCreditPlanConfirmed(false)
    setCreditInlineAlert(null)
    setCreditInstallments(prev => buildCreditInstallmentDrafts(
      Math.round(Math.max(0, total - creditDownPaymentAmount) * 100) / 100,
      Math.max(1, prev.length || 1),
      prev[0]?.dueDate
    ))

    if (creditContractPayload) {
      setIsCreditPlanModalOpen(true)
      return
    }

    openCreditContractModal()
  }

  const handleConfirmCreditPlanAndSend = async () => {
    if (creditDownPaymentAmount >= total - 0.01) {
      setCreditInlineAlert({ kind: 'error', text: 'El enganche debe ser menor al total de la venta.' })
      return
    }
    const creditPlan = validateCreditInstallments(creditInstallments, creditBaseTotal)
    if (!creditPlan.valid) {
      setCreditInlineAlert({ kind: 'error', text: creditPlan.error })
      return
    }
    setCreditPlanConfirmed(true)
    const ok = await executeSendToCashRegister(true)
    if (ok) {
      setIsCreditPlanModalOpen(false)
    }
  }

  const hasSendCreditProgress = () => {
    if (!sendCreditFlowActive) return false
    if (creditContractPayload || creditContractSignatureFile) return true
    if (Number(creditDownPayment || 0) > 0) return true
    const c = creditContractCustomer
    return Boolean(
      c.phone.trim()
      || c.dpi.trim()
      || c.address.trim()
      || c.age.trim()
      || c.civilStatus.trim()
      || c.occupation.trim()
      || c.municipality.trim()
      || c.department.trim()
    )
  }

  const cancelSendCreditFlow = (force = false) => {
    if (!force && hasSendCreditProgress()) {
      const ok = window.confirm('¿Cancelar el envío a crédito? El carrito se mantiene pero perderás contrato, enganche y cuotas no enviados.')
      if (!ok) return
    }
    setSendCreditFlowActive(false)
    setIsSendIntentModalOpen(false)
    setIsCreditPlanModalOpen(false)
    setCreditContractModalOpen(false)
    setCreditContractSignatureFile(null)
    setCreditInlineAlert(null)
    setPaymentMethod('CASH')
  }

  const closeCreditContractModal = () => {
    const hasDraft = creditContractSignatureFile
      || creditContractCustomer.phone.trim()
      || creditContractCustomer.dpi.trim()
      || creditContractCustomer.address.trim()
    if (hasDraft && !creditContractPayload) {
      const ok = window.confirm('¿Cerrar el contrato? Los datos escritos se conservan al volver a abrirlo desde el plan de cuotas.')
      if (!ok) return
    }
    setCreditContractModalOpen(false)
    setCreditContractSignatureFile(null)
  }

  const loadServerDrafts = async () => {
    setServerDraftsLoading(true)
    try {
      const res = await api.get('/sales/drafts', { params: { limit: 100, onlyMine: 1 } })
      const items = Array.isArray(res.data?.items) ? res.data.items : []
      setServerDrafts(items)
      setServerDraftsLoaded(true)
    } catch (err) {
      console.error(err)
      alert((err as any)?.response?.data?.error || 'Error al cargar borradores')
    } finally {
      setServerDraftsLoading(false)
    }
  }

  useEffect(() => {
    if (!isServerDraftsOpen) return
    void loadServerDrafts()
  }, [isServerDraftsOpen])

  const handleSaveServerDraft = async () => {
    if (cart.length === 0) return
    if (!selectedCustomer) {
      if (paymentMethod === 'CREDIT') setCreditInlineAlert({ kind: 'error', text: 'Selecciona un cliente antes de guardar el borrador de crédito.' })
      else alert('Debes seleccionar un cliente para guardar el borrador')
      return
    }

    setLoading(true)
    try {
      if (paymentMethod === 'CREDIT') {
        if (!creditContractPayload) {
          setCreditInlineAlert({ kind: 'error', text: 'Completa el contrato y la firma antes de guardar el borrador.' })
          openCreditContractModal()
          return
        }
        if (!creditPlanConfirmed) {
          setCreditInlineAlert({ kind: 'error', text: 'Confirma el enganche y las cuotas antes de guardar el borrador.' })
          return
        }
        if (creditDownPaymentAmount >= total - 0.01) {
          setCreditInlineAlert({ kind: 'error', text: 'El enganche debe ser menor al total de la venta.' })
          return
        }
        const creditPlan = validateCreditInstallments(creditInstallments, creditBaseTotal)
        if (!creditPlan.valid) {
          setCreditInlineAlert({ kind: 'error', text: creditPlan.error })
          return
        }
      }

      const payload = {
        customerId: selectedCustomer,
        items: cart.map(item => ({
          productId: item.id,
          quantity: item.quantity,
          price: item.price,
          priceSource: item.priceSource || 'BASE',
          batchNo: item.batchNo,
          expiryDate: item.expiryDate,
          imei: item.imei,
          serial: item.serial
        })),
        total,
        paymentMethod: paymentMethod === 'CREDIT' ? 'CREDIT' : undefined,
        downPaymentAmount: paymentMethod === 'CREDIT' ? creditDownPaymentAmount : undefined,
        creditInstallments: paymentMethod === 'CREDIT'
          ? validateCreditInstallments(creditInstallments, creditBaseTotal).installments
          : undefined,
        creditContract: paymentMethod === 'CREDIT' ? creditContractPayload : undefined,
      }

      const res = currentServerDraftId
        ? await api.put(`/sales/${currentServerDraftId}/draft`, payload)
        : await api.post('/sales', { ...payload, saveAsDraft: true })

      if (res.data?.success) {
        const saleId = Number(res.data.saleId || 0)
        if (saleId) setCurrentServerDraftId(saleId)
        await loadServerDrafts()
        alert(saleId ? `Borrador guardado (#${saleId}).` : 'Borrador guardado.')
      }
    } catch (err) {
      console.error(err)
      alert((err as any)?.response?.data?.error || 'Error al guardar el borrador')
    } finally {
      setLoading(false)
    }
  }

  const handleLoadServerDraft = async (draftId: number) => {
    if (!Number.isFinite(draftId) || draftId <= 0) return
    if (cart.length > 0) {
      const ok = window.confirm('Hay productos en el carrito. ¿Deseas reemplazar el carrito con este borrador?')
      if (!ok) return
    }

    setLoading(true)
    try {
      const res = await api.get(`/sales/${draftId}`)
      const sale = res.data
      const items = Array.isArray(sale?.items) ? sale.items : []
      const nextCart: CartItem[] = items.map((it: any) => {
        const productId = Number(it.product_id || 0)
        const baseProduct = products.find(p => p.id === productId)
        const name = String(it.product_name || baseProduct?.name || '')
        const unitPrice = Number(it.unit_price || it.price || 0)
        const quantity = Number(it.quantity || 0)
        const productType = (baseProduct?.productType || it.product_type || 'GENERAL') as any
        return {
          id: productId,
          name,
          price: unitPrice,
          stock: Number(baseProduct?.stock || 0),
          otherStock: baseProduct?.otherStock,
          imageUrl: baseProduct?.imageUrl,
          categoryId: baseProduct?.categoryId,
          brandId: baseProduct?.brandId,
          sku: String(it.sku || baseProduct?.sku || ''),
          productCode: baseProduct?.productCode,
          productType,
          quantity,
          originalPrice: it.original_unit_price != null ? Number(it.original_unit_price) : undefined,
          priceSource: (it.price_source || 'BASE') as any,
          batchNo: it.batch_no || undefined,
          expiryDate: it.expiry_date ? String(it.expiry_date).slice(0, 10) : undefined,
          imei: it.imei || undefined,
          serial: it.serial || undefined,
        }
      }).filter((x: any) => x.id && x.quantity)

      setCart(nextCart)
      setSelectedCustomer(sale?.customer_id ? Number(sale.customer_id) : null)

      const rawPendingPaymentMethod = String(
        sale?.pending_payment_method
        ?? sale?.pendingPaymentMethod
        ?? sale?.pending_paymentMethod
        ?? sale?.payment_method
        ?? sale?.paymentMethod
        ?? ''
      ).trim().toUpperCase()
      let nextPaymentMethod = rawPendingPaymentMethod || 'CASH'
      if (nextPaymentMethod === 'TRANSFER') nextPaymentMethod = 'DEPOSIT'
      if (!['CASH', 'CARD', 'DEPOSIT', 'CREDIT'].includes(nextPaymentMethod)) nextPaymentMethod = 'CASH'

      const pendingReference = String(
        sale?.installments?.referenceNumber
        ?? sale?.installments?.reference_number
        ?? sale?.pending_reference_number
        ?? sale?.pendingReferenceNumber
        ?? sale?.reference_number
        ?? sale?.referenceNumber
        ?? ''
      ).trim()

      const pendingDownPaymentRaw = sale?.installments?.downPaymentAmount
        ?? sale?.installments?.down_payment_amount
        ?? sale?.pending_down_payment_amount
        ?? sale?.pendingDownPaymentAmount
        ?? sale?.down_payment_amount
        ?? sale?.downPaymentAmount
        ?? 0
      const pendingDownPaymentAmount = Math.max(0, Math.round(Number(pendingDownPaymentRaw || 0) * 100) / 100)
      const nextTotal = nextCart.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 0)), 0)
      const nextCreditBaseTotal = Math.round(Math.max(0, nextTotal - pendingDownPaymentAmount) * 100) / 100

      const normalizedServerInstallments = normalizeStoredCreditInstallments(
        Array.isArray(sale?.installments)
          ? sale.installments
          : (Array.isArray(sale?.installments?.items) ? sale.installments.items : [])
      )

      setPaymentMethod(nextPaymentMethod as any)
      setReceivedAmount('')
      setReferenceNumber(pendingReference)
      setCreditDownPayment(nextPaymentMethod === 'CREDIT' ? String(pendingDownPaymentAmount) : '0')
      setCreditInstallments(
        normalizedServerInstallments.length
          ? normalizedServerInstallments
          : (nextPaymentMethod === 'CREDIT' ? buildCreditInstallmentDrafts(nextCreditBaseTotal, 1) : buildCreditInstallmentDrafts(0, 1))
      )
      setCreditContractPayload(null)
      setCreditContractSignatureFile(null)
      setCurrentServerDraftId(draftId)
      setIsServerDraftsOpen(false)
    } catch (err) {
      console.error(err)
      alert((err as any)?.response?.data?.error || 'Error al cargar el borrador')
    } finally {
      setLoading(false)
    }
  }

  const handleSendServerDraftToCashier = async (draftId: number) => {
    if (!Number.isFinite(draftId) || draftId <= 0) return
    const ok = window.confirm(`¿Enviar el borrador #${draftId} a caja? Esto reservará inventario.`)
    if (!ok) return
    setLoading(true)
    try {
      const res = await api.post(`/sales/${draftId}/send-to-cashier`)
      if (res.data?.success) {
        await loadServerDrafts()
        if (currentServerDraftId === draftId) resetCurrentSale()
        alert(`Venta #${draftId} enviada a caja para cobro.`)
      }
    } catch (err) {
      console.error(err)
      alert((err as any)?.response?.data?.error || 'Error al enviar a caja')
    } finally {
      setLoading(false)
    }
  }

  const handleCancelServerDraft = async (draftId: number) => {
    if (!Number.isFinite(draftId) || draftId <= 0) return
    const reason = String(window.prompt(`Motivo de cancelación para el borrador #${draftId}:`) || '').trim()
    if (!reason) return

    setLoading(true)
    try {
      const res = await api.post(`/sales/${draftId}/cancel`, { reason })
      if (res.data?.success) {
        await loadServerDrafts()
        if (currentServerDraftId === draftId) resetCurrentSale()
        alert(`Borrador #${draftId} cancelado.`)
      }
    } catch (err) {
      console.error(err)
      alert((err as any)?.response?.data?.error || 'Error al cancelar el borrador')
    } finally {
      setLoading(false)
    }
  }

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newCustomer.name) return alert('El nombre es obligatorio')

    setLoading(true)
    try {
      const res = await api.post('/customers', newCustomer)
      const createdCustomer = res.data

      // Refresh customers list
      const custRes = await api.get('/customers')
      setCustomers(custRes.data)

      // Select the new customer
      setSelectedCustomer(createdCustomer.id)

      // Reset and close modal
      setNewCustomer({ name: '', document: '', phone: '', email: '', address: '' })
      setCustomerDialogOpen(false)
      setCustomerDialogView('pick')
      setCustomerPickerSearch('')
      alert('Cliente creado y seleccionado')
    } catch (err) {
      console.error('Error creating customer:', err)
      alert('Error al crear cliente')
    } finally {
      setLoading(false)
    }
  }

  const openCustomerDialog = () => {
    setCustomerDialogView('pick')
    setCustomerPickerSearch('')
    setCustomerDialogOpen(true)
  }

  const closeCustomerDialog = () => {
    setCustomerDialogOpen(false)
    setCustomerDialogView('pick')
    setCustomerPickerSearch('')
  }

  const pickCustomerFromDialog = (customerId: number) => {
    setSelectedCustomer(customerId)
    closeCustomerDialog()
  }

  const renderCustomerPickerButton = (extraClass = '') => (
    <div className={`pos-cart-customer${extraClass ? ` ${extraClass}` : ''}`}>
      <button
        type="button"
        className="pos-cart-customer-btn"
        onClick={openCustomerDialog}
      >
        <span className="pos-cart-customer-btn-text">
          <span className="pos-cart-customer-btn-kicker">Cliente</span>
          <span className={`pos-cart-customer-btn-value${selectedCustomerRow?.name ? '' : ' is-placeholder'}`}>
            {selectedCustomerRow?.name?.trim() || 'Seleccionar o agregar cliente'}
          </span>
        </span>
        <span className="pos-cart-customer-btn-chevron" aria-hidden="true">›</span>
      </button>
    </div>
  )

  const renderCustomerPickerWindow = () => (
    <div
      className="pos-customer-dialog-overlay pos-modal-overlay--locked"
      onClick={closeCustomerDialog}
    >
      <div
        className="pos-customer-dialog"
        role="dialog"
        aria-labelledby="pos-customer-dialog-title"
        aria-modal="true"
        onClick={event => event.stopPropagation()}
      >
        <header className="pos-customer-dialog-head">
          <div className="pos-customer-dialog-head-text">
            <h2 id="pos-customer-dialog-title" className="pos-customer-dialog-title">
              {customerDialogView === 'create' ? 'Nuevo cliente' : 'Cliente de la venta'}
            </h2>
            <p className="pos-customer-dialog-sub">
              {customerDialogView === 'create'
                ? 'Registra un cliente y quedará seleccionado para esta venta.'
                : 'Busca en la lista o agrega uno nuevo.'}
            </p>
          </div>
          <button type="button" className="pos-customer-dialog-close" onClick={closeCustomerDialog}>
            Cerrar
          </button>
        </header>

        {customerDialogView === 'pick' ? (
          <>
            <div className="pos-customer-dialog-body">
              <input
                type="search"
                className="pos-customer-picker-search"
                placeholder="Buscar por nombre, documento o teléfono..."
                value={customerPickerSearch}
                onChange={event => setCustomerPickerSearch(event.target.value)}
                autoFocus
              />
              <div className="pos-customer-picker-list">
                {filteredCustomersForPicker.length === 0 ? (
                  <p className="pos-customer-picker-empty">No hay clientes que coincidan.</p>
                ) : (
                  filteredCustomersForPicker.map(customer => (
                    <button
                      key={customer.id}
                      type="button"
                      className={`pos-customer-picker-item${selectedCustomer === customer.id ? ' is-selected' : ''}`}
                      onClick={() => pickCustomerFromDialog(customer.id)}
                    >
                      <span className="pos-customer-picker-item-name">{customer.name}</span>
                      {(customer.document || customer.phone) && (
                        <span className="pos-customer-picker-item-meta">
                          {[customer.document, customer.phone].filter(Boolean).join(' · ')}
                        </span>
                      )}
                    </button>
                  ))
                )}
              </div>
            </div>
            <footer className="pos-customer-dialog-foot">
              <button
                type="button"
                className="primary-btn pos-customer-dialog-foot-btn"
                onClick={() => setCustomerDialogView('create')}
              >
                Agregar nuevo cliente
              </button>
              {selectedCustomer ? (
                <button
                  type="button"
                  className="secondary-btn pos-customer-dialog-foot-btn"
                  onClick={() => setSelectedCustomer(null)}
                >
                  Quitar cliente seleccionado
                </button>
              ) : null}
            </footer>
          </>
        ) : (
          <form className="pos-customer-dialog-body pos-customer-dialog-body--form" onSubmit={handleCreateCustomer}>
            <button
              type="button"
              className="secondary-btn pos-customer-dialog-back"
              onClick={() => setCustomerDialogView('pick')}
            >
              Volver a la lista
            </button>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div>
                <label style={{ display: 'block', marginBottom: 8, fontSize: '0.9rem', color: 'var(--muted)' }}>Nombre *</label>
                <input
                  required
                  value={newCustomer.name}
                  onChange={e => setNewCustomer({ ...newCustomer, name: e.target.value })}
                  style={{
                    width: '100%',
                    padding: 10,
                    borderRadius: 8,
                    border: '1px solid var(--border)',
                    background: 'var(--bg)',
                    color: 'var(--text)',
                    outline: 'none'
                  }}
                />
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 8, fontSize: '0.9rem', color: 'var(--muted)' }}>Documento / RUT</label>
                <input
                  value={newCustomer.document}
                  onChange={e => setNewCustomer({ ...newCustomer, document: e.target.value })}
                  style={{
                    width: '100%',
                    padding: 10,
                    borderRadius: 8,
                    border: '1px solid var(--border)',
                    background: 'var(--bg)',
                    color: 'var(--text)',
                    outline: 'none'
                  }}
                />
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 8, fontSize: '0.9rem', color: 'var(--muted)' }}>Teléfono</label>
                <input
                  value={newCustomer.phone}
                  onChange={e => setNewCustomer({ ...newCustomer, phone: e.target.value })}
                  style={{
                    width: '100%',
                    padding: 10,
                    borderRadius: 8,
                    border: '1px solid var(--border)',
                    background: 'var(--bg)',
                    color: 'var(--text)',
                    outline: 'none'
                  }}
                />
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 8, fontSize: '0.9rem', color: 'var(--muted)' }}>Email</label>
                <input
                  type="email"
                  value={newCustomer.email}
                  onChange={e => setNewCustomer({ ...newCustomer, email: e.target.value })}
                  style={{
                    width: '100%',
                    padding: 10,
                    borderRadius: 8,
                    border: '1px solid var(--border)',
                    background: 'var(--bg)',
                    color: 'var(--text)',
                    outline: 'none'
                  }}
                />
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 8, fontSize: '0.9rem', color: 'var(--muted)' }}>Dirección</label>
                <input
                  value={newCustomer.address}
                  onChange={e => setNewCustomer({ ...newCustomer, address: e.target.value })}
                  style={{
                    width: '100%',
                    padding: 10,
                    borderRadius: 8,
                    border: '1px solid var(--border)',
                    background: 'var(--bg)',
                    color: 'var(--text)',
                    outline: 'none'
                  }}
                />
              </div>
            </div>
            <footer className="pos-customer-dialog-foot pos-customer-dialog-foot--form">
              <button
                type="button"
                onClick={closeCustomerDialog}
                disabled={loading}
                className="secondary-btn pos-customer-dialog-foot-btn"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={loading}
                className="primary-btn pos-customer-dialog-foot-btn"
              >
                {loading ? 'Guardando...' : 'Guardar y seleccionar'}
              </button>
            </footer>
          </form>
        )}
      </div>
    </div>
  )

  return (
    <>
    <div className="pos-container">
      <button
        type="button"
        className="pos-mobile-cart-toggle"
        onClick={() => setIsMobileCartOpen(true)}
      >
        <span>{isQuoteMode ? 'Cotización' : 'Carrito y cliente'}</span>
        <strong>{cart.length}</strong>
      </button>

      {isMobileCartOpen && (
        <button
          type="button"
          className="pos-cart-backdrop"
          onClick={() => setIsMobileCartOpen(false)}
          aria-label="Cerrar panel lateral"
        />
      )}

      {/* Left: Products */}
      <div className="pos-left-panel">
        {/* Header: Search & Filter */}
        <div className="pos-filters">
          <div style={{ flexBasis: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div className={`pos-screen-title${isQuoteMode ? ' pos-screen-title--quote' : ' pos-screen-title--sale'}`}>
                {isQuoteMode ? 'Cotizador' : 'Ventas / POS'}
              </div>
              <div style={{ fontSize: '0.9rem', color: 'var(--muted)' }}>
                {isQuoteMode ? 'Prepara cotizaciones sin afectar caja ni inventario.' : 'Registra la venta, envíala a caja o cóbrala al instante si operas una caja abierta.'}
              </div>
            </div>
            <div className="pos-header-ctrls">
              <span className={`pos-mode-chip${isQuoteMode ? ' pos-mode-chip--quote' : ' pos-mode-chip--sale'}`}>
                {modeChipLabel}
              </span>
              <button
                type="button"
                className={`pos-close-btn${isQuoteMode ? ' pos-close-btn--quote' : ''}`}
                onClick={() => {
                  window.close()
                  setTimeout(() => navigate('/'), 200)
                }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
                <span>{backButtonLabel}</span>
              </button>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flex: '1 1 250px' }}>
            <div style={{ position: 'relative', flex: 1 }}>
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{
                  position: 'absolute',
                  left: '12px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--muted)'
                }}
              >
                <circle cx="11" cy="11" r="8"></circle>
                <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
              </svg>
              <input
                type="text"
                placeholder="Buscar por nombre, SKU o codigo..."
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                style={{
                  width: '100%',
                  padding: '10px 10px 10px 40px',
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  fontSize: '1rem',
                  outline: 'none',
                  background: 'var(--bg)',
                  color: 'var(--text)',
                  transition: 'border-color 0.2s'
                }}
                onFocus={(e) => e.target.style.borderColor = 'var(--accent)'}
                onBlur={(e) => e.target.style.borderColor = 'var(--border)'}
              />
            </div>
            <MobileBarcodeScannerButton
              buttonLabel="Escanear"
              modalTitle={scannerTitle}
              onDetected={value => {
                void handleScannedProductCode(value)
              }}
            />
          </div>

          <div style={{ position: 'relative', flex: '1 1 150px' }}>
            <select
              value={selectedDepartment || ''}
              onChange={e => {
                setSelectedDepartment(e.target.value ? Number(e.target.value) : null)
                setSelectedCategory(null)
              }}
              style={{
                width: '100%',
                padding: '10px',
                border: '1px solid var(--border)',
                borderRadius: 8,
                fontSize: '1rem',
                outline: 'none',
                cursor: 'pointer',
                backgroundColor: 'var(--bg)',
                color: 'var(--text)',
                appearance: 'none',
                backgroundImage: `url("data:image/svg+xml;charset=US-ASCII,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22292.4%22%20height%3D%22292.4%22%3E%3Cpath%20fill%3D%22%239ca3af%22%20d%3D%22M287%2069.4a17.6%2017.6%200%200%200-13-5.4H18.4c-5%200-9.3%201.8-12.9%205.4A17.6%2017.6%200%200%200%200%2082.2c0%205%201.8%209.3%205.4%2012.9l128%20127.9c3.6%203.6%207.8%205.4%2012.8%205.4s9.2-1.8%2012.8-5.4L287%2095c3.5-3.5%205.4-7.8%205.4-12.8%200-5-1.9-9.2-5.5-12.8z%22%2F%3E%3C%2Fsvg%3E")`,
                backgroundRepeat: 'no-repeat',
                backgroundPosition: 'right 12px center',
                backgroundSize: '12px'
              }}
            >
              <option value="">Deptos</option>
              {departments.map(d => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </select>
          </div>

          <div style={{ position: 'relative', flex: '1 1 150px' }}>
            <select
              value={selectedCategory || ''}
              onChange={e => setSelectedCategory(e.target.value ? Number(e.target.value) : null)}
              style={{
                width: '100%',
                padding: '10px',
                border: '1px solid var(--border)',
                borderRadius: 8,
                fontSize: '1rem',
                outline: 'none',
                cursor: 'pointer',
                backgroundColor: 'var(--bg)',
                color: 'var(--text)',
                appearance: 'none',
                backgroundImage: `url("data:image/svg+xml;charset=US-ASCII,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22292.4%22%20height%3D%22292.4%22%3E%3Cpath%20fill%3D%22%239ca3af%22%20d%3D%22M287%2069.4a17.6%2017.6%200%200%200-13-5.4H18.4c-5%200-9.3%201.8-12.9%205.4A17.6%2017.6%200%200%200%200%2082.2c0%205%201.8%209.3%205.4%2012.9l128%20127.9c3.6%203.6%207.8%205.4%2012.8%205.4s9.2-1.8%2012.8-5.4L287%2095c3.5-3.5%205.4-7.8%205.4-12.8%200-5-1.9-9.2-5.5-12.8z%22%2F%3E%3C%2Fsvg%3E")`,
                backgroundRepeat: 'no-repeat',
                backgroundPosition: 'right 12px center',
                backgroundSize: '12px'
              }}
            >
              <option value="">Categorías</option>
              {categories
                .filter(c => !selectedDepartment || c.departmentId === selectedDepartment)
                .map(c => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>

          <div style={{ position: 'relative', flex: '1 1 150px' }}>
            <select
              value={selectedBrand || ''}
              onChange={e => setSelectedBrand(e.target.value ? Number(e.target.value) : null)}
              style={{
                width: '100%',
                padding: '10px',
                border: '1px solid var(--border)',
                borderRadius: 8,
                fontSize: '1rem',
                outline: 'none',
                cursor: 'pointer',
                backgroundColor: 'var(--bg)',
                color: 'var(--text)',
                appearance: 'none',
                backgroundImage: `url("data:image/svg+xml;charset=US-ASCII,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22292.4%22%20height%3D%22292.4%22%3E%3Cpath%20fill%3D%22%239ca3af%22%20d%3D%22M287%2069.4a17.6%2017.6%200%200%200-13-5.4H18.4c-5%200-9.3%201.8-12.9%205.4A17.6%2017.6%200%200%200%200%2082.2c0%205%201.8%209.3%205.4%2012.9l128%20127.9c3.6%203.6%207.8%205.4%2012.8%205.4s9.2-1.8%2012.8-5.4L287%2095c3.5-3.5%205.4-7.8%205.4-12.8%200-5-1.9-9.2-5.5-12.8z%22%2F%3E%3C%2Fsvg%3E")`,
                backgroundRepeat: 'no-repeat',
                backgroundPosition: 'right 12px center',
                backgroundSize: '12px'
              }}
            >
              <option value="">Marcas</option>
              {brands.map(b => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
          </div>

          <button
            onClick={clearFilters}
            className="icon-btn danger"
            style={{
              width: 42,
              height: 42,
              borderRadius: 8
            }}
            title="Borrar filtros"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
               <line x1="18" y1="6" x2="6" y2="18"></line>
               <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>

        <div className="pos-products-scroll">
          {/* Grid */}
          <div className="pos-grid">
            {products.map(p => (
              <div
                key={p.id}
                onClick={() => addToCart(p)}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 16,
                  padding: 16,
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  backgroundColor: 'var(--modal)',
                  transition: 'transform 0.1s',
                  height: '100%',
                  boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.05)'
                }}
                className="product-card"
              >
                <div style={{ position: 'relative', width: '100%', height: 140, marginBottom: 12, borderRadius: 12, background: 'var(--bg)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  {p.imageUrl ? (
                    <>
                      {!loadedImages[p.id] && (
                        <div
                          style={{
                            position: 'absolute',
                            inset: 0,
                            borderRadius: 12,
                            background: 'linear-gradient(90deg, var(--bg) 0%, var(--surface) 50%, var(--bg) 100%)'
                          }}
                          aria-hidden="true"
                        />
                      )}
                      <img
                        src={p.imageUrl}
                        alt={p.name}
                        loading="lazy"
                        onLoad={() => setLoadedImages(prev => ({ ...prev, [p.id]: true }))}
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'contain',
                          borderRadius: 12,
                          opacity: loadedImages[p.id] ? 1 : 0,
                          transition: 'opacity 200ms'
                        }}
                      />
                    </>
                  ) : (
                    <div style={{ color: 'var(--muted)' }}>Sin Imagen</div>
                  )}
                </div>
                <div>
                  <div
                    style={{
                      fontWeight: 600,
                      fontSize: '1rem',
                      marginBottom: 4,
                      color: 'var(--text)',
                      lineHeight: 1.3,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                    title={p.name}
                  >
                    {p.name}
                  </div>
                  <div style={{ color: 'var(--muted)', fontSize: '0.9rem', display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>{isQuoteMode ? `Stock actual (${user?.warehouseName || 'Tienda'}): ${p.stock}` : `Stock (${user?.warehouseName || 'Tienda'}): ${p.stock}`}</span>
                       <button
                          onClick={(e) => handleViewStock(e, p)}
                          style={{ border: 'none', background: 'none', cursor: 'pointer', padding: 0, color: 'var(--accent)', display: 'flex', alignItems: 'center' }}
                          title="Ver detalle"
                       >
                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3 21h18"/>
                            <path d="M5 21V7l8-4 8 4v14"/>
                            <path d="M13 21V11"/>
                          </svg>
                       </button>
                    </div>
                    <div>Otras tiendas: {Number(p.otherStock ?? 0)}</div>
                  </div>
                  <div style={{ color: 'var(--accent)', fontWeight: 700, fontSize: '1.1rem', marginTop: 8 }}>{formatMoney(p.price)}</div>
                </div>
              </div>
            ))}
          </div>
          {products.length === 0 && !loading && (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--muted)' }}>
              No se encontraron productos para los filtros actuales.
            </div>
          )}
          {totalProducts > productsPerPage && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap', marginTop: 20, padding: '14px 16px', borderRadius: 12, border: '1px solid var(--border)', background: 'var(--modal)' }}>
              <div style={{ color: 'var(--muted)', fontSize: 13 }}>
                Mostrando {products.length} de {totalProducts} productos. Pagina {currentPage} de {totalPages}
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end' }}>
                <button
                  className="icon-btn"
                  disabled={currentPage === 1 || loading}
                  onClick={() => setCurrentPage(1)}
                  style={{ minWidth: 88, padding: '10px 14px', borderRadius: 10, opacity: currentPage === 1 || loading ? 0.5 : 1 }}
                >
                  Primera
                </button>
                <button
                  className="icon-btn"
                  disabled={currentPage === 1 || loading}
                  onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                  style={{ minWidth: 88, padding: '10px 14px', borderRadius: 10, opacity: currentPage === 1 || loading ? 0.5 : 1 }}
                >
                  Anterior
                </button>
                <div style={{ minWidth: 110, padding: '10px 14px', borderRadius: 10, background: 'var(--bg)', border: '1px solid var(--border)', textAlign: 'center', fontWeight: 600, color: 'var(--text)' }}>
                  {currentPage} / {totalPages}
                </div>
                <button
                  className="icon-btn"
                  disabled={currentPage >= totalPages || loading}
                  onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                  style={{ minWidth: 88, padding: '10px 14px', borderRadius: 10, opacity: currentPage >= totalPages || loading ? 0.5 : 1 }}
                >
                  Siguiente
                </button>
                <button
                  className="icon-btn"
                  disabled={currentPage >= totalPages || loading}
                  onClick={() => setCurrentPage(totalPages)}
                  style={{ minWidth: 88, padding: '10px 14px', borderRadius: 10, opacity: currentPage >= totalPages || loading ? 0.5 : 1 }}
                >
                  Ultima
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Right: Cart */}
      <div className={`pos-cart ${isMobileCartOpen ? 'open' : ''}`}>
        {showCartChrome && (
          <>
            <div className="pos-cart-toolbar">
              <div className="pos-cart-toolbar-head">
                <span className="pos-cart-toolbar-title">{currentOrderLabel}</span>
                {currentServerDraftId && (
                  <span className="pos-cart-toolbar-draft">#{currentServerDraftId}</span>
                )}
                <button
                  type="button"
                  className="pos-mobile-cart-close"
                  onClick={() => setIsMobileCartOpen(false)}
                >
                  Cerrar
                </button>
              </div>
              <div className="pos-cart-toolbar-actions">
                <button
                  type="button"
                  className="pos-cart-tool-btn pos-cart-tool-btn--hold"
                  onClick={() => holdCurrentSale()}
                  disabled={cart.length === 0}
                >
                  En espera
                </button>
                <button
                  type="button"
                  className="pos-cart-tool-btn pos-cart-tool-btn--draft"
                  onClick={handleSaveServerDraft}
                  disabled={cart.length === 0 || loading}
                >
                  Borrador
                </button>
                <button
                  type="button"
                  className={`pos-cart-tool-btn pos-cart-tool-btn--list${heldSales.length > 0 ? ' has-items' : ''}`}
                  onClick={() => setIsHeldSalesModalOpen(true)}
                >
                  Esperas
                  {heldSales.length > 0 ? (
                    <span className="pos-cart-tool-btn__badge" aria-label={`${heldSales.length} en espera`}>
                      {heldSales.length}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="pos-cart-tool-btn"
                  onClick={() => setIsServerDraftsOpen(true)}
                >
                  Borradores
                </button>
                <button
                  type="button"
                  className="pos-cart-tool-btn pos-cart-tool-btn--danger"
                  onClick={resetCurrentSale}
                >
                  Vaciar
                </button>
              </div>
            </div>
          </>
        )}

        {showCustomerPickerAtTop && renderCustomerPickerButton()}

        {showCartItemsPanel && (
          <div className="pos-cart-items" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
            {cart.length === 0 ? (
              <>
                {showPhoneProductsOnly && (
                  <div
                    className="pos-cart-list-header"
                    style={{ marginBottom: 16 }}
                  >
                    <div>
                      <div className="pos-cart-list-title">{currentOrderLabel}</div>
                      <div className="pos-cart-list-subtitle">Aun no hay productos agregados</div>
                    </div>
                  </div>
                )}
                <div style={{ textAlign: 'center', color: 'var(--muted)', marginTop: showPhoneProductsOnly ? 0 : 32 }}>
                  Carrito vacío
                </div>
              </>
            ) : (
              <>
                <div className="pos-cart-list-header pos-cart-list-header-mobile-only">
                  <div>
                    <div className="pos-cart-list-title">Productos agregados</div>
                    <div className="pos-cart-list-subtitle">
                      {cart.length} producto(s) | {totalUnits} unidad(es)
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    <div className="pos-cart-list-total">{formatMoney(total)}</div>
                  </div>
                </div>

                <div className="pos-cart-list">
                  {cart.map(item => (
                    <div key={`${item.id}-${item.batchNo || ''}-${item.imei || ''}-${item.serial || ''}`} className="pos-cart-item-card">
                    <div className="pos-cart-item-info">
                      <div className="pos-cart-item-name">{item.name}</div>
                      <div className="pos-cart-item-line">
                        <span>{config?.currency}</span>
                        {(item.price2 || item.price3) && canChangePosPrice ? (
                            <select
                                className="pos-cart-item-price-select"
                                value={item.priceSource === 'MANUAL' ? (item.originalPrice ?? item.price) : item.price}
                                onChange={(e) => {
                                  const nextPrice = Number(e.target.value)
                                  let nextSource: CartItem['priceSource'] = 'BASE'
                                  if (item.price2 && Math.abs(nextPrice - Number(item.price2)) <= 0.0001) nextSource = 'PRICE2'
                                  else if (item.price3 && Math.abs(nextPrice - Number(item.price3)) <= 0.0001) nextSource = 'PRICE3'
                                  updatePrice(item.id, nextPrice, item.batchNo, item.imei, item.serial, nextSource)
                                }}
                            >
                                <option value={item.originalPrice ?? item.price}>{formatNumber(Number(item.originalPrice ?? item.price))}</option>
                                {item.price2 && <option value={item.price2}>{formatNumber(Number(item.price2))} (P2)</option>}
                                {item.price3 && <option value={item.price3}>{formatNumber(Number(item.price3))} (P3)</option>}
                            </select>
                        ) : (
                            <span>{formatNumber(item.price)}</span>
                        )}
                        <span className="pos-cart-item-unit-label">c/u</span>
                      </div>
                    </div>

                    <div className="pos-cart-item-rail">
                      <div className="pos-cart-item-total">{formatMoney(item.price * item.quantity)}</div>
                      <div className="pos-cart-item-actions">
                        {item.imei || item.serial ? (
                          <span className="pos-qty-fixed">1 ud</span>
                        ) : (
                          <div className="pos-qty-stepper" role="group" aria-label={`Cantidad de ${item.name}`}>
                            <button
                              type="button"
                              className="pos-qty-stepper__btn"
                              onClick={() => updateQuantity(item.id, -1, item.batchNo, item.imei, item.serial)}
                              disabled={item.quantity <= 1}
                              aria-label="Disminuir cantidad"
                            >
                              −
                            </button>
                            <span className="pos-qty-stepper__value" aria-live="polite">{item.quantity}</span>
                            <button
                              type="button"
                              className="pos-qty-stepper__btn"
                              onClick={() => updateQuantity(item.id, 1, item.batchNo, item.imei, item.serial)}
                              disabled={!isQuoteMode && item.quantity >= (item.maxQuantity || item.stock)}
                              aria-label="Aumentar cantidad"
                            >
                              +
                            </button>
                          </div>
                        )}
                        <button
                          type="button"
                          className="pos-cart-remove-icon"
                          onClick={() => removeFromCart(item.id, item.batchNo, item.imei, item.serial)}
                          aria-label={`Quitar ${item.name}`}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                            <line x1="18" y1="6" x2="6" y2="18" />
                            <line x1="6" y1="6" x2="18" y2="18" />
                          </svg>
                        </button>
                      </div>
                    </div>

                    {canUseManualPosPrice && (
                      <div className="pos-cart-item-manual">
                        <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>Precio manual:</span>
                        <input
                          type="number"
                          min="0.01"
                          step="0.01"
                          defaultValue={item.priceSource === 'MANUAL' ? item.price.toFixed(2) : ''}
                          placeholder="0.00"
                          onBlur={(e) => handleManualPriceChange(item.id, e.target.value, item.batchNo, item.imei, item.serial)}
                          style={{
                            width: 96,
                            padding: '4px 8px',
                            fontSize: '0.8rem'
                          }}
                        />
                        {item.priceSource === 'MANUAL' && (
                          <span className="pos-cart-chip pos-cart-chip-warning">
                            Manual
                          </span>
                        )}
                      </div>
                    )}

                    {isQuoteMode && canViewProjectedProfit && (
                      <div className="pos-cart-item-profit">
                        <span>Costo: {formatMoney(Number(item.cost || 0) * item.quantity)}</span>
                        <span>Utilidad: {formatMoney((item.price * item.quantity) - (Number(item.cost || 0) * item.quantity))}</span>
                        <span>Margen: {formatPercent((item.price * item.quantity) > 0 ? ((((item.price * item.quantity) - (Number(item.cost || 0) * item.quantity)) / (item.price * item.quantity)) * 100) : 0)}</span>
                      </div>
                    )}

                    {(item.batchNo || item.imei || item.serial) && (
                      <div className="pos-cart-chips">
                        {item.batchNo && (
                          <span className="pos-cart-chip pos-cart-chip-batch">
                            Lote: {item.batchNo} {item.expiryDate ? `(Vence: ${item.expiryDate})` : ''}
                          </span>
                        )}
                        {item.imei && (
                          <span className="pos-cart-chip pos-cart-chip-imei">
                            IMEI: {item.imei}
                          </span>
                        )}
                        {item.serial && (
                          <span className="pos-cart-chip pos-cart-chip-serial">
                            Serial: {item.serial}
                          </span>
                        )}
                      </div>
                    )}

                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        <div
          className={`pos-cart-summary${shouldCollapsePhonePayment && !isPhonePaymentPanelOpen ? ' phone-collapsed' : ''}${showDesktopCheckout ? ' pos-checkout-visible' : ''}${!isPhoneViewport && cart.length === 0 ? ' desktop-collapsed' : ''}`}
        >
          {showCartChrome && (
            isQuoteMode ? (
              <div className="pos-checkout-total-bar">
                <div className="pos-checkout-total-row">
                  <span>Total</span>
                  <strong>{formatMoney(total)}</strong>
                </div>
              </div>
            ) : (
              <div className="pos-checkout-summary-card">
                <div className="pos-checkout-summary-top pos-checkout-summary-top--solo">
                  <div className="pos-checkout-summary-total">
                    <span className="pos-checkout-summary-label">Total</span>
                    <strong className="pos-checkout-summary-amount">{formatMoney(total)}</strong>
                  </div>
                </div>
                <div className="pos-checkout-summary-stats pos-checkout-summary-stats--inline">
                  <span className="pos-checkout-stat-chip">
                    <span className="pos-checkout-stat-value">{cart.length}</span>
                    <span className="pos-checkout-stat-label">{cart.length === 1 ? 'producto' : 'productos'}</span>
                  </span>
                  <span className="pos-checkout-stat-chip">
                    <span className="pos-checkout-stat-value">{totalUnits}</span>
                    <span className="pos-checkout-stat-label">{totalUnits === 1 ? 'unidad' : 'unidades'}</span>
                  </span>
                </div>
              </div>
            )
          )}

          {showCustomerPickerInSummary && renderCustomerPickerButton('pos-cart-customer--summary')}

          {shouldCollapsePhonePayment && (
            <div className="pos-phone-payment-toggle">
              {!isPhonePaymentPanelOpen ? (
                <>
                  <button
                    type="button"
                    onClick={isQuoteMode ? () => setIsPhonePaymentPanelOpen(true) : handleSendToCashRegister}
                    disabled={cart.length === 0 || loading}
                    className="primary-btn"
                    style={{ width: '100%' }}
                  >
                    {isQuoteMode ? 'Confirmar cotización' : (loading ? 'Procesando...' : 'Enviar a caja')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsMobileCartOpen(false)}
                    className="secondary-btn"
                    style={{ width: '100%', marginTop: 8 }}
                  >
                    Cerrar
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setIsPhonePaymentPanelOpen(false)}
                  className="secondary-btn"
                  style={{ width: '100%' }}
                >
                  Volver a productos
                </button>
              )}
            </div>
          )}

          {isQuoteMode && showExpandedPaymentPanel && (
            <div style={{ marginBottom: 16, padding: 12, borderRadius: 10, border: '1px solid var(--border)', background: 'var(--modal)' }}>
              <div style={{ fontWeight: 700, marginBottom: 6, color: 'var(--text)' }}>Cotización</div>
              <div style={{ fontSize: '0.9rem', color: 'var(--muted)' }}>
                La cotización usa los precios actuales del carrito, incluidos precios manuales, y no afecta inventario ni caja.
              </div>
              {canViewProjectedProfit && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10, marginTop: 12 }}>
                  <div style={{ padding: 10, borderRadius: 8, background: 'var(--bg)', border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>Costo proyectado</div>
                    <div style={{ fontWeight: 700, color: 'var(--text)', marginTop: 4 }}>{formatMoney(projectedCostTotal)}</div>
                  </div>
                  <div style={{ padding: 10, borderRadius: 8, background: 'var(--bg)', border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>Utilidad proyectada</div>
                    <div style={{ fontWeight: 700, color: projectedProfitTotal >= 0 ? '#22c55e' : '#ef4444', marginTop: 4 }}>{formatMoney(projectedProfitTotal)}</div>
                  </div>
                  <div style={{ padding: 10, borderRadius: 8, background: 'var(--bg)', border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>Margen proyectado</div>
                    <div style={{ fontWeight: 700, color: 'var(--text)', marginTop: 4 }}>{formatPercent(projectedMargin)}</div>
                  </div>
                </div>
              )}
            </div>
          )}

          {!isQuoteMode && showExpandedPaymentPanel && (
            <div className="pos-cart-summary-actions pos-checkout-actions pos-checkout-actions--seller">
              <div className="pos-checkout-action-buttons pos-checkout-action-buttons--solo">
                <button
                  type="button"
                  className="pos-checkout-btn pos-checkout-btn--send pos-checkout-btn--primary-solo"
                  onClick={handleSendToCashRegister}
                  disabled={cart.length === 0 || loading}
                >
                  {loading ? 'Procesando...' : 'Enviar a caja'}
                </button>
              </div>
              {lastSale && (
                <div className="pos-checkout-last-sale">
                  {lastSale.paymentDetails?.paymentMethod === 'PENDING'
                    ? `Última orden enviada a caja: #${lastSale.saleId}`
                    : `Última venta registrada: #${lastSale.saleId}`}
                </div>
              )}
            </div>
          )}

          {isQuoteMode && showExpandedPaymentPanel && (
            <div className="pos-cart-summary-actions pos-checkout-actions">
              <div className="pos-checkout-action-buttons pos-checkout-action-buttons--solo">
                <button
                  type="button"
                  className="pos-checkout-btn pos-checkout-btn--primary pos-checkout-btn--primary-solo"
                  onClick={handleGenerateQuote}
                  disabled={cart.length === 0 || loading}
                >
                  {loading ? 'Generando...' : 'Generar cotización'}
                </button>
              </div>
              {lastQuote && (
                <div className="pos-checkout-last-sale">
                  Última cotización: {lastQuote.quoteNo}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {isSendIntentModalOpen && (
        <div
          className="pos-held-sales-modal-overlay pos-modal-overlay--locked"
          role="presentation"
        >
          <div
            className={`pos-held-sales-modal pos-send-intent-modal${isPhoneViewport ? ' pos-held-sales-modal--sheet' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="pos-send-intent-title"
            onClick={e => e.stopPropagation()}
          >
            <div className="pos-held-sales-modal-head">
              <div>
                <h2 id="pos-send-intent-title" className="pos-held-sales-modal-title">Enviar a caja</h2>
                <p className="pos-held-sales-modal-sub">Indica si la venta llegará a caja como crédito.</p>
              </div>
              <button type="button" className="pos-held-sales-modal-close" onClick={() => setIsSendIntentModalOpen(false)}>
                Cerrar
              </button>
            </div>
            <div className="pos-send-intent-body">
              <button type="button" className="pos-send-intent-btn pos-send-intent-btn--standard" onClick={() => { void handleSendAsStandard() }}>
                <span className="pos-send-intent-btn-title">Contado / otro método</span>
                <span className="pos-send-intent-btn-sub">Caja elige efectivo, tarjeta o depósito al cobrar</span>
              </button>
              <button type="button" className="pos-send-intent-btn pos-send-intent-btn--credit" onClick={handleSendAsCredit}>
                <span className="pos-send-intent-btn-title">Venta a crédito</span>
                <span className="pos-send-intent-btn-sub">Contrato, enganche y plan de cuotas antes de enviar</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {isCreditPlanModalOpen && (
        <div
          className="pos-held-sales-modal-overlay pos-modal-overlay--locked"
          role="presentation"
        >
          <div
            className={`pos-held-sales-modal pos-credit-plan-modal${isPhoneViewport ? ' pos-held-sales-modal--sheet' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="pos-credit-plan-title"
            onClick={e => e.stopPropagation()}
          >
            <div className="pos-held-sales-modal-head">
              <div>
                <h2 id="pos-credit-plan-title" className="pos-held-sales-modal-title">Plan de crédito</h2>
                <p className="pos-held-sales-modal-sub">
                  Enganche y cuotas para enviar a caja · Saldo: {formatMoney(creditBaseTotal)}
                </p>
              </div>
              <button type="button" className="pos-held-sales-modal-close" onClick={() => cancelSendCreditFlow()}>
                Cancelar
              </button>
            </div>
            <div className="pos-credit-plan-body">
              {creditInlineAlert && (
                <div className={`pos-credit-plan-alert pos-credit-plan-alert--${creditInlineAlert.kind}`}>
                  {creditInlineAlert.text}
                </div>
              )}
              <div className="pos-credit-plan-row">
                <label className="pos-credit-plan-label">Enganche ({config?.currency})</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  className="pos-credit-plan-input"
                  value={creditDownPayment}
                  onChange={e => setCreditDownPayment(e.target.value)}
                />
              </div>
              <div className="pos-credit-plan-row pos-credit-plan-row--split">
                <label className="pos-credit-plan-label">Cuotas</label>
                <div className="pos-credit-plan-split">
                  <input
                    type="number"
                    min="1"
                    max="48"
                    className="pos-credit-plan-input pos-credit-plan-input--narrow"
                    value={creditInstallments.length}
                    onChange={e => regenerateCreditInstallments(Math.max(1, Number(e.target.value) || 1))}
                  />
                  <button type="button" className="pos-credit-plan-secondary" onClick={() => regenerateCreditInstallments(creditInstallments.length)}>
                    Repartir saldo
                  </button>
                </div>
              </div>
              <div className="pos-credit-plan-installments">
                {creditInstallments.map((installment, index) => (
                  <div key={index} className="pos-credit-plan-installment">
                    <span className="pos-credit-plan-installment-no">#{index + 1}</span>
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      className="pos-credit-plan-input"
                      value={installment.amount}
                      onChange={e => updateCreditInstallment(index, 'amount', e.target.value)}
                    />
                    <input
                      type="date"
                      className="pos-credit-plan-input"
                      value={installment.dueDate}
                      onChange={e => updateCreditInstallment(index, 'dueDate', e.target.value)}
                    />
                  </div>
                ))}
              </div>
              <div className={`pos-credit-plan-diff${Math.abs(creditDifference) <= 0.01 ? ' ok' : ''}`}>
                Diferencia cuotas vs saldo: {formatMoney(creditDifference)}
              </div>
              {!creditContractPayload && (
                <button type="button" className="pos-credit-plan-secondary pos-credit-plan-secondary--block" onClick={openCreditContractModal}>
                  Completar contrato de crédito
                </button>
              )}
              <button
                type="button"
                className="pos-checkout-btn pos-checkout-btn--send pos-checkout-btn--primary-solo"
                disabled={loading || !creditContractPayload || Math.abs(creditDifference) > 0.01}
                onClick={() => { void handleConfirmCreditPlanAndSend() }}
              >
                {loading ? 'Enviando...' : 'Enviar a caja (crédito)'}
              </button>
            </div>
          </div>
        </div>
      )}

      {isHeldSalesModalOpen && (
        <div
          className="pos-held-sales-modal-overlay"
          role="presentation"
          onClick={() => setIsHeldSalesModalOpen(false)}
        >
          <div
            className={`pos-held-sales-modal${isPhoneViewport ? ' pos-held-sales-modal--sheet' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="pos-held-sales-modal-title"
            onClick={e => e.stopPropagation()}
          >
            <div className="pos-held-sales-modal-head">
              <div>
                <h2 id="pos-held-sales-modal-title" className="pos-held-sales-modal-title">
                  {heldOrderLabel}
                </h2>
                <p className="pos-held-sales-modal-sub">
                  {heldSales.length} {heldSales.length === 1 ? 'registro' : 'registros'} guardados en este dispositivo
                </p>
              </div>
              <button
                type="button"
                className="pos-held-sales-modal-close"
                onClick={() => setIsHeldSalesModalOpen(false)}
              >
                Cerrar
              </button>
            </div>

            <div className="pos-held-sales-modal-list">
              {heldSales.length === 0 ? (
                <div className="pos-held-sales-empty">
                  <p>{emptyHeldOrderLabel}</p>
                  <p className="pos-held-sales-empty-hint">
                    Usa <strong>En espera</strong> en la barra del carrito para guardar la venta actual sin perderla.
                  </p>
                </div>
              ) : (
                heldSales.map(sale => (
                  <article key={sale.id} className="pos-held-sales-card">
                    <div className="pos-held-sales-card-main">
                      <div className="pos-held-sales-card-info">
                        <div className="pos-held-sales-card-name">{sale.name}</div>
                        <div className="pos-held-sales-card-meta">
                          {sale.customerName || 'Cliente general'} · {sale.cart.length} ítem(s)
                        </div>
                        <div className="pos-held-sales-card-meta">
                          {formatDateTime(new Date(sale.savedAt))}
                        </div>
                      </div>
                      <div className="pos-held-sales-card-total">{formatMoney(sale.total)}</div>
                    </div>
                    <div className="pos-held-sales-card-actions">
                      <button
                        type="button"
                        className="pos-held-sales-btn pos-held-sales-btn--resume"
                        onClick={() => resumeHeldSale(sale.id)}
                      >
                        Retomar
                      </button>
                      <button
                        type="button"
                        className="pos-held-sales-btn pos-held-sales-btn--delete"
                        onClick={() => deleteHeldSale(sale.id)}
                      >
                        Eliminar
                      </button>
                    </div>
                  </article>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {creditContractModalOpen && (
        <div
          className="pos-modal-overlay--locked"
          style={{
          position: 'fixed',
          inset: 0,
          background: 'rgba(0,0,0,0.6)',
          display: 'flex',
          justifyContent: 'center',
          alignItems: isPhoneViewport ? 'flex-end' : 'center',
          zIndex: sendCreditFlowActive ? 1650 : 1001,
          padding: isPhoneViewport ? 0 : 16
        }}>
          <div className="responsive-modal" style={{
            background: 'var(--modal)',
            padding: isPhoneViewport ? 16 : 20,
            borderRadius: isPhoneViewport ? '18px 18px 0 0' : 12,
            border: '1px solid var(--border)',
            width: isPhoneViewport ? '100%' : '90%',
            maxWidth: 860,
            maxHeight: '90vh',
            overflowY: 'auto',
            overflowX: 'hidden'
          }}>
            <h2 style={{ marginTop: 0, marginBottom: 16 }}>Contrato de crédito</h2>

            <div style={{ marginBottom: 14, fontSize: 12, color: 'var(--muted)' }}>
              {sendCreditFlowActive
                ? 'Completa y guarda el contrato para continuar con el plan de cuotas y enviar la venta a caja.'
                : 'Este paso es obligatorio antes de confirmar una venta a crédito.'}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: isPhoneViewport ? '1fr' : '1fr 1fr', gap: 12 }}>
              <div>
                <label style={{ display: 'block', marginBottom: 6, fontWeight: 700 }}>Teléfono *</label>
                <input
                  value={creditContractCustomer.phone}
                  onChange={(e) => setCreditContractCustomer({ ...creditContractCustomer, phone: e.target.value })}
                  style={{ width: '100%' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 6, fontWeight: 700 }}>DPI *</label>
                <input
                  value={creditContractCustomer.dpi}
                  onChange={(e) => setCreditContractCustomer({ ...creditContractCustomer, dpi: e.target.value })}
                  style={{ width: '100%' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 6, fontWeight: 700 }}>Edad *</label>
                <input
                  type="number"
                  min="0"
                  value={creditContractCustomer.age}
                  onChange={(e) => setCreditContractCustomer({ ...creditContractCustomer, age: e.target.value })}
                  style={{ width: '100%' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 6, fontWeight: 700 }}>Nacionalidad *</label>
                <input
                  value={creditContractCustomer.nationality}
                  onChange={(e) => setCreditContractCustomer({ ...creditContractCustomer, nationality: e.target.value })}
                  style={{ width: '100%' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 6, fontWeight: 700 }}>Estado civil *</label>
                <input
                  value={creditContractCustomer.civilStatus}
                  onChange={(e) => setCreditContractCustomer({ ...creditContractCustomer, civilStatus: e.target.value })}
                  style={{ width: '100%' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 6, fontWeight: 700 }}>Profesión u oficio *</label>
                <input
                  value={creditContractCustomer.occupation}
                  onChange={(e) => setCreditContractCustomer({ ...creditContractCustomer, occupation: e.target.value })}
                  style={{ width: '100%' }}
                />
              </div>
              <div style={{ gridColumn: isPhoneViewport ? 'auto' : '1 / span 2' }}>
                <label style={{ display: 'block', marginBottom: 6, fontWeight: 700 }}>Dirección *</label>
                <input
                  value={creditContractCustomer.address}
                  onChange={(e) => setCreditContractCustomer({ ...creditContractCustomer, address: e.target.value })}
                  style={{ width: '100%' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 6, fontWeight: 700 }}>Departamento *</label>
                <select
                  value={creditContractCustomer.department}
                  onChange={(e) => setCreditContractCustomer({ ...creditContractCustomer, department: e.target.value, municipality: '' })}
                  style={{ width: '100%', padding: 10, borderRadius: 8, background: 'var(--modal)', color: 'var(--text)', border: '1px solid var(--border)' }}
                >
                  <option value="">Selecciona un departamento…</option>
                  {guatemalaDepartments.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ display: 'block', marginBottom: 6, fontWeight: 700 }}>Municipio *</label>
                <select
                  value={creditContractCustomer.municipality}
                  onChange={(e) => setCreditContractCustomer({ ...creditContractCustomer, municipality: e.target.value })}
                  disabled={!creditContractCustomer.department}
                  style={{ width: '100%', padding: 10, borderRadius: 8, background: 'var(--modal)', color: 'var(--text)', border: '1px solid var(--border)' }}
                >
                  <option value="">
                    {creditContractCustomer.department ? 'Selecciona un municipio…' : 'Selecciona primero un departamento…'}
                  </option>
                  {guatemalaMunicipalities.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ gridColumn: isPhoneViewport ? 'auto' : '1 / span 2' }}>
                <label style={{ display: 'block', marginBottom: 6, fontWeight: 700 }}>Tiempo de garantía</label>
                <input
                  value={creditContractWarrantyTime}
                  onChange={(e) => setCreditContractWarrantyTime(e.target.value)}
                  placeholder="Ej: 30 días / 3 meses"
                  style={{ width: '100%' }}
                />
              </div>
            </div>

            <div style={{ marginTop: 18, borderTop: '1px solid var(--border)', paddingTop: 14 }}>
              <div style={{ fontWeight: 800, marginBottom: 10 }}>Referencias</div>
              <div style={{ display: 'grid', gap: 10 }}>
                {creditContractRefs.map((r, idx) => (
                  <div key={idx} style={{ display: 'grid', gridTemplateColumns: isPhoneViewport ? '1fr' : '70px 1fr 220px', gap: 10, alignItems: 'center' }}>
                    <div style={{ fontWeight: 800, color: 'var(--muted)' }}>#{idx + 1}</div>
                    <input
                      value={r.name}
                      placeholder="Nombre"
                      onChange={(e) => {
                        const next = creditContractRefs.map((x, i) => i === idx ? { ...x, name: e.target.value } : x)
                        setCreditContractRefs(next)
                      }}
                      style={{ width: '100%' }}
                    />
                    <input
                      value={r.phone}
                      placeholder="Tel/Cel"
                      onChange={(e) => {
                        const next = creditContractRefs.map((x, i) => i === idx ? { ...x, phone: e.target.value } : x)
                        setCreditContractRefs(next)
                      }}
                      style={{ width: '100%' }}
                    />
                  </div>
                ))}
              </div>
            </div>

            <div style={{ marginTop: 18, borderTop: '1px solid var(--border)', paddingTop: 14 }}>
              <div style={{ fontWeight: 800, marginBottom: 10 }}>Firma del comprador *</div>
              <SignaturePad onChange={setCreditContractSignatureFile} height={180} />
              {creditContractSignatureFile && (
                <div style={{ marginTop: 8, fontSize: 12, color: 'var(--muted)' }}>
                  {creditContractSignatureFile.name}
                </div>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap', flexDirection: isPhoneViewport ? 'column' : 'row', marginTop: 18 }}>
              <button
                type="button"
                onClick={closeCreditContractModal}
                className="btn-secondary"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={submitCreditContract}
                className="btn-primary"
              >
                Guardar contrato
              </button>
            </div>
          </div>
        </div>
      )}

      {isServerDraftsOpen && (
        <div className="modal-overlay" style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0,0,0,0.5)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000
        }}>
          <div className="modal-content" style={{
            backgroundColor: 'var(--modal)',
            padding: 20,
            borderRadius: 16,
            width: '100%',
            maxWidth: 760,
            maxHeight: '84vh',
            overflow: 'hidden',
            boxShadow: '0 4px 6px rgba(0,0,0,0.1)',
            border: '1px solid var(--border)',
            color: 'var(--text)',
            display: 'flex',
            flexDirection: 'column',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 14 }}>
              <div>
                <div style={{ fontWeight: 900, fontSize: '1.05rem' }}>Borradores (Servidor)</div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>{serverDrafts.length} registro(s)</div>
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  onClick={loadServerDrafts}
                  disabled={serverDraftsLoading}
                  style={{
                    padding: '8px 12px',
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    color: 'var(--text)',
                    cursor: serverDraftsLoading ? 'not-allowed' : 'pointer',
                    fontWeight: 800,
                    opacity: serverDraftsLoading ? 0.7 : 1
                  }}
                >
                  Actualizar
                </button>
                <button
                  type="button"
                  onClick={() => setIsServerDraftsOpen(false)}
                  style={{
                    padding: '8px 12px',
                    background: 'transparent',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    color: 'var(--text)',
                    cursor: 'pointer',
                    fontWeight: 800
                  }}
                >
                  Cerrar
                </button>
              </div>
            </div>

            <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
              {serverDraftsLoading ? (
                <div style={{ color: 'var(--muted)', padding: 14 }}>Cargando...</div>
              ) : serverDrafts.length === 0 ? (
                <div style={{ color: 'var(--muted)', padding: 14 }}>Sin borradores.</div>
              ) : (
                serverDrafts.map(draft => (
                  <div key={draft.id} style={{ border: '1px solid var(--border)', borderRadius: 12, padding: 12, background: 'var(--bg)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                      <div style={{ minWidth: 220 }}>
                        <div style={{ fontWeight: 900 }}>#{draft.id} {draft.doc_no ? `(${draft.doc_no})` : ''}</div>
                        <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                          {draft.customer_name || 'Sin cliente'}{draft.seller_name ? ` | ${draft.seller_name}` : ''}
                        </div>
                        {draft.created_at && (
                          <div style={{ fontSize: 12, color: 'var(--muted)' }}>{String(draft.created_at).replace('T', ' ').slice(0, 19)}</div>
                        )}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                        <div style={{ fontWeight: 900, whiteSpace: 'nowrap' }}>{formatMoney(Number(draft.total || 0))}</div>
                        <button
                          type="button"
                          onClick={() => handleLoadServerDraft(draft.id)}
                          style={{
                            padding: '8px 12px',
                            background: 'rgba(37, 99, 235, 0.12)',
                            border: '1px solid rgba(37, 99, 235, 0.24)',
                            borderRadius: 10,
                            color: '#2563eb',
                            cursor: 'pointer',
                            fontWeight: 900
                          }}
                        >
                          Retomar
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSendServerDraftToCashier(draft.id)}
                          style={{
                            padding: '8px 12px',
                            background: 'rgba(245, 158, 11, 0.12)',
                            border: '1px solid rgba(245, 158, 11, 0.28)',
                            borderRadius: 10,
                            color: '#f59e0b',
                            cursor: 'pointer',
                            fontWeight: 900
                          }}
                        >
                          Enviar a caja
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCancelServerDraft(draft.id)}
                          style={{
                            padding: '8px 12px',
                            background: 'rgba(239, 68, 68, 0.1)',
                            border: '1px solid rgba(239, 68, 68, 0.24)',
                            borderRadius: 10,
                            color: '#ef4444',
                            cursor: 'pointer',
                            fontWeight: 900
                          }}
                        >
                          Cancelar
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Batch Selection Modal */}
      {selectedProductForBatch && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 1100 }}>
          <div style={{ background: 'var(--modal)', padding: 20, borderRadius: 12, width: 500, maxHeight: '80vh', display: 'flex', flexDirection: 'column', boxShadow: '0 4px 20px rgba(0,0,0,0.2)' }}>
            <h3 style={{ marginTop: 0, marginBottom: 15 }}>Seleccionar Lote para {selectedProductForBatch.name}</h3>

            <input
              type="text"
              placeholder="Buscar lote..."
              value={modalSearchTerm}
              onChange={e => setModalSearchTerm(e.target.value)}
              style={{
                width: '100%',
                padding: '10px',
                marginBottom: 15,
                border: '1px solid var(--border)',
                borderRadius: 8,
                background: 'var(--bg)',
                color: 'var(--text)',
                outline: 'none'
              }}
              autoFocus
            />

            <div style={{ flex: 1, overflowY: 'auto', marginBottom: 15 }}>
               {availableBatches.filter(b => b.batchNo.toLowerCase().includes(modalSearchTerm.toLowerCase())).length === 0 ? (
                   <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)' }}>
                     {availableBatches.length === 0 ? 'No hay lotes disponibles' : 'No se encontraron lotes'}
                   </div>
               ) : (
                   <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                       <thead>
                           <tr style={{ borderBottom: '1px solid var(--border)', textAlign: 'left' }}>
                               <th style={{ padding: 8 }}>Lote</th>
                               <th style={{ padding: 8 }}>Vence</th>
                               <th style={{ padding: 8, textAlign: 'right' }}>Disp.</th>
                               <th style={{ padding: 8 }}></th>
                           </tr>
                       </thead>
                       <tbody>
                           {availableBatches
                             .filter(b => b.batchNo.toLowerCase().includes(modalSearchTerm.toLowerCase()))
                             .map((b, index) => {
                               const isBest = availableBatches.length > 0 && availableBatches[0].batchNo === b.batchNo
                               return (
                               <tr key={b.batchNo} style={{ borderBottom: '1px solid var(--border)', backgroundColor: isBest ? 'rgba(234, 179, 8, 0.1)' : 'transparent' }}>
                                   <td style={{ padding: 8 }}>
                                       {b.batchNo}
                                       {isBest && (
                                           <span style={{
                                               fontSize: '0.7em',
                                               backgroundColor: '#eab308',
                                               color: '#000',
                                               padding: '2px 6px',
                                               borderRadius: 4,
                                               marginLeft: 8,
                                               fontWeight: 'bold'
                                           }}>
                                               Sugerido
                                           </span>
                                       )}
                                   </td>
                                   <td style={{ padding: 8 }}>{b.expiryDate}</td>
                                   <td style={{ padding: 8, textAlign: 'right' }}>{b.quantity}</td>
                                   <td style={{ padding: 8, textAlign: 'right' }}>
                                       <button
                                           className="btn-primary"
                                           onClick={() => {
                                               addBatchToCart(selectedProductForBatch, b, 1)
                                           }}
                                           style={{ fontSize: '0.8em', padding: '4px 8px' }}
                                       >
                                           Agregar
                                       </button>
                                   </td>
                               </tr>
                               )
                           })}
                       </tbody>
                   </table>
               )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                    onClick={() => setSelectedProductForBatch(null)}
                    style={{ padding: '8px 16px', borderRadius: 6, border: '1px solid var(--border)', background: 'transparent', cursor: 'pointer', color: 'var(--text)' }}
                >
                    Cancelar
                </button>
            </div>
          </div>
        </div>
      )}

      {/* IMEI Selection Modal */}
      {selectedProductForImei && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 1100 }}>
          <div style={{ background: 'var(--modal)', padding: 20, borderRadius: 12, width: 400, maxHeight: '80vh', display: 'flex', flexDirection: 'column', boxShadow: '0 4px 20px rgba(0,0,0,0.2)' }}>
            <h3 style={{ marginTop: 0, marginBottom: 15 }}>Seleccionar IMEI para {selectedProductForImei.name}</h3>

            <input
              type="text"
              placeholder="Buscar IMEI..."
              value={modalSearchTerm}
              onChange={e => setModalSearchTerm(e.target.value)}
              style={{
                width: '100%',
                padding: '10px',
                marginBottom: 15,
                border: '1px solid var(--border)',
                borderRadius: 8,
                background: 'var(--bg)',
                color: 'var(--text)',
                outline: 'none'
              }}
              autoFocus
            />

            <div style={{ flex: 1, overflowY: 'auto', marginBottom: 15 }}>
               {availableImeis.filter(imei => imei.toLowerCase().includes(modalSearchTerm.toLowerCase())).length === 0 ? (
                   <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)' }}>
                     {availableImeis.length === 0 ? 'No hay IMEIs disponibles' : 'No se encontraron IMEIs'}
                   </div>
               ) : (
                   <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                       {availableImeis
                         .filter(imei => imei.toLowerCase().includes(modalSearchTerm.toLowerCase()))
                         .map(imei => (
                           <button
                               key={imei}
                               onClick={() => addImeiToCart(selectedProductForImei, imei)}
                               style={{ padding: 10, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface)', cursor: 'pointer', textAlign: 'left', color: 'var(--text)' }}
                           >
                               {imei}
                           </button>
                       ))}
                   </div>
               )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                    onClick={() => setSelectedProductForImei(null)}
                    style={{ padding: '8px 16px', borderRadius: 6, border: '1px solid var(--border)', background: 'transparent', cursor: 'pointer', color: 'var(--text)' }}
                >
                    Cancelar
                </button>
            </div>
          </div>
        </div>
      )}

      {/* Serial Selection Modal */}
      {selectedProductForSerial && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 1100 }}>
          <div style={{ background: 'var(--modal)', padding: 20, borderRadius: 12, width: 400, maxHeight: '80vh', display: 'flex', flexDirection: 'column', boxShadow: '0 4px 20px rgba(0,0,0,0.2)' }}>
            <h3 style={{ marginTop: 0, marginBottom: 15 }}>Seleccionar Serial para {selectedProductForSerial.name}</h3>

            <input
              type="text"
              placeholder="Buscar Serial..."
              value={modalSearchTerm}
              onChange={e => setModalSearchTerm(e.target.value)}
              style={{
                width: '100%',
                padding: '10px',
                marginBottom: 15,
                border: '1px solid var(--border)',
                borderRadius: 8,
                background: 'var(--bg)',
                color: 'var(--text)',
                outline: 'none'
              }}
              autoFocus
            />

            <div style={{ flex: 1, overflowY: 'auto', marginBottom: 15 }}>
               {availableSerials.filter(serial => serial.toLowerCase().includes(modalSearchTerm.toLowerCase())).length === 0 ? (
                   <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)' }}>
                     {availableSerials.length === 0 ? 'No hay Seriales disponibles' : 'No se encontraron Seriales'}
                   </div>
               ) : (
                   <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                       {availableSerials
                         .filter(serial => serial.toLowerCase().includes(modalSearchTerm.toLowerCase()))
                         .map(serial => (
                           <button
                               key={serial}
                               onClick={() => addSerialToCart(selectedProductForSerial, serial)}
                               style={{ padding: 10, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface)', cursor: 'pointer', textAlign: 'left', color: 'var(--text)' }}
                           >
                               {serial}
                           </button>
                       ))}
                   </div>
               )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                    onClick={() => setSelectedProductForSerial(null)}
                    style={{ padding: '8px 16px', borderRadius: 6, border: '1px solid var(--border)', background: 'transparent', cursor: 'pointer', color: 'var(--text)' }}
                >
                    Cancelar
                </button>
            </div>
          </div>
        </div>
      )}

      {/* Warehouse Stock Modal */}
      {viewStockProduct && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 1200 }}>
          <div style={{ background: 'var(--modal)', padding: 24, borderRadius: 16, width: 400, maxHeight: '80vh', display: 'flex', flexDirection: 'column', boxShadow: '0 10px 25px rgba(0,0,0,0.2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
              <h3 style={{ margin: 0, color: 'var(--text)' }}>Existencias por Almacén</h3>
              <button
                onClick={() => setViewStockProduct(null)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)' }}
              >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="6" x2="6" y2="18"></line>
                  <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
              </button>
            </div>

            <div style={{ marginBottom: 16 }}>
              <div style={{ fontWeight: 600, color: 'var(--text)' }}>{viewStockProduct.name}</div>
              <div style={{ fontSize: '0.9rem', color: 'var(--muted)' }}>SKU: {viewStockProduct.sku || 'N/A'}</div>
              <div style={{ fontSize: '0.8rem', color: 'var(--muted)', marginTop: 6 }}>
                Consulta informativa. La venta sigue limitada a la tienda asignada.
              </div>
            </div>

            <div style={{ flex: 1, overflowY: 'auto' }}>
              {loadingStocks ? (
                <div style={{ textAlign: 'center', padding: 20, color: 'var(--muted)' }}>Cargando...</div>
              ) : (
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--border)' }}>
                      <th style={{ textAlign: 'left', padding: '8px 4px', color: 'var(--muted)', fontSize: '0.9rem' }}>Almacén</th>
                      <th style={{ textAlign: 'right', padding: '8px 4px', color: 'var(--muted)', fontSize: '0.9rem' }}>Cantidad</th>
                    </tr>
                  </thead>
                  <tbody>
                    {warehouseStocks.map((ws: any, idx) => (
                      <tr
                        key={idx}
                        style={{
                          borderBottom: '1px solid var(--border)',
                          ...(String(user?.warehouseId) === String(ws.warehouseId)
                            ? { background: 'rgba(59, 130, 246, 0.10)' }
                            : {})
                        }}
                      >
                        <td style={{ padding: '12px 4px', color: 'var(--text)' }}>
                          <span className={`warehouse-highlight${String(user?.warehouseId) === String(ws.warehouseId) ? ' current' : ''}`} style={getWarehouseHighlightStyle(ws.warehouseName, String(user?.warehouseId) === String(ws.warehouseId))}>{ws.warehouseName}</span>
                          {String(user?.warehouseId) === String(ws.warehouseId) ? ' (Actual)' : ''}
                        </td>
                        <td style={{ padding: '12px 4px', textAlign: 'right', fontWeight: 600, color: 'var(--text)' }}>
                          {ws.quantity}
                        </td>
                      </tr>
                    ))}
                    {warehouseStocks.length === 0 && (
                      <tr>
                        <td colSpan={2} style={{ textAlign: 'center', padding: 20, color: 'var(--muted)' }}>
                          No hay stock registrado en almacenes
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Hidden iframe for printing */}
      <iframe
        ref={iframeRef}
        style={{
          position: 'absolute',
          width: '0px',
          height: '0px',
          border: 'none',
          visibility: 'hidden'
        }}
      />
    </div>
    {customerDialogOpen ? createPortal(renderCustomerPickerWindow(), document.body) : null}
    </>
  )
}
