/** " · disk wait 74%" when a node spends a real share of its time waiting on disks; empty otherwise. */
export function diskWaitText(iowait?: number): string {
  return iowait !== undefined && iowait >= 10 ? ` · disk wait ${Math.round(iowait)}%` : ''
}

