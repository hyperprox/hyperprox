// ssh2's key generator now and then writes an OpenSSH private key its own parser rejects ("Malformed OpenSSH private
// key"), which made SSH test servers fail by chance. Tests draw again until the key reads back.
export function readableKeyPair(utils: any, type: 'ed25519' | 'rsa' = 'ed25519', opts?: object): any {
  for (let i = 0; i < 50; i++) {
    const kp = opts ? utils.generateKeyPairSync(type, opts) : utils.generateKeyPairSync(type)
    if (!(utils.parseKey(kp.private) instanceof Error)) return kp
  }
  throw new Error(`no readable ${type} key in 50 draws`)
}
