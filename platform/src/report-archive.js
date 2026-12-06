// PNGs are already compressed. Store them unchanged in a ZIP32 archive.
// This function is also embedded in the report page, so keep its dependencies inside it.
export function createReportArchive(entries) {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 8) {
    throw new RangeError("The archive must contain between 1 and 8 report pages");
  }

  const zip32Limit = 0xffffffff;
  const encoder = new TextEncoder();
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < crcTable.length; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    crcTable[i] = crc;
  }

  const files = [];
  const directory = [];
  const names = new Set();
  let directoryOffset = 0;
  let directorySize = 0;

  for (const { name, bytes } of entries) {
    if (typeof name !== "string" || !name.trim() || name === "." || name === ".." ||
        /[/\\\0]/.test(name) || names.has(name)) {
      throw new TypeError("Invalid or duplicate report filename");
    }
    const filename = encoder.encode(name);
    if (filename.length > 0xffff || !(bytes instanceof Uint8Array)) {
      throw new TypeError("Invalid report entry");
    }
    names.add(name);

    const header = new Uint8Array(30 + filename.length);
    const record = new Uint8Array(46 + filename.length);
    if (directoryOffset + header.length + bytes.length + directorySize + record.length + 22 >= zip32Limit) {
      throw new RangeError("The report archive exceeds the ZIP32 size limit");
    }

    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 0xff];
    }
    crc = (crc ^ 0xffffffff) >>> 0;

    const local = new DataView(header.buffer);
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);      // ZIP version 2.0
    local.setUint16(6, 0x0800, true);  // UTF-8 filenames
    local.setUint16(12, 0x0021, true); // DOS date, January 1, 1980
    local.setUint32(14, crc, true);
    local.setUint32(18, bytes.length, true);
    local.setUint32(22, bytes.length, true);
    local.setUint16(26, filename.length, true);
    header.set(filename, 30);

    const central = new DataView(record.buffer);
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    record.set(header.subarray(4, 30), 6); // Shared fields, version needed through extra-field size
    central.setUint32(42, directoryOffset, true);
    record.set(filename, 46);

    files.push(header, bytes);
    directory.push(record);
    directoryOffset += header.length + bytes.length;
    directorySize += record.length;
  }

  const end = new Uint8Array(22);
  const endRecord = new DataView(end.buffer);
  endRecord.setUint32(0, 0x06054b50, true);
  endRecord.setUint16(8, entries.length, true);
  endRecord.setUint16(10, entries.length, true);
  endRecord.setUint32(12, directorySize, true);
  endRecord.setUint32(16, directoryOffset, true);
  return new Blob([...files, ...directory, end], { type: "application/zip" });
}
