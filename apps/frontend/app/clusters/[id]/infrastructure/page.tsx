'use client'

// A remote cluster's INFRASTRUCTUREnfrastructure page: the same page as /infrastructure. The path names the cluster, and every API call from
// here carries it (lib/api.ts), so it reads and changes only that cluster.
export { default } from '../../../infrastructure/page'
