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

api.interceptors.response.use(
  (resp) => resp,
  (error) => {
    const status = error.response?.status
    const reqUrl = String(error.config?.url || '')
    const method = String(error.config?.method || 'get').toLowerCase()

    if (status === 401 && !window.location.pathname.startsWith('/login')) {
      localStorage.removeItem(TOKEN_KEY)
      window.location.href = '/login'
      return Promise.reject(error)
    }

    const isLoginOrMe = reqUrl.includes('/auth/login') || reqUrl.includes('/auth/me')
    const isMutatingOrAction =
      method !== 'get' || reqUrl.includes('/logs') || reqUrl.includes('/download')

    if (!isLoginOrMe && isMutatingOrAction && notifyError) {
      const detail = error.response?.data?.detail
      const msg =
        typeof detail === 'string' && detail.trim()
          ? detail.trim()
          : Array.isArray(detail) && detail[0]?.msg
          ? String(detail[0].msg)
          : error.message || '请求执行失败'
      notifyError(msg)
    }

    return Promise.reject(error)
  }
)
