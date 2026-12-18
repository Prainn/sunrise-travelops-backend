import { crc32, deflateRawSync } from 'node:zlib';

// A stored ZIP with a large middle entry makes directory-only identification observable.
export function officeZip(
  path: string,
  xml = '<document/>',
  extra: [string, Buffer][] = [],
  compressed = false,
) {
  const local: Buffer[] = [],
    central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of [
    ['[Content_Types].xml', Buffer.from('<Types/>')],
    ['media/data', Buffer.alloc(150000)],
    [path, Buffer.from(xml)],
    ...extra,
  ] as const) {
    const deflate = compressed && name === path;
    const payload = deflate ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(deflate ? 8 : 0, 8);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(payload.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    header.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(offset, 42);
    local.push(header, nameBytes, payload);
    central.push(entry, nameBytes);
    offset += header.length + nameBytes.length + payload.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
