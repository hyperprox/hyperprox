'use client'

// =============================================================================
//  Set-up leads: the one action a plug-in's Set up dialog opens with, when the plug-in is not connected yet and can
//  install or find what it needs by itself. With a lead, the dialog shows it first and folds the manual fields (the
//  manifest's settings) under a collapsed section named by their `section`, so typing addresses and logins is the
//  fallback, not the front door. Once connected, the dialog shows the fields as usual and no lead.
//
//  A lead is a small component; it closes the dialog itself when it sends the person elsewhere.
// =============================================================================

import Link from 'next/link'
import type { ComponentType } from 'react'

export interface SetupLeadProps { onClose: () => void }

function CrowdsecLead({ onClose }: SetupLeadProps) {
  return (
    <div className="flex flex-col items-start gap-3">
      <Link href="/plugins/crowdsec?network=install" onClick={onClose}
        className="w-full rounded-lg px-5 py-4 text-left font-display text-[22px] font-semibold uppercase leading-tight tracking-[0.05em]"
        style={{ background: 'var(--accent)', color: 'var(--accent-ink)', boxShadow: '0 0 22px var(--accent-glow)', textDecoration: 'none' }}>
        Install CrowdSec for your network
      </Link>
      <p className="text-[13.5px] leading-relaxed" style={{ color: 'var(--text-soft)' }}>
        HyperProx makes a small CrowdSec container and guards your reverse proxy with it. You see the plan before anything changes.
      </p>
    </div>
  )
}

/** Plug-ins whose Set up dialog leads with one action. */
export const SETUP_LEADS: Record<string, ComponentType<SetupLeadProps>> = {
  crowdsec: CrowdsecLead,
}

/** The lead to show: only for a plug-in that has one and is not connected yet. */
export function setupLead(id: string, configured: boolean): ComponentType<SetupLeadProps> | null {
  return configured ? null : SETUP_LEADS[id] ?? null
}
