import { crc32 } from 'node:zlib';

// Stored ZIP32: fixed DOS epoch, no extras, stable entry order and tracked modes.
// Source input is limited well below ZIP32 size/count limits by the reader.
export function zip(entries) {
  const local = [], central = [];
  let offset = 0, centralSize = 0;
  for (const { path, bytes, executable } of entries) {
    const name = Buffer.from(path);
    const checksum = crc32(bytes);
    const data = Buffer.alloc(30 + name.length);
    data.writeUInt32LE(0x04034b50, 0);
    data.writeUInt16LE(20, 4);
    data.writeUInt16LE(33, 12); // 1980-01-01, 00:00:00
    data.writeUInt32LE(checksum, 14);
    data.writeUInt32LE(bytes.length, 18);
    data.writeUInt32LE(bytes.length, 22);
    data.writeUInt16LE(name.length, 26);
    name.copy(data, 30);
    const index = Buffer.alloc(46 + name.length);
    index.writeUInt32LE(0x02014b50, 0);
    index.writeUInt16LE(0x0314, 4); // Unix creator, ZIP v2.0
    data.copy(index, 6, 4, 30);
    index.writeUInt32LE((executable ? 0o100755 : 0o100644) * 0x10000, 38);
    index.writeUInt32LE(offset, 42);
    name.copy(index, 46);
    local.push(data, bytes);
    central.push(index);
    offset += data.length + bytes.length;
    centralSize += index.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end], offset + centralSize + end.length);
}
