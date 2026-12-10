'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { inflateRawSync } = require('node:zlib');
const archive = require('../main/conversation/zip-archive');

const vectors = [
  { name: 'empty.txt', bytes: Buffer.alloc(0), checksum: 0, method: 0 },
  { name: 'digits.txt', bytes: Buffer.from('123456789'), checksum: 0xcbf43926, method: 0 },
  { name: 'binary.bin', bytes: Buffer.from(Array.from({ length: 256 }, (_, i) => i)), checksum: 0x29058c73, method: 0 },
  { name: 'slice.txt', bytes: Buffer.from('prefix123456789suffix').subarray(6, 15), checksum: 0xcbf43926, method: 0 },
  { name: '报告.txt', bytes: Buffer.alloc(4096, 65), checksum: 0xfea63440, method: 8 },
];

for (const encoder of ['createEntriesSync', 'createEntries']) {
  test(encoder + ' writes known CRC-32 values to both ZIP headers and preserves payloads', async () => {
    const zip = await archive[encoder](vectors);
    const footer = zip.length - 22;
    assert.equal(zip.readUInt32LE(footer), 0x06054b50);
    assert.equal(zip.readUInt16LE(footer + 10), vectors.length);
    let central = zip.readUInt32LE(footer + 16);
    for (const { name, bytes, checksum, method } of vectors) {
      assert.equal(zip.readUInt32LE(central), 0x02014b50);
      assert.equal(zip.readUInt32LE(central + 16), checksum, name + ' central CRC');
      const local = zip.readUInt32LE(central + 42);
      assert.equal(zip.readUInt32LE(local), 0x04034b50);
      assert.equal(zip.readUInt32LE(local + 14), checksum, name + ' local CRC');
      assert.equal(zip.readUInt16LE(local + 8), method, name + ' compression');
      assert.equal(zip.readUInt32LE(local + 22), bytes.length);
      const nameLength = zip.readUInt16LE(local + 26), extraLength = zip.readUInt16LE(local + 28);
      assert.equal(zip.toString('utf8', local + 30, local + 30 + nameLength), name);
      const start = local + 30 + nameLength + extraLength;
      const payload = zip.subarray(start, start + zip.readUInt32LE(local + 18));
      assert.deepEqual(method === 8 ? inflateRawSync(payload) : payload, bytes, name + ' contents');
      central += 46 + zip.readUInt16LE(central + 28) + zip.readUInt16LE(central + 30) + zip.readUInt16LE(central + 32);
    }
    assert.equal(central, footer);
  });
}
