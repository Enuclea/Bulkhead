import assert from 'node:assert/strict';
import { test } from 'node:test';
import { certificateDay, errorName, hexFingerprint, isPrivateCertHost, isPrivateCertServer, mayPinCertificateUrl, maySetAside, secureServerOf, serverOf, whatIsWrong } from '../../src/core/certificates.ts';

const NOW = Date.UTC(2026, 11, 4);
const facts = (error: string, more: Partial<{ subject: string; issuer: string; validFrom: number; validTo: number }> = {}) => ({ error, subject: 'fw.example', issuer: 'fw.example', validFrom: Date.UTC(2020, 0, 1) / 1000, validTo: Date.UTC(2030, 0, 1) / 1000, ...more });

test("only what a device's own certificate gets wrong may be set aside", () => {
  for (const e of ['ERR_CERT_AUTHORITY_INVALID', 'net::ERR_CERT_AUTHORITY_INVALID', 'net::ERR_CERT_DATE_INVALID', 'net::ERR_CERT_COMMON_NAME_INVALID', 'net::ERR_CERT_WEAK_KEY']) assert.equal(maySetAside(e), true, e);
  for (const e of ['net::ERR_CERT_REVOKED', 'net::ERR_CERT_INVALID', 'net::ERR_CERTIFICATE_TRANSPARENCY_REQUIRED', 'net::ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN', 'net::ERR_CERT_KNOWN_INTERCEPTION_BLOCKED', 'net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH', '']) assert.equal(maySetAside(e), false, e);
});

test('what is wrong is said in plain words', () => {
  assert.equal(whatIsWrong(facts('net::ERR_CERT_AUTHORITY_INVALID'), NOW), 'was made by the server itself, not issued by anyone this Mac trusts');
  assert.equal(whatIsWrong(facts('net::ERR_CERT_AUTHORITY_INVALID', { issuer: 'Office CA' }), NOW), "was issued by Office CA this Mac doesn't trust");
  assert.equal(whatIsWrong(facts('net::ERR_CERT_DATE_INVALID', { validTo: Date.UTC(2025, 2, 9) / 1000 }), NOW), 'expired on 2025-03-09');
  assert.equal(whatIsWrong(facts('net::ERR_CERT_DATE_INVALID', { validFrom: Date.UTC(2027, 0, 1) / 1000 }), NOW), "isn't valid until 2027-01-01");
  assert.equal(whatIsWrong(facts('net::ERR_CERT_COMMON_NAME_INVALID', { subject: 'router.lan' }), NOW), 'was issued for router.lan, not for this address');
  assert.equal(whatIsWrong(facts('net::ERR_CERT_REVOKED'), NOW), 'was withdrawn by whoever issued it');
  assert.equal(whatIsWrong(facts('net::ERR_CERT_SOMETHING_NEW'), NOW), 'has a problem (ERR_CERT_SOMETHING_NEW)');
});

test('a server is its host, with its port when it has one of its own, and only over https', () => {
  assert.equal(serverOf('https://FW.Example/login?x=1'), 'fw.example');
  assert.equal(serverOf('https://fw.example:443/'), 'fw.example');
  assert.equal(serverOf('https://fw.example:8443/a'), 'fw.example:8443');
  assert.equal(serverOf('https://192.168.1.1:4444/'), '192.168.1.1:4444');
  assert.equal(serverOf('https://[fe80::1]:8443/'), '[fe80::1]:8443');
  assert.equal(serverOf('http://fw.example/'), null);
  assert.equal(serverOf('about:blank'), null);
  assert.equal(serverOf('not an address'), null);
});

test('a fingerprint reads as pairs of hex digits', () => {
  assert.equal(hexFingerprint(`sha256/${Buffer.from([0, 1, 171, 255]).toString('base64')}`), '00:01:AB:FF');
  assert.equal(hexFingerprint('something else'), 'something else');
});

test('Pass 3G: secureServerOf covers https and wss while rejecting plain ws/http/invalid URLs', () => {
  assert.equal(secureServerOf('https://192.168.1.1/network'), '192.168.1.1');
  assert.equal(secureServerOf('wss://192.168.1.1/proxy/network/wss'), '192.168.1.1');
  assert.equal(secureServerOf('wss://192.168.1.1:8443/ws'), '192.168.1.1:8443');
  assert.equal(secureServerOf('wss://[fe80::1]:8443/ws'), '[fe80::1]:8443');
  assert.equal(secureServerOf('ws://192.168.1.1/ws'), null);
  assert.equal(secureServerOf('http://192.168.1.1/'), null);
  assert.equal(secureServerOf('not-a-url'), null);
  assert.equal(serverOf('wss://192.168.1.1/ws'), null);
  assert.equal(errorName('CERT_AUTHORITY_INVALID'), 'ERR_CERT_AUTHORITY_INVALID');
  assert.equal(maySetAside('CERT_AUTHORITY_INVALID'), true);
  assert.equal(maySetAside('CERT_REVOKED'), false);
});

test("B4: TOFU certificate pinning strictly allows private IPs, single-label, .local, .home.arpa and blocks public/rebinding hosts", () => {
  const allowedUrls = [
    "https://10.0.0.1/",
    "https://10.255.255.254:8443/",
    "https://172.16.0.1/",
    "https://172.31.255.254/",
    "https://192.168.1.1:8443/",
    "https://127.0.0.1:4443/",
    "https://169.254.1.1/",
    "https://100.64.0.1/",
    "https://100.127.255.254/",
    // Normalized integer/hex/octal loopback & RFC1918
    "https://2130706433/",
    "https://0x7f.1/",
    "https://0177.0.0.1/",
    // IPv6 private/local + mapped + NAT64
    "https://[::1]:8443/",
    "https://[fc00::1]/",
    "https://[fd12:3456::1]/",
    "https://[fe80::1]/",
    "https://[::ffff:192.168.1.1]/",
    "https://[64:ff9b::10.0.0.1]/",
    // Single-label, .local, .home.arpa (with and without trailing dot)
    "https://localhost:8443/",
    "https://router/",
    "https://unifi.local/",
    "https://unifi.local./",
    "https://nas.home.arpa/",
    "wss://192.168.1.1/ws",
  ];
  for (const u of allowedUrls) {
    assert.equal(mayPinCertificateUrl(u), true, `expected allowed: ${u}`);
  }

  const deniedUrls = [
    "https://example.com/",
    "https://portal.azure.com/",
    "https://fw.test:8443/",
    "https://192.168.1.1.nip.io/",
    "https://10.0.0.1.sslip.io/",
    "https://router.ts.net/",
    "https://fw.corp/",
    "https://fw.lan/",
    "https://fw.internal/",
    "https://8.8.8.8/",
    "https://198.18.0.1/",
    "https://172.15.255.254/",
    "https://172.32.0.1/",
    "https://100.63.255.254/",
    "https://100.128.0.1/",
    "https://0.0.0.0/",
    "https://[2001:4860:4860::8888]/",
    "https://[::ffff:8.8.8.8]/",
    "https://[64:ff9b::8.8.8.8]/",
    "http://192.168.1.1/",
  ];
  for (const u of deniedUrls) {
    assert.equal(mayPinCertificateUrl(u), false, `expected denied: ${u}`);
  }
  assert.equal(isPrivateCertHost("192.168.1.999"), false);
  assert.equal(isPrivateCertServer("192.168.1.1:8443"), true);
  assert.equal(isPrivateCertServer("evil.example:443"), false);
});
