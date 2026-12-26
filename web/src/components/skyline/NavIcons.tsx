import React from 'react'

interface IconProps {
  size?: number
  className?: string
}

const baseProps = (size: number, className?: string) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className,
  'aria-hidden': true
})

export const IconActivity: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
  </svg>
)

export const IconServerStack: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <rect x="2.5" y="3.5" width="19" height="6.5" rx="2" />
    <rect x="2.5" y="14" width="19" height="6.5" rx="2" />
    <line x1="6.5" y1="6.75" x2="6.51" y2="6.75" />
    <line x1="6.5" y1="17.25" x2="6.51" y2="17.25" />
  </svg>
)

export const IconRouteSwitch: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <circle cx="5" cy="12" r="2.2" />
    <circle cx="19" cy="6.5" r="2.2" />
    <circle cx="19" cy="17.5" r="2.2" />
    <path d="M7.2 12h4.2c1.6 0 2.4-1.2 3-2.8l1.2-2.2" />
    <path d="M11.4 12c1.6 0 2.4 1.2 3 2.8l1.2 2.2" />
  </svg>
)

export const IconPoolNodes: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <rect x="3" y="3" width="7.5" height="7.5" rx="1.8" />
    <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8" />
    <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8" />
    <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8" />
  </svg>
)

export const IconShieldCheck: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M12 2.5L4.5 5.5v5.8c0 4.8 3.2 8.9 7.5 10.2 4.3-1.3 7.5-5.4 7.5-10.2V5.5L12 2.5z" />
    <polyline points="8.8 12.2 11 14.4 15.6 9.8" />
  </svg>
)

export const IconKeyRound: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <circle cx="8.5" cy="14.5" r="4.2" />
    <path d="M11.6 11.4L19.5 3.5" />
    <path d="M16.5 6.5L19 9" />
    <path d="M14.2 8.8L16.2 10.8" />
  </svg>
)

export const IconAuditDoc: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M14 2.5H6.5A2 2 0 0 0 4.5 4.5v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8L14 2.5z" />
    <polyline points="14 2.5 14 8 19.5 8" />
    <line x1="8.5" y1="13" x2="15.5" y2="13" />
    <line x1="8.5" y1="16.8" x2="13" y2="16.8" />
  </svg>
)

export const IconUsersCog: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <circle cx="9.5" cy="8" r="3.5" />
    <path d="M3.5 19.5c0-3.2 2.7-5.5 6-5.5s6 2.3 6 5.5" />
    <circle cx="17.8" cy="11.2" r="2.2" />
    <path d="M17.8 7.6v1.1M17.8 13.7v1.1M14.2 11.2h1.1M20.3 11.2h1.1" />
  </svg>
)

export const IconSidebarToggle: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <line x1="9" y1="4" x2="9" y2="20" />
  </svg>
)

export const IconSun: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseProps(size, className)}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </svg>
)

export const IconMoon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M20.2 14.4A8.2 8.2 0 1 1 9.6 3.8a6.4 6.4 0 1 0 10.6 10.6z" />
  </svg>
)

export const IconSearchLens: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseProps(size, className)}>
    <circle cx="11" cy="11" r="7" />
    <line x1="20" y1="20" x2="16.2" y2="16.2" />
  </svg>
)

export const IconLockFilter: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <rect x="4" y="11" width="16" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    <circle cx="12" cy="16" r="1.2" />
  </svg>
)
