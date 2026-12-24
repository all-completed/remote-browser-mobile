// TLS test servers that record which key-exchange group each connection negotiated.
//
// The group is read from the bytes on the wire (ClientHello / ServerHello), not from a
// TLS library's opinion, so it works the same for every client and every TLS version.
// The hybrid server needs OpenSSL 3.5+ (Node 24).
import net from 'node:net';
import tls from 'node:tls';
import { createHash } from 'node:crypto';

export const HYBRID = 'X25519MLKEM768';
const GROUPS = {
  0x11ec: HYBRID, 0x6399: 'X25519Kyber768Draft00', 0x001d: 'X25519',
  0x0017: 'P-256', 0x0018: 'P-384', 0x0019: 'P-521',
};
const isGrease = (id) => (id & 0x0f0f) === 0x0a0a && id >> 8 === (id & 0xff);
export const groupName = (id) => GROUPS[id] || '0x' + id.toString(16).padStart(4, '0');

// SHA-256("HelloRetryRequest"): marks a ServerHello that is really a retry request.
const HRR = 'cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c';

/** Collects plaintext TLS handshake messages; stops for good at the first encrypted record. */
class Handshake {
  raw = Buffer.alloc(0); msgs = Buffer.alloc(0); done = false;
  constructor(onMessage) { this.onMessage = onMessage; }
  push(chunk) {
    if (this.done) return;
    this.raw = Buffer.concat([this.raw, chunk]);
    while (this.raw.length >= 5) {
      const type = this.raw[0], len = this.raw.readUInt16BE(3);
      if (type === 23) { this.done = true; return; }
      if (this.raw.length < 5 + len) return;
      if (type === 20) { // ChangeCipherSpec: a TLS 1.3 filler, or the end of 1.2 plaintext
        this.raw = this.raw.subarray(5 + len);
        continue;
      }
      if (type === 22) this.msgs = Buffer.concat([this.msgs, this.raw.subarray(5, 5 + len)]);
      this.raw = this.raw.subarray(5 + len);
      while (this.msgs.length >= 4) {
        const n = this.msgs.readUIntBE(1, 3);
        if (this.msgs.length < 4 + n) break;
        try { this.onMessage(this.msgs[0], this.msgs.subarray(4, 4 + n)); } catch { this.done = true; return; }
        this.msgs = this.msgs.subarray(4 + n);
      }
    }
  }
}

function extensions(buf) {
  const out = new Map();
  if (buf.length < 2) return out;
  const end = 2 + buf.readUInt16BE(0);
  for (let p = 2; p + 4 <= end;) {
    const len = buf.readUInt16BE(p + 2);
    out.set(buf.readUInt16BE(p), buf.subarray(p + 4, p + 4 + len));
    p += 4 + len;
  }
  return out;
}

function readClientHello(b, rec) {
  let p = 34; p += 1 + b[p]; p += 2 + b.readUInt16BE(p); p += 1 + b[p];
  const ext = extensions(b.subarray(p));
  const sni = ext.get(0), groups = ext.get(10);
  rec.sni = sni ? sni.subarray(5).toString('latin1') : null;
  rec.offered = [];
  for (let i = 2; groups && i + 1 < groups.length; i += 2) {
    const id = groups.readUInt16BE(i);
    if (!isGrease(id)) rec.offered.push(groupName(id));
  }
}

function readServerHello(b, rec) {
  if (b.subarray(2, 34).toString('hex') === HRR) { rec.retried = true; return; }
  let p = 34; p += 1 + b[p]; p += 3;
  const ext = extensions(b.subarray(p));
  rec.tls = ext.has(43) ? '1.3' : '1.' + (b[1] - 1);
  if (ext.has(51)) rec.group = groupName(ext.get(51).readUInt16BE(0));
}

function serve(sock) {
  sock.on('error', () => {});
  let buf = '';
  sock.on('data', function onData(d) {
    buf += d.toString('latin1');
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const head = buf.slice(0, end);
    const header = (n) => (head.match(new RegExp(`^${n}:\\s*(.*)$`, 'im')) || [])[1]?.trim();
    const key = header('sec-websocket-key');
    if (key) {
      sock.off('data', onData);
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      const proto = (header('sec-websocket-protocol') || '').split(',')[0].trim();
      sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n${proto ? `Sec-WebSocket-Protocol: ${proto}\r\n` : ''}\r\n`);
      sock.write(Buffer.concat([Buffer.from([0x81, 8]), Buffer.from('probe-ok')]));
      return;
    }
    if (buf.length < end + 4 + Number(header('content-length') || 0)) return;
    const body = '{"probe":"ok"}';
    sock.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
  });
}

/** Start one server. `records` gets one entry per TCP connection, in order. */
export async function startServer({ key, cert, groups, port = 0 }) {
  const inner = tls.createServer({ key, cert, ecdhCurve: groups, minVersion: 'TLSv1.2' }, serve);
  inner.on('tlsClientError', () => {});
  await new Promise((ok, bad) => inner.once('error', bad).listen(0, '127.0.0.1', ok));
  const records = [];
  const outer = net.createServer((client) => {
    const rec = { sni: null, offered: [], group: null, tls: null, retried: false };
    records.push(rec);
    const up = net.connect(inner.address().port, '127.0.0.1');
    const fromClient = new Handshake((t, b) => { if (t === 1) readClientHello(b, rec); });
    const fromServer = new Handshake((t, b) => {
      if (t === 2) readServerHello(b, rec);
      // TLS 1.2 ServerKeyExchange, named_curve form.
      else if (t === 12 && b[0] === 3) rec.group = groupName(b.readUInt16BE(1));
    });
    client.on('data', (d) => { fromClient.push(d); up.write(d); });
    up.on('data', (d) => { fromServer.push(d); client.write(d); });
    client.on('end', () => up.end()).on('error', () => up.destroy()).on('close', () => up.destroy());
    up.on('end', () => client.end()).on('error', () => client.destroy());
  });
  await new Promise((ok, bad) => outer.once('error', bad).listen(port, '127.0.0.1', ok));
  return { port: outer.address().port, records, close: () => { outer.close(); inner.close(); } };
}
