import React from 'react'
import ReactDOM from 'react-dom/client'
import { App as AntdApp, ConfigProvider, theme as antdTheme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import App from './App'
import { ThemeProvider, useThemeMode } from './context/ThemeContext'
import './index.css'

const ThemedRoot: React.FC = () => {
  const { isDark } = useThemeMode()

  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: isDark
          ? {
              colorPrimary: '#3b82f6',
              colorPrimaryHover: '#60a5fa',
              colorInfo: '#3b82f6',
              colorSuccess: '#10b981',
              colorWarning: '#f59e0b',
              colorError: '#ef4444',
              colorLink: '#60a5fa',
              colorLinkHover: '#93c5fd',
              colorText: '#f1f5f9',
              colorTextSecondary: '#cbd5e1',
              colorTextTertiary: '#94a3b8',
              colorBgBase: '#0b0d12',
              colorBgContainer: '#12151d',
              colorBgElevated: '#171b26',
              colorBgLayout: '#0b0d12',
              colorBgMask: 'rgba(2, 4, 10, 0.74)',
              colorBorder: 'rgba(255, 255, 255, 0.12)',
              colorBorderSecondary: 'rgba(255, 255, 255, 0.08)',
              borderRadius: 4,
              borderRadiusLG: 6,
              borderRadiusSM: 3,
              fontSize: 13,
              controlHeight: 32,
              boxShadow: '0 8px 24px rgba(0, 0, 0, 0.55)'
            }
          : {
              colorPrimary: '#165dff',
              colorPrimaryHover: '#0e42d2',
              colorInfo: '#165dff',
              colorSuccess: '#00b42a',
              colorWarning: '#ff7d00',
              colorError: '#f53f3f',
              colorLink: '#165dff',
              colorLinkHover: '#0e42d2',
              colorText: '#1d2129',
              colorTextSecondary: '#4e5969',
              colorBgLayout: '#f2f3f5',
              colorBgContainer: '#ffffff',
              colorBgElevated: '#ffffff',
              colorBorder: '#e5e6eb',
              colorBorderSecondary: '#f2f3f5',
              borderRadius: 4,
              borderRadiusLG: 6,
              borderRadiusSM: 3,
              fontSize: 13,
              controlHeight: 32,
              boxShadow: '0 4px 12px rgba(15, 23, 42, 0.08)'
            },
        components: {
          Layout: {
            headerBg: isDark ? '#0f1218' : '#ffffff',
            siderBg: isDark ? '#0f1218' : '#1d2129',
            bodyBg: isDark ? '#0b0d12' : '#f2f3f5',
            headerHeight: 48
          },
          Button: {
            borderRadius: 4,
            controlHeight: 30,
            controlHeightSM: 26,
            primaryShadow: 'none',
            defaultShadow: 'none',
            dangerShadow: 'none'
          },
          Input: {
            borderRadius: 4,
            controlHeight: 30
          },
          Select: {
            borderRadius: 4,
            controlHeight: 30
          },
          Table: {
            borderRadius: 4,
            headerBg: isDark ? '#141822' : '#f7f8fa',
            headerColor: isDark ? '#94a3b8' : '#4e5969',
            rowHoverBg: isDark ? 'rgba(59, 130, 246, 0.08)' : '#f7f9fc'
          },
          Tabs: {
            itemSelectedColor: isDark ? '#60a5fa' : '#165dff',
            inkBarColor: isDark ? '#3b82f6' : '#165dff',
            horizontalItemPadding: '10px 0',
            horizontalItemGutter: 24
          },
          Drawer: {
            colorBgElevated: isDark ? '#161a24' : '#ffffff'
          },
          Modal: {
            contentBg: isDark ? '#161a24' : '#ffffff',
            headerBg: isDark ? '#161a24' : '#ffffff',
            footerBg: isDark ? '#161a24' : '#ffffff'
          },
          Popover: {
            colorBgElevated: isDark ? '#181d29' : '#ffffff'
          },
          Slider: {
            railBg: isDark ? 'rgba(255, 255, 255, 0.16)' : '#e2e8f0',
            railHoverBg: isDark ? 'rgba(255, 255, 255, 0.24)' : '#cbd5e1'
          }
        }
      }}
    >
      <AntdApp>
        <App />
      </AntdApp>
    </ConfigProvider>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <ThemedRoot />
    </ThemeProvider>
  </React.StrictMode>
)
