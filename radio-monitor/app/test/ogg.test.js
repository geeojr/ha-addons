'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { OggOpus, packetSamples, crc } = require('../lib/ogg');

test('the length of an Opus packet is read from its first bytes', () => {
  assert.strictEqual(packetSamples(Buffer.from([0x78, 0])), 960);          // CELT fullband 20 ms, one frame
  assert.strictEqual(packetSamples(Buffer.from([0x08, 0])), 960);          // SILK narrowband 20 ms
  assert.strictEqual(packetSamples(Buffer.from([0x18, 0])), 2880);         // SILK 60 ms
  assert.strictEqual(packetSamples(Buffer.from([0x79, 0])), 1920);         // two 20 ms frames
  assert.strictEqual(packetSamples(Buffer.from([0x7b, 3, 0])), 2880);      // three, counted in the second byte
  assert.strictEqual(packetSamples(Buffer.alloc(0)), 0);
});

test('pages are well formed: signature, running sequence and granule, a checksum that verifies', () => {
  const o = new OggOpus();
  const head = o.headers();
  assert.strictEqual(head.subarray(0, 4).toString(), 'OggS');
  assert.strictEqual(head[5], 0x02);
  assert.ok(head.includes(Buffer.from('OpusHead')) && head.includes(Buffer.from('OpusTags')));
  const p1 = o.packet(Buffer.from([0x78, 1, 2, 3]));
  const p2 = o.packet(Buffer.from([0x78, 4, 5, 6]));
  assert.strictEqual(p1.readUInt32LE(18), 2);
  assert.strictEqual(p2.readUInt32LE(18), 3);
  assert.strictEqual(Number(p1.readBigInt64LE(6)), 960);
  assert.strictEqual(Number(p2.readBigInt64LE(6)), 1920);
  const sum = p2.readUInt32LE(22);
  const copy = Buffer.from(p2); copy.writeUInt32LE(0, 22);
  assert.strictEqual(crc(copy), sum);
});
