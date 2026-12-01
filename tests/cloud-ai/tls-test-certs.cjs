'use strict'

const { generateKeyPairSync, randomBytes, sign } = require('node:crypto')

function der(tag, ...parts) {
  const value = Buffer.concat(parts)
  let length = Buffer.of(value.length)
  if (value.length >= 128) {
    const hex = value.length.toString(16)
    const bytes = Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex')
    length = Buffer.concat([Buffer.of(0x80 | bytes.length), bytes])
  }
  return Buffer.concat([Buffer.of(tag), length, value])
}

const sequence = (...parts) => der(0x30, ...parts)
const oid = hex => der(0x06, Buffer.from(hex, 'hex'))
// X.509 UTCTime uses YYMMDDHHMMSSZ.
const utcTime = ms => der(0x17, Buffer.from(new Date(ms).toISOString().slice(2, 19).replace(/[-:T]/g, '') + 'Z'))

// A self-signed loopback certificate also serves as its own explicit trust
// anchor. Each call creates a fresh key and certificate entirely in memory.
exports.createLoopbackTestCert = function createLoopbackTestCert() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const signatureAlgorithm = sequence(oid('2a8648ce3d040302')) // ecdsa-with-SHA256
  const name = sequence(der(0x31, sequence(oid('550403'),
    der(0x0c, Buffer.from('Cloud AI Loopback TEST ONLY')))))
  const now = Date.now()
  const validity = sequence(utcTime(now - 60_000), utcTime(now + 60 * 60_000))
  const extensions = der(0xa3, sequence(
    // Critical basicConstraints: CA true, path length zero.
    sequence(oid('551d13'), der(0x01, Buffer.of(0xff)),
      der(0x04, sequence(der(0x01, Buffer.of(0xff)), der(0x02, Buffer.of(0))))),
    // subjectAltName: iPAddress 127.0.0.1.
    sequence(oid('551d11'), der(0x04, sequence(der(0x87, Buffer.of(127, 0, 0, 1))))),
  ))
  const certificateBody = sequence(
    der(0xa0, der(0x02, Buffer.of(2))), // Version 3.
    der(0x02, Buffer.concat([Buffer.of(1), randomBytes(15)])), // Positive serial.
    signatureAlgorithm, name, validity, name,
    publicKey.export({ type: 'spki', format: 'der' }), extensions,
  )
  const signature = der(0x03, Buffer.of(0), sign('sha256', certificateBody, privateKey))
  const encoded = sequence(certificateBody, signatureAlgorithm, signature).toString('base64')
  const cert = '-----BEGIN CERTIFICATE-----\n' + encoded.match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n'
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' })
  return { key, cert, caPem: cert }
}
