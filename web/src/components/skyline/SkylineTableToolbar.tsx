import React, { useState } from 'react'
import { CloseOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { Button, Input, Select, Space } from 'antd'

export interface FilterFieldDef {
  key: string
  label: string
  options?: { value: string; label: string }[]
}

export interface ActiveFilterItem {
  key: string
  label: string
  value: string
  displayValue: string
}

interface SkylineTableToolbarProps {
  leftActions?: React.ReactNode
  filterFields?: FilterFieldDef[]
  activeFilters?: ActiveFilterItem[]
  onAddFilter?: (item: ActiveFilterItem) => void
  onRemoveFilter?: (key: string) => void
  onClearFilters?: () => void
  onRefresh?: () => void
  refreshing?: boolean
}

export const SkylineTableToolbar: React.FC<SkylineTableToolbarProps> = ({
  leftActions,
  filterFields = [],
  activeFilters = [],
  onAddFilter,
  onRemoveFilter,
  onClearFilters,
  onRefresh,
  refreshing
}) => {
  const [selectedFieldKey, setSelectedFieldKey] = useState<string>(filterFields[0]?.key || '')
  const [inputVal, setInputVal] = useState('')

  const currentField = filterFields.find((f) => f.key === selectedFieldKey) || filterFields[0]

  const commitTextFilter = () => {
    if (!currentField || !onAddFilter) return
    const trimmed = inputVal.trim()
    if (!trimmed) return
    onAddFilter({
      key: currentField.key,
      label: currentField.label,
      value: trimmed,
      displayValue: trimmed
    })
    setInputVal('')
  }

  const commitSelectFilter = (val: string) => {
    if (!currentField || !onAddFilter || !val) return
    const opt = currentField.options?.find((o) => o.value === val)
    onAddFilter({
      key: currentField.key,
      label: currentField.label,
      value: val,
      displayValue: opt ? opt.label : val
    })
  }

  return (
    <div className="pc-toolbar-bar">
      <div className="flex flex-wrap items-center gap-2">{leftActions}</div>

      <div className="flex flex-wrap items-center gap-2">
        {filterFields.length > 0 && currentField && (
          <Space.Compact size="middle">
            <Select
              style={{ width: 112 }}
              value={currentField.key}
              onChange={(k) => {
                setSelectedFieldKey(k)
                setInputVal('')
              }}
              options={filterFields.map((f) => ({ value: f.key, label: f.label }))}
            />
            {currentField.options ? (
              <Select
                style={{ width: 156 }}
                value={undefined}
                onChange={commitSelectFilter}
                options={currentField.options}
              />
            ) : (
              <>
                <Input
                  style={{ width: 180 }}
                  value={inputVal}
                  onChange={(e) => setInputVal(e.target.value)}
                  onPressEnter={commitTextFilter}
                />
                <Button icon={<SearchOutlined />} onClick={commitTextFilter} />
              </>
            )}
          </Space.Compact>
        )}

        {onRefresh && (
          <Button
            size="middle"
            icon={<ReloadOutlined spin={refreshing} />}
            onClick={onRefresh}
            title="刷新"
          />
        )}
      </div>

      {activeFilters.length > 0 && (
        <div
          className="mt-2 flex w-full flex-wrap items-center gap-2 pt-2"
          style={{ borderTop: '1px solid var(--pc-border-subtle)' }}
        >
          {activeFilters.map((f) => (
            <span key={f.key} className="alb-soft-tag tone-blue gap-1.5">
              <span>
                {f.label}: {f.displayValue}
              </span>
              {onRemoveFilter && (
                <button
                  type="button"
                  onClick={() => onRemoveFilter(f.key)}
                  className="cursor-pointer border-0 bg-transparent p-0 pc-text-brand"
                >
                  <CloseOutlined style={{ fontSize: 10 }} />
                </button>
              )}
            </span>
          ))}
          {onClearFilters && (
            <button
              type="button"
              onClick={onClearFilters}
              className="cursor-pointer border-0 bg-transparent px-1 text-[12px] pc-text-brand hover:underline"
            >
              清空
            </button>
          )}
        </div>
      )}
    </div>
  )
}
