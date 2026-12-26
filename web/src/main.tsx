import '@fontsource-variable/inter'
import dayjs from 'dayjs'
import 'dayjs/locale/zh-cn'
import React from 'react'
import ReactDOM from 'react-dom/client'
import { App as AntdApp, ConfigProvider, theme as antdTheme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import App from './App'
import { ThemeProvider, useThemeMode } from './context/ThemeContext'
import './index.css'

dayjs.locale('zh-cn')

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
              colorSuccess: '#34d399',
              colorWarning: '#f59e0b',
              colorError: '#f87171',
              colorLink: '#60a5fa',
              colorLinkHover: '#93c5fd',
              colorText: '#e5e7eb',
              colorTextSecondary: '#9ca3af',
              colorTextTertiary: '#6b7280',
              colorBgBase: '#0d1117',
              colorBgContainer: '#0d1117',
              colorBgElevated: '#161b22',
              colorBgLayout: '#0d1117',
              colorBgMask: 'rgba(0, 0, 0, 0.62)',
              colorBorder: '#30363d',
              colorBorderSecondary: '#21262d',
              borderRadius: 2,
              borderRadiusLG: 2,
              borderRadiusSM: 2,
              fontFamily:
                "'Inter Variable', 'Inter', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif",
              fontSize: 12,
              controlHeight: 32,
              boxShadow: '0 6px 20px rgba(0, 0, 0, 0.5)'
            }
          : {
              colorPrimary: '#0064c8',
              colorPrimaryHover: '#0052a8',
              colorInfo: '#0064c8',
              colorSuccess: '#1e8e3e',
              colorWarning: '#d97706',
              colorError: '#d93026',
              colorLink: '#0064c8',
              colorLinkHover: '#004c99',
              colorText: '#333333',
              colorTextSecondary: '#666666',
              colorTextTertiary: '#888888',
              colorBgLayout: '#ffffff',
              colorBgContainer: '#ffffff',
              colorBgElevated: '#ffffff',
              colorBorder: '#c4c6cf',
              colorBorderSecondary: '#ebecec',
              borderRadius: 2,
              borderRadiusLG: 2,
              borderRadiusSM: 2,
              fontFamily:
                "'Inter Variable', 'Inter', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif",
              fontSize: 12,
              controlHeight: 32,
              boxShadow: '0 2px 8px rgba(0, 0, 0, 0.12)'
            },
        components: {
          Layout: {
            headerBg: isDark ? '#161b22' : '#ffffff',
            siderBg: isDark ? '#161b22' : '#1e222d',
            bodyBg: isDark ? '#0d1117' : '#ffffff',
            headerHeight: 46
          },
          Button: {
            borderRadius: 2,
            controlHeight: 32,
            controlHeightSM: 28,
            fontSize: 12,
            fontWeight: 400,
            primaryShadow: 'none',
            defaultShadow: 'none',
            dangerShadow: 'none'
          },
          Input: {
            borderRadius: 2,
            controlHeight: 32,
            fontSize: 12
          },
          InputNumber: {
            borderRadius: 2,
            controlHeight: 32,
            fontSize: 12
          },
          Select: {
            borderRadius: 2,
            controlHeight: 32,
            fontSize: 12
          },
          Table: {
            borderRadius: 0,
            headerBorderRadius: 0,
            headerBg: isDark ? '#161b22' : '#eff0f2',
            headerColor: isDark ? '#c9d1d9' : '#333333',
            borderColor: isDark ? '#21262d' : '#ebecec',
            rowHoverBg: isDark ? '#161b22' : '#f7f9fb',
            rowSelectedBg: isDark ? '#172336' : '#f2f8ff',
            rowSelectedHoverBg: isDark ? '#1c2b42' : '#eaf4ff',
            cellPaddingBlock: 10,
            cellPaddingInline: 12,
            cellFontSize: 12
          },
          Tabs: {
            itemSelectedColor: isDark ? '#60a5fa' : '#0064c8',
            inkBarColor: isDark ? '#3b82f6' : '#0064c8',
            titleFontSize: 13,
            horizontalItemPadding: '10px 2px',
            horizontalItemGutter: 28
          },
          Drawer: {
            colorBgElevated: isDark ? '#161b22' : '#ffffff'
          },
          Modal: {
            contentBg: isDark ? '#161b22' : '#ffffff',
            headerBg: isDark ? '#161b22' : '#ffffff',
            footerBg: isDark ? '#161b22' : '#ffffff'
          },
          Popover: {
            colorBgElevated: isDark ? '#1c2128' : '#ffffff'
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
