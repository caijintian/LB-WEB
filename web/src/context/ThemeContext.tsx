import React, { createContext, useContext, useEffect, useState } from 'react'

export type ThemeMode = 'light' | 'dark'
export type SiderTone = 'dark' | 'light'

interface ThemeContextValue {
  mode: ThemeMode
  isDark: boolean
  toggleTheme: () => void
  setMode: (mode: ThemeMode) => void
  siderTone: SiderTone
  toggleSiderTone: () => void
  setSiderTone: (tone: SiderTone) => void
}

const ThemeContext = createContext<ThemeContextValue>({
  mode: 'light',
  isDark: false,
  toggleTheme: () => {},
  setMode: () => {},
  siderTone: 'light',
  toggleSiderTone: () => {},
  setSiderTone: () => {}
})

const STORAGE_KEY = 'openlb_ui_theme'
const SIDER_KEY = 'openlb_sider_tone'

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [mode, setModeState] = useState<ThemeMode>(() => {
    let initial: ThemeMode = 'light'
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY)
      if (saved === 'dark' || saved === 'light') initial = saved
    } catch {
      // ignore storage errors
    }
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', initial)
    }
    return initial
  })

  const [siderTone, setSiderToneState] = useState<SiderTone>(() => {
    let initial: SiderTone = 'light'
    try {
      const saved = window.localStorage.getItem(SIDER_KEY)
      if (saved === 'dark' || saved === 'light') initial = saved
    } catch {
      // ignore storage errors
    }
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-sider', initial)
    }
    return initial
  })

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', mode)
    try {
      window.localStorage.setItem(STORAGE_KEY, mode)
    } catch {
      // ignore storage errors
    }
  }, [mode])

  useEffect(() => {
    document.documentElement.setAttribute('data-sider', siderTone)
    try {
      window.localStorage.setItem(SIDER_KEY, siderTone)
    } catch {
      // ignore storage errors
    }
  }, [siderTone])

  const setMode = (next: ThemeMode) => setModeState(next)
  const toggleTheme = () => setModeState((prev) => (prev === 'light' ? 'dark' : 'light'))
  const setSiderTone = (next: SiderTone) => setSiderToneState(next)
  const toggleSiderTone = () => setSiderToneState((prev) => (prev === 'dark' ? 'light' : 'dark'))

  return (
    <ThemeContext.Provider
      value={{
        mode,
        isDark: mode === 'dark',
        toggleTheme,
        setMode,
        siderTone,
        toggleSiderTone,
        setSiderTone
      }}
    >
      {children}
    </ThemeContext.Provider>
  )
}

export const useThemeMode = () => useContext(ThemeContext)
