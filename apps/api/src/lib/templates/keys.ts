// =============================================================================
//  HyperProx — Templates: generated logins
//
//  A new guest's root password is made here (its SSH key in lib/ssh-keypair.ts), and goes
//  to the vault before the guest exists (a password that lives only in a guest
//  that is already running is a lockout). Nothing in this file logs or returns a
//  secret except to the caller that stores it.
// =============================================================================

import { randomBytes } from 'node:crypto'

export const generatePassword = (): string => randomBytes(18).toString('base64url')
