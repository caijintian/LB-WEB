import axios from 'axios'

export const TOKEN_KEY = 'openlb_access_token'

type ErrorNotifier = (msg: string) => void
let notifyError: ErrorNotifier | null = null

export function setApiErrorNotifier(fn: ErrorNotifier | null): void {
  notifyError = fn
}

export const api = axios.create({
  baseURL: '/api',
  timeout: 30000
})

api.interceptors.request.use((config) => {
  const token = localStorage.getItem(TOKEN_KEY)
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

async function extractErrorMessage(error: any): Promise<string> {
  const data = error?.response?.data
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    try {
      const txt = await data.text()
      const parsed = JSON.parse(txt)
      if (typeof parsed?.detail === 'string' && parsed.detail.trim()) {
        return parsed.detail.trim()
      }
      if (Array.isArray(parsed?.detail) && parsed.detail[0]?.msg) {
        return String(parsed.detail[0].msg)
      }
    } catch {
      // fall through
    }
  }
  const detail = data?.detail
  if (typeof detail === 'string' && detail.trim()) return detail.trim()
  if (Array.isArray(detail) && detail[0]?.msg) return String(detail[0].msg)
  return error?.message || '请求执行失败'
}

api.interceptors.response.use(
  (resp) => resp,
  async (error) => {
    const status = error.response?.status
    const reqUrl = String(error.config?.url || '')

    if (status === 401 && !window.location.pathname.startsWith('/login')) {
      localStorage.removeItem(TOKEN_KEY)
      window.location.href = '/login'
      return Promise.reject(error)
    }

    const isLoginOrMe = reqUrl.includes('/auth/login') || reqUrl.includes('/auth/me')
    const isCanceled = error?.code === 'ERR_CANCELED'

    if (!isLoginOrMe && !isCanceled && !error.config?._silentError && notifyError) {
      const msg = await extractErrorMessage(error)
      notifyError(msg)
    }

    return Promise.reject(error)
  }
)
