import { FastifyPluginAsync } from 'fastify'
import { getClusterNetworkStats } from '../lib/network'
import { livePve }               from '../lib/pve-env'
import { PLUGINS }                from '../plugins'
import { runPluginBandwidth, type PluginLink } from '../lib/plugin-host'
import { sendFailure } from '../lib/failure'

export const networkRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/stats', async (_, reply) => {
    try {
      const pve       = livePve()
      const nodeNames = (await pve.getNodes()).map(n => n.node)

      const stats = await getClusterNetworkStats(pve, nodeNames)
      return { success: true, data: stats }
    } catch (e: any) {
      return sendFailure(reply.request, reply, e)
    }
  })

  /**
   * GET /bandwidth — live WAN and LAN throughput, from whichever plug-in can see it.
   *
   * The cluster's own netin/netout, which /stats already reports, is only the
   * traffic Proxmox itself moves. It cannot tell you the house is saturating
   * the uplink, because none of that goes near a node. The router can, so the
   * router is asked — through the plug-in broker, so no credential reaches this
   * route and adding a second brand of router means writing a plug-in, not
   * editing this file.
   */
  fastify.get('/bandwidth', async (_, reply) => {
    const links: Array<PluginLink & { source: string }> = []
    const unavailable: Array<{ plugin: string; reason: string }> = []

    for (const plugin of PLUGINS.filter(p => p.bandwidth)) {
      try {
        const read = await runPluginBandwidth(plugin)
        for (const link of read) links.push({ ...link, source: plugin.manifest.id })
      } catch (e: any) {
        // A plug-in that is not set up is not an error here — the panel just
        // has nothing to draw, and should say which plug-in would fill it.
        fastify.log.info({ err: e, plugin: plugin.manifest.id }, '[network] bandwidth plug-in unavailable')
        unavailable.push({ plugin: plugin.manifest.name, reason: 'not set up, or not answering' })
      }
    }

    return reply.send({ success: true, data: { links, unavailable, at: Date.now() } })
  })
}
