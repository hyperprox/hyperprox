// A folder for tests whose paths must not be under a system folder (copy roots refuse /tmp, /root, /var and the
// rest). HPX_TEST_TMP_BASE wins; otherwise the checkout's node_modules/.cache, unless the checkout itself sits
// under a system folder (a runner working in /root, say), and then the first of /srv, /opt, /mnt, /home we can write to.
import { mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"

const SYSTEM = /^\/(etc|proc|sys|dev|boot|root|run|usr|bin|sbin|lib|lib32|lib64|libx32|tmp|lost\+found|snap|var)(\/|$)/

function usable(dir: string): string | null {
  try { mkdirSync(dir, { recursive: true }); const real = realpathSync(dir); return real === "/" || SYSTEM.test(real) ? null : dir } catch { return null }
}

export const NON_SYSTEM_TMP_BASE: string =
  (process.env.HPX_TEST_TMP_BASE && usable(process.env.HPX_TEST_TMP_BASE)) ||
  usable(join(process.cwd(), "node_modules", ".cache")) ||
  ["/srv", "/opt", "/mnt", "/home"].map(d => usable(join(d, "hpx-test"))).find(Boolean) ||
  (() => { throw new Error("No folder outside the system folders to run this test in; set HPX_TEST_TMP_BASE.") })()
