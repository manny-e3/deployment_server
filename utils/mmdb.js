// Minimal reader for MaxMind DB (.mmdb) files: GeoLite2 / GeoIP2 City and DB-IP Lite use it.
// Format: https://maxmind.github.io/MaxMind-DB/
// Reads from the file on demand (a few dozen small reads per lookup) instead of loading the whole
// database, which is 60-130 MB, into memory.
const fs = require('node:fs/promises');
const net = require('node:net');

const METADATA_MARKER = Buffer.from('ABCDEF4d61784d696e642e636f6d', 'hex'); // \xAB\xCD\xEF MaxMind.com

class Decoder {
  // buf holds the bytes from `base` on; offsets are relative to the data section start.
  constructor(read) {
    this.read = read; // async (offset, length) => Buffer, offset within the data section
  }

  async ctrl(offset) {
    const head = await this.read(offset, 5);
    let pos = 0;
    const c = head[pos++];
    let type = c >> 5;
    if (type === 1) return { type, c, head, pos };
    if (type === 0) type = 7 + head[pos++];
    let size = c & 0x1f;
    if (size === 29) size = 29 + head[pos++];
    else if (size === 30) {
      size = 285 + head.readUInt16BE(pos);
      pos += 2;
    } else if (size === 31) {
      size = 65821 + head.readUIntBE(pos, 3);
      pos += 3;
    }
    return { type, size, pos };
  }

  /** Decode the value at offset; returns [value, nextOffset]. */
  async decode(offset) {
    const h = await this.ctrl(offset);
    if (h.type === 1) {
      const ss = (h.c >> 3) & 3;
      const v = h.c & 7;
      const b = h.head;
      let target;
      let len;
      if (ss === 0) [target, len] = [(v << 8) | b[1], 2];
      else if (ss === 1) [target, len] = [((v << 16) | b.readUInt16BE(1)) + 2048, 3];
      else if (ss === 2) [target, len] = [((v << 24) | b.readUIntBE(1, 3)) + 526336, 4];
      else [target, len] = [b.readUInt32BE(1), 5];
      const [value] = await this.decode(target);
      return [value, offset + len];
    }
    let p = offset + h.pos;
    const { type, size } = h;
    switch (type) {
      case 2: return [(await this.read(p, size)).toString('utf8'), p + size];
      case 3: return [(await this.read(p, 8)).readDoubleBE(0), p + 8];
      case 4: return [await this.read(p, size), p + size];
      case 5: case 6: case 9: case 10: case 8: {
        if (size === 0) return [0, p];
        const b = await this.read(p, size);
        let n = 0n;
        for (const x of b) n = (n << 8n) | BigInt(x);
        if (type === 8 && size === 4) n = BigInt.asIntN(32, n);
        return [n <= BigInt(Number.MAX_SAFE_INTEGER) && n >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(n) : n, p + size];
      }
      case 7: {
        const out = {};
        for (let i = 0; i < size; i++) {
          const [k, p1] = await this.decode(p);
          const [v, p2] = await this.decode(p1);
          out[k] = v;
          p = p2;
        }
        return [out, p];
      }
      case 11: {
        const out = [];
        for (let i = 0; i < size; i++) {
          const [v, p1] = await this.decode(p);
          out.push(v);
          p = p1;
        }
        return [out, p];
      }
      case 14: return [size !== 0, p];
      case 15: return [(await this.read(p, 4)).readFloatBE(0), p + 4];
      default: throw new Error(`mmdb: unsupported data type ${type}`);
    }
  }
}

class Reader {
  static async open(file) {
    const fh = await fs.open(file, 'r');
    try {
      const { size } = await fh.stat();
      // Metadata sits after the last marker, within the last 128 KiB.
      const tail = Math.min(size, 128 * 1024);
      const buf = Buffer.alloc(tail);
      await fh.read(buf, 0, tail, size - tail);
      const at = buf.lastIndexOf(METADATA_MARKER);
      if (at < 0) throw new Error('mmdb: not a MaxMind DB file');
      const metaBuf = buf.subarray(at + METADATA_MARKER.length);
      const [meta] = await new Decoder(async (o, l) => metaBuf.subarray(o, o + l)).decode(0);
      return new Reader(fh, meta);
    } catch (err) {
      await fh.close();
      throw err;
    }
  }

  constructor(fh, meta) {
    this.fh = fh;
    this.meta = meta;
    this.nodeCount = meta.node_count;
    this.recordSize = meta.record_size;
    if (![24, 28, 32].includes(this.recordSize)) throw new Error(`mmdb: unsupported record size ${this.recordSize}`);
    this.nodeBytes = (this.recordSize * 2) / 8;
    this.treeSize = this.nodeCount * this.nodeBytes;
    this.dataStart = this.treeSize + 16;
    this.decoder = new Decoder((o, l) => this.readAt(this.dataStart + o, l));
    this.ipv4Start = null;
  }

  async readAt(pos, len) {
    const b = Buffer.alloc(len);
    const { bytesRead } = await this.fh.read(b, 0, len, pos);
    return bytesRead === len ? b : b.subarray(0, bytesRead);
  }

  async record(node, bit) {
    const b = await this.readAt(node * this.nodeBytes, this.nodeBytes);
    if (this.recordSize === 24) return bit ? b.readUIntBE(3, 3) : b.readUIntBE(0, 3);
    if (this.recordSize === 32) return bit ? b.readUInt32BE(4) : b.readUInt32BE(0);
    return bit ? ((b[3] & 0x0f) * 2 ** 24) + b.readUIntBE(4, 3) : ((b[3] >> 4) * 2 ** 24) + b.readUIntBE(0, 3);
  }

  /** The data record for an IP address string, or null. */
  async get(ip) {
    const v = net.isIP(ip);
    if (!v) return null;
    let bytes;
    if (v === 4) bytes = Buffer.from(ip.split('.').map(Number));
    else {
      if (this.meta.ip_version === 4) return null;
      bytes = ipv6Bytes(ip);
    }
    let node = 0;
    let start = 0;
    if (v === 4 && this.meta.ip_version === 6) {
      // IPv4 addresses live under ::/96 in an IPv6 tree.
      if (this.ipv4Start === null) {
        let n = 0;
        for (let i = 0; i < 96 && n < this.nodeCount; i++) n = await this.record(n, 0);
        this.ipv4Start = n;
      }
      node = this.ipv4Start;
    }
    const bits = bytes.length * 8;
    for (let i = start; i < bits && node < this.nodeCount; i++) {
      const bit = (bytes[i >> 3] >> (7 - (i & 7))) & 1;
      node = await this.record(node, bit);
    }
    if (node === this.nodeCount) return null; // not in the database
    if (node < this.nodeCount) return null;
    const [value] = await this.decoder.decode(node - this.nodeCount - 16);
    return value;
  }

  close() {
    return this.fh.close();
  }
}

function ipv6Bytes(ip) {
  let addr = ip.split('%')[0];
  // A trailing dotted IPv4 (::ffff:1.2.3.4) becomes two hex groups.
  const m = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    const [a, b, c, d] = m[1].split('.').map(Number);
    addr = addr.slice(0, -m[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = addr.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const groups = addr.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16) || 0, i * 2));
  return out;
}

module.exports = { Reader, ipv6Bytes };
