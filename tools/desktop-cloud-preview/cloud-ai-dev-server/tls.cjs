'use strict'

const { execFileSync } = require('node:child_process')
const { chmodSync, readFileSync, unlinkSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

function createTls(root, openssl) {
  const caPath = join(root, 'dev-ca.pem')
  const caKey = join(root, 'dev-ca-key.pem')
  const key = join(root, 'server-key.pem')
  const cert = join(root, 'server.pem')
  const csr = join(root, 'server.csr')
  const config = join(root, 'loopback.cnf')
  writeFileSync(config, `[req]
distinguished_name = dn
[dn]
[ca]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1,IP:::1
`)
  const run = args => execFileSync(openssl, args, { windowsHide: true, timeout: 10_000, stdio: 'pipe' })
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
  run(['req', '-x509', ...ec, '-days', '2', '-config', config, '-extensions', 'ca',
    '-subj', '/CN=SlipUpClipz Local Dev CA', '-keyout', caKey, '-out', caPath])
  run(['req', '-new', ...ec, '-config', config, '-subj', '/CN=SlipUpClipz Loopback Dev',
    '-keyout', key, '-out', csr])
  chmodSync(key, 0o600)
  run(['x509', '-req', '-days', '2', '-in', csr, '-CA', caPath, '-CAkey', caKey, '-CAcreateserial',
    '-extfile', config, '-extensions', 'leaf', '-out', cert])
  unlinkSync(caKey)
  return { caPath, key: readFileSync(key), cert: readFileSync(cert) }
}

module.exports = { createTls }
