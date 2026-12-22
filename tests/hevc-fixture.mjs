// Synthetic parameter sets for container/transport tests only. Include
// emulation prevention and an optional sub-layer, without any phone pixels.
export function hevcFixture({ width = 1072, height = 2400, main10 = false } = {}) {
  const vps = [0x40, 1, 0x0c, 1]
  const pps = [0x44, 1, 0xc0]
  const ue = (n) => {
    const bits = (n + 1).toString(2)
    return '0'.repeat(bits.length - 1) + bits
  }
  const depth = ue(main10 ? 2 : 0)
  const bits = ue(0) + ue(1) + ue(width) + ue(height) + '0' + depth + depth + '1'
  const tail = bits.match(/.{1,8}/g).map((b) => parseInt(b.padEnd(8, '0'), 2))
  const profile = [main10 ? 0x22 : 1, 0x60, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 153]
  const rbsp = [main10 ? 3 : 1, ...profile, ...(main10 ? [0x40, 0, 93] : []), ...tail]
  const sps = [0x42, 1]
  for (const b of rbsp) {
    if (b <= 3 && sps.at(-1) === 0 && sps.at(-2) === 0) sps.push(3)
    sps.push(b)
  }
  const csd = Uint8Array.of(0, 0, 0, 1, ...vps, 0, 0, 1, ...sps, 0, 0, 0, 1, ...pps)
  const frame = Uint8Array.of(0, 0, 1, 0x26, 1, 0x80)
  return { csd, frame, profile, vps, sps, pps }
}
