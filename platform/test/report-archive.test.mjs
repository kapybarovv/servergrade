import assert from "node:assert/strict";
import test from "node:test";
import { createReportArchive } from "../src/report-archive.js";

test("the browser helper writes all eight files without changing bytes", async () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const entries = Array.from({ length: 8 }, (_, position) => ({
    name: `ServerGrade-${position + 1}-замер.png`,
    bytes: encoder.encode("123456789"),
  }));
  // The actual page embeds only this function's source.
  const buildArchive = new Function(`return (${createReportArchive.toString()})`)();
  const archive = buildArchive(entries);
  assert.equal(archive.type, "application/zip");

  const bytes = new Uint8Array(await archive.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const end = bytes.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  assert.equal(view.getUint16(end + 10, true), 8);
  const directoryOffset = view.getUint32(end + 16, true);
  assert.equal(directoryOffset + view.getUint32(end + 12, true), end);

  let local = 0;
  let central = directoryOffset;
  for (const entry of entries) {
    assert.equal(view.getUint32(central, true), 0x02014b50);
    assert.equal(view.getUint16(central + 8, true), 0x0800);
    assert.equal(view.getUint16(central + 10, true), 0);
    assert.equal(view.getUint32(central + 16, true), 0xcbf43926); // CRC-32 of "123456789"
    assert.equal(view.getUint32(central + 20, true), entry.bytes.length);
    assert.equal(view.getUint32(central + 24, true), entry.bytes.length);
    assert.equal(view.getUint32(central + 42, true), local);
    const nameLength = view.getUint16(central + 28, true);
    assert.equal(decoder.decode(bytes.subarray(central + 46, central + 46 + nameLength)), entry.name);
    assert.equal(view.getUint32(local, true), 0x04034b50);
    assert.deepEqual(bytes.subarray(local + 4, local + 30), bytes.subarray(central + 6, central + 32));
    assert.equal(decoder.decode(bytes.subarray(local + 30, local + 30 + nameLength)), entry.name);
    const dataStart = local + 30 + nameLength;
    assert.deepEqual(bytes.subarray(dataStart, dataStart + entry.bytes.length), entry.bytes);
    local = dataStart + entry.bytes.length;
    central += 46 + nameLength;
  }
  assert.equal(local, directoryOffset);
  assert.equal(central, end);
});

test("the archive rejects unsafe paths, duplicate names and excessive pages", () => {
  const page = { name: "test.png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) };
  assert.throws(() => createReportArchive([]), RangeError);
  assert.throws(() => createReportArchive(Array.from({ length: 9 }, () => page)), RangeError);
  assert.throws(() => createReportArchive([page, page]), TypeError);
  for (const name of ["", "..", "../test.png", "sub\\test.png", "test\0.png"]) {
    assert.throws(() => createReportArchive([{ ...page, name }]), TypeError);
  }
});
