// =============================================================================
//  Plug-in — GitLab & Runners
//
//  What GitLab CI is doing across the cluster: runners drawn on the nodes they run on, the queue, and each project's
//  pipelines as stage strips, with fixes beside every problem. Read-only unless "Allow actions" is on. The token lives in
//  the vault and is only ever sent to GitLab's own address by lib/gitlab/client.ts. This card reads the runner list only
//  (cheap); the page (routes/gitlab.ts) reads the rest.
// =============================================================================

import type { Plugin, PluginContext, PluginDetail, PluginTileData } from '../lib/plugin-host'
import { runnerState } from '../lib/gitlab/service'

async function runners(ctx: PluginContext) {
  const r = await ctx.get('/api/v4/runners/all?per_page=100')
  return Array.isArray(r) ? r : []
}

export function tileOf(raw: any[]): PluginTileData {
  const states = raw.map(runnerState)
  const online = states.filter(s => s === 'online').length
  const paused = states.filter(s => s === 'paused').length
  const offline = states.filter(s => s === 'offline').length
  return {
    headline: raw.length ? `${online} of ${raw.length} runner${raw.length === 1 ? '' : 's'} online` : 'No runners yet',
    rows: [
      { label: 'Online', value: String(online), tone: online ? 'good' : 'warn' },
      { label: 'Paused', value: String(paused), ...(paused ? { tone: 'warn' as const } : {}) },
      { label: 'Offline', value: String(offline), ...(offline ? { tone: 'bad' as const } : {}) },
    ],
    tone: offline ? 'bad' : paused || !online ? 'warn' : 'good',
  }
}

export const gitlabPlugin: Plugin = {
  manifest: {
    id: 'gitlab',
    name: 'GitLab & Runners',
    about: 'Shows what GitLab CI is doing across your cluster: which node is working, what is waiting, what failed. Fix buttons (retry, cancel, pause a runner, run a pipeline) work only when you switch on "Allow actions".',
    description: 'GitLab CI at a glance: runners drawn on the nodes they run on, the queue, and each project\'s pipelines, with retry, cancel and pause behind the confirm step once actions are allowed.',
    kind: 'device',
    icon: '🦊',
    baseUrlSetting: 'url',
    auth: { kind: 'header', header: 'PRIVATE-TOKEN', fromSetting: 'token' },
    settings: [
      { key: 'url', label: 'GitLab address', type: 'url', required: true, webAddress: true, hint: 'The address you open GitLab at, such as http://gitlab.example.lan.' },
      { key: 'token', label: 'Access token', type: 'secret', required: true, hint: 'A personal access token with read_api. To retry jobs, pause runners or deploy one, it needs api (and an administrator for runners). Kept in the vault, never shown.' },
      { key: 'actions', label: 'Allow actions', type: 'toggle', required: false, hint: 'Off: HyperProx only reads. On: the retry, cancel, pause and run-pipeline buttons work, each behind a confirm step and written to the audit log.' },
    ],
  },
  async load(ctx: PluginContext): Promise<PluginTileData> { return tileOf(await runners(ctx)) },
  async detail(ctx: PluginContext): Promise<PluginDetail> {
    const raw = await runners(ctx)
    return {
      stats: [{ label: 'Runners', value: String(raw.length) }, { label: 'Online', value: String(raw.filter(r => runnerState(r) === 'online').length), tone: 'good' }],
      tables: [{ title: 'Runners', empty: 'No runners.', columns: [{ key: 'name', label: 'Runner' }, { key: 'state', label: 'State' }],
        rows: raw.map(r => ({ name: String(r?.description ?? r?.name ?? r?.id).slice(0, 80), state: runnerState(r) })) }],
    }
  },
}
