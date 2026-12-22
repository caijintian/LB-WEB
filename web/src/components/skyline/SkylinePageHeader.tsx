import React from 'react'
import { Link } from 'react-router-dom'
import { ArrowLeftOutlined } from '@ant-design/icons'
import { Breadcrumb } from 'antd'

export interface BreadcrumbNode {
  title: string
  to?: string
}

interface SkylinePageHeaderProps {
  breadcrumbs: BreadcrumbNode[]
  title: React.ReactNode
  backTo?: string
  extra?: React.ReactNode
}

export const SkylinePageHeader: React.FC<SkylinePageHeaderProps> = ({
  breadcrumbs,
  title,
  backTo,
  extra
}) => {
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
      <div>
        <Breadcrumb
          style={{ fontSize: 12, marginBottom: 4 }}
          items={breadcrumbs.map((b, idx) => ({
            title: b.to ? (
              <Link to={b.to} className="pc-text-muted hover:underline">
                {b.title}
              </Link>
            ) : (
              <span className={idx === breadcrumbs.length - 1 ? 'pc-text' : 'pc-text-muted'}>
                {b.title}
              </span>
            )
          }))}
        />
        <div className="flex items-center gap-2.5">
          {backTo && (
            <Link
              to={backTo}
              className="flex h-7 w-7 items-center justify-center rounded-[7px] border pc-text-muted"
              style={{
                borderColor: 'var(--pc-border)',
                background: 'var(--pc-surface)'
              }}
              title="返回"
            >
              <ArrowLeftOutlined style={{ fontSize: 11 }} />
            </Link>
          )}
          <div className="pc-page-title">{title}</div>
        </div>
      </div>
      {extra && <div className="flex items-center gap-2">{extra}</div>}
    </div>
  )
}
