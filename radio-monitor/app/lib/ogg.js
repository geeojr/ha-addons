'use strict';
/*
 * Opus packets -> an Ogg Opus stream, a page per packet, written as the packets arrive.
 * The switch sends bare Opus packets (48 kHz, mono); ffmpeg wants a container to read them from.
 */
const OGG = Buffer.from('OggS');

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let r = i << 24;
    for (let j = 0; j < 8; j += 1) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    t[i] = r >>> 0;
  }
  return t;
})();

function crc(buf) {
  let c = 0;
  for (let i = 0; i < buf.length; i += 1) c = (((c << 8) >>> 0) ^ CRC[((c >>> 24) ^ buf[i]) & 0xff]) >>> 0;
  return c;
}

function page(packet, serial, sequence, granule, headerType) {
  const lacing = [];
  let left = packet.length;
  while (left >= 255) { lacing.push(255); left -= 255; }
  lacing.push(left);
  const head = 27 + lacing.length;
  const p = Buffer.alloc(head + packet.length);
  OGG.copy(p, 0);
  p.writeUInt8(headerType, 5);
  p.writeBigInt64LE(BigInt(granule), 6);
  p.writeUInt32LE(serial >>> 0, 14);
  p.writeUInt32LE(sequence >>> 0, 18);
  p.writeUInt8(lacing.length, 26);
  for (let i = 0; i < lacing.length; i += 1) p.writeUInt8(lacing[i], 27 + i);
  packet.copy(p, head);
  p.writeUInt32LE(crc(p), 22);
  return p;
}

/** Samples (at 48 kHz) in one Opus packet, read from its first bytes (RFC 6716 section 3.1). */
function packetSamples(packet) {
  if (!packet || packet.length < 1) return 0;
  const config = packet[0] >> 3;
  let ms;
  if (config < 12) ms = [10, 20, 40, 60][config & 3];
  else if (config < 16) ms = [10, 20][config & 1];
  else ms = [2.5, 5, 10, 20][config & 3];
  const code = packet[0] & 3;
  const frames = code === 0 ? 1 : code === 3 ? (packet.length > 1 ? packet[1] & 0x3f : 0) : 2;
  return Math.round(ms * 48) * frames;
}

class OggOpus {
  constructor() {
    this.serial = (Math.random() * 0xffffffff) >>> 0;
    this.sequence = 0;
    this.granule = 0;
  }

  /** The two pages every stream starts with. */
  headers() {
    const head = Buffer.alloc(19);
    head.write('OpusHead', 0, 'ascii');
    head.writeUInt8(1, 8);
    head.writeUInt8(1, 9);            // mono
    head.writeUInt16LE(312, 10);      // pre-skip
    head.writeUInt32LE(48000, 12);
    const vendor = Buffer.from('radio-monitor-player');
    const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
    tags.write('OpusTags', 0, 'ascii');
    tags.writeUInt32LE(vendor.length, 8);
    vendor.copy(tags, 12);
    return Buffer.concat([page(head, this.serial, this.sequence++, 0, 0x02), page(tags, this.serial, this.sequence++, 0, 0)]);
  }

  /** One packet as one page. */
  packet(packet) {
    this.granule += packetSamples(packet) || 960;
    return page(packet, this.serial, this.sequence++, this.granule, 0);
  }
}

module.exports = { OggOpus, packetSamples, crc };
