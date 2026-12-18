// Prints the CrowdSec plug-in's install script, exactly as the plug-in runs it, for scripts/ci-crowdsec-install.sh.
//   tsx ci-crowdsec-print.ts <proxy address nginx trusts> <HyperProx address> [HyperProx's Tailscale address]
import { installScript } from '../apps/api/src/lib/crowdsec/install'
const [proxy, hyperprox, tailscale] = process.argv.slice(2)
process.stdout.write(installScript({ addRealIp: proxy === 'none' ? null : proxy, hyperproxAddress: hyperprox, tailscaleAddress: tailscale || null }) + '\n')
