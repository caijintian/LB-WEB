import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button, Form, Input } from 'antd'
import { BrandMark } from '../components/Layout'
import { useAuth } from '../context/AuthContext'

export const LoginPage: React.FC = () => {
  const { login } = useAuth()
  const navigate = useNavigate()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const onFinish = async (values: { username: string; password: string }) => {
    setError('')
    setLoading(true)
    try {
      await login(values.username.trim(), values.password)
      navigate('/monitor')
    } catch (err: any) {
      const detail = err?.response?.data?.detail
      if (detail === 'Invalid username or password') {
        setError('用户名或密码错误')
      } else {
        setError(detail || '用户名或密码错误')
      }
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="pc-login-split">
      {/* Left Deep Obsidian Editorial Cover (Zero AI Glow, Zero Fake Topology, Zero Footer Text) */}
      <div className="pc-login-visual">
        <div className="relative z-10 flex items-center gap-2.5">
          <BrandMark size={26} inverted />
          <span className="text-[18px] font-bold tracking-[0.03em] text-white">LB WEB</span>
        </div>

        <div className="relative z-10 my-auto max-w-[520px] pl-1.5">
          <div className="mb-5 h-[3px] w-[32px] rounded-[1px] bg-[#2563eb]" />
          <div className="text-[36px] font-bold leading-[1.34] tracking-[-0.02em] text-[#f8fafc] xl:text-[38px]">
            管理您的
            <br />
            NGINX 和 HAPROXY
          </div>
        </div>

        <div className="h-[18px]" />
      </div>

      {/* Right Clean Borderless Login Form (Zero Placeholders) */}
      <div className="pc-login-form-pane">
        <div className="w-full max-w-[348px]">
          <div className="mb-5 flex items-center gap-2.5">
            <BrandMark size={26} />
            <span className="text-[18px] font-bold tracking-[0.03em] pc-text">LB WEB</span>
          </div>

          <h1 className="mb-7 text-[22px] font-bold tracking-tight pc-text">登录控制台</h1>

          {error && (
            <div
              className="mb-5 rounded-[4px] border px-3.5 py-2.5 text-[12.5px] pc-text-danger"
              style={{
                borderColor: 'var(--pc-danger-border)',
                background: 'var(--pc-danger-bg)'
              }}
            >
              {error}
            </div>
          )}

          <Form layout="vertical" onFinish={onFinish} requiredMark={false}>
            <Form.Item
              label={<span className="text-[12.5px] font-medium pc-text-sec">用户名</span>}
              name="username"
              rules={[{ required: true, message: '请输入用户名' }]}
              style={{ marginBottom: 18 }}
            >
              <Input size="large" style={{ height: 40 }} autoComplete="username" />
            </Form.Item>

            <Form.Item
              label={<span className="text-[12.5px] font-medium pc-text-sec">密码</span>}
              name="password"
              rules={[{ required: true, message: '请输入密码' }]}
              style={{ marginBottom: 26 }}
            >
              <Input.Password size="large" style={{ height: 40 }} autoComplete="current-password" />
            </Form.Item>

            <Form.Item style={{ marginBottom: 0 }}>
              <Button
                type="primary"
                htmlType="submit"
                block
                loading={loading}
                style={{ height: 40, fontSize: 14, fontWeight: 600 }}
              >
                登录
              </Button>
            </Form.Item>
          </Form>
        </div>
      </div>
    </div>
  )
}
