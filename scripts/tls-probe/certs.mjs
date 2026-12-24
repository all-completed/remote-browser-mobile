// Throwaway certificates for one probe run, made with the openssl CLI in a temp directory.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The servers' name. Not "localhost": Android 17 trusts no CA at all for that name (its built-in
// config for localhost lists none: NetworkSecurityConfig.getLocalhostBuilder in the platform's
// Conscrypt), so even a good certificate is refused there, in native HTTP and in the WebView.
export const HOST = 'keeper-probe.test';

const openssl = (...args) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();

function makeCa(dir, name) {
  const key = join(dir, `${name}.key`), pem = join(dir, `${name}.pem`), cnf = join(dir, `${name}.cnf`);
  writeFileSync(cnf, `[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=${name}\n[v3]\n`
    + 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '30', '-config', cnf, '-keyout', key, '-out', pem);
  return { key, pem };
}

function makeLeaf(dir, name, ca, dns) {
  const key = join(dir, `${name}.key`), csr = join(dir, `${name}.csr`), pem = join(dir, `${name}.pem`), ext = join(dir, `${name}.ext`);
  writeFileSync(ext, `basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${dns}\n`);
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${dns}`, '-keyout', key, '-out', csr);
  openssl('x509', '-req', '-sha256', '-days', '14', '-in', csr, '-CA', ca.pem, '-CAkey', ca.key, '-CAcreateserial', '-extfile', ext, '-out', pem);
  return { key: readFileSync(key), cert: readFileSync(pem) };
}

/** `trusted` is signed by a CA the probe installs on the emulator; `untrusted` is not. */
export function makeCerts(dir) {
  const ca = makeCa(dir, 'tls-probe-ca'), stranger = makeCa(dir, 'tls-probe-stranger');
  return {
    caPem: ca.pem,
    // Android names the files of its system store by this hash.
    caHash: openssl('x509', '-noout', '-subject_hash_old', '-in', ca.pem).trim(),
    trusted: makeLeaf(dir, 'trusted', ca, HOST),
    wrongHost: makeLeaf(dir, 'wrong-host', ca, 'wrong-host.example'),
    untrusted: makeLeaf(dir, 'untrusted', stranger, HOST),
  };
}
