'use client'

import type { Role } from '@/lib/api'
import { alpha } from '@/lib/theme'

const ROLE_COLOR: Record<Role, string> = {
  owner:    'var(--accent)',
  admin:    'var(--violet)',
  operator: 'var(--warn)',
  viewer:   'var(--text-muted)',
}

export function RoleBadge({ role }: { role: Role }) {
  return (
    <span
      className="font-mono uppercase rounded"
      style={{
        fontSize: 10, letterSpacing: '0.1em', padding: '2px 6px',
        color: ROLE_COLOR[role], background: alpha(ROLE_COLOR[role], 12),
        border: `1px solid ${alpha(ROLE_COLOR[role], 30)}`,
      }}
    >
      {role}
    </span>
  )
}
