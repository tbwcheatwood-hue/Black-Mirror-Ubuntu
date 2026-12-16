'use strict';

/** Minimal valid-looking host executable header for staged-binary tests. */
function fakeExecutable(opts = {}) {
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  if (platform === 'win32') {
    const buf = Buffer.alloc(160);
    buf.write('MZ', 0, 'ascii');
    buf.writeUInt32LE(0x40, 0x3c);
    buf.write('PE\0\0', 0x40, 'ascii');
    const machine = arch === 'arm64' ? 0xaa64 : arch === 'ia32' ? 0x014c : 0x8664;
    buf.writeUInt16LE(machine, 0x44);
    const optMagic = (arch === 'x64' || arch === 'arm64') ? 0x20b : 0x10b;
    buf.writeUInt16LE(optMagic, 0x40 + 24);
    return buf;
  }
  const buf = Buffer.alloc(64);
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
  const is32 = arch === 'ia32' || arch === 'arm';
  buf[4] = is32 ? 1 : 2; // ELFCLASS32 / ELFCLASS64
  buf[5] = 1; // little endian
  const machine = arch === 'arm64' ? 0xb7 : arch === 'ia32' ? 0x03 : arch === 'arm' ? 0x28 : 0x3e;
  buf.writeUInt16LE(machine, 18);
  return buf;
}

module.exports = { fakeExecutable };
