// Finds the largest embedded JPEG preview inside a RAW file, plus its orientation
// and capture time, so only that JPEG (a few MB) goes to the window, not the whole RAW.
function parseJpeg(b, s) {
  if (b[s] !== 0xff || b[s + 1] !== 0xd8) return null;
  let i = s + 2, w = 0, h = 0;
  const n = b.length;
  while (i < n - 1) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m === 0xd9) return w ? { s, e: i + 2, w, h, area: w * h } : null;
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
    if (i + 3 >= n) return null;
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2) return null;
    if (m === 0xc0 || m === 0xc1 || m === 0xc2) { h = (b[i + 5] << 8) | b[i + 6]; w = (b[i + 7] << 8) | b[i + 8]; }
    else if (m >= 0xc3 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return null;
    if (m === 0xda) {
      i += 2 + len;
      // jump to the next marker with the native search
      for (;;) {
        const k = b.indexOf(0xff, i);
        if (k < 0 || k >= n - 1) return null;
        const x = b[k + 1];
        if (x === 0 || (x >= 0xd0 && x <= 0xd7)) { i = k + 2; continue; }
        if (x === 0xff) { i = k + 1; continue; }
        i = k; break;
      }
      continue;
    }
    i += 2 + len;
  }
  return null;
}
const SOI = Buffer.from([0xff, 0xd8, 0xff]);
function bestJpeg(b) {
  let best = null, i = 0;
  for (;;) {
    const k = b.indexOf(SOI, i);
    if (k < 0) break;
    const r = parseJpeg(b, k);
    if (r) {
      if (!best || r.area > best.area || (r.area === best.area && r.e - r.s > best.e - best.s)) best = r;
      i = r.e;
    } else i = k + 1;
  }
  return best;
}
function tiffOrientAt(b, o) {
  if (o + 8 > b.length) return 0;
  const le = b[o] === 0x49 && b[o + 1] === 0x49, be = b[o] === 0x4d && b[o + 1] === 0x4d;
  if (!le && !be) return 0;
  const u16 = (k) => (le ? b[k] | (b[k + 1] << 8) : (b[k] << 8) | b[k + 1]);
  const u32 = (k) => (le ? (b[k] | (b[k + 1] << 8) | (b[k + 2] << 16) | (b[k + 3] << 24)) >>> 0 : ((b[k] << 24) | (b[k + 1] << 16) | (b[k + 2] << 8) | b[k + 3]) >>> 0);
  const ifd = o + u32(o + 4);
  if (ifd + 2 > b.length) return 0;
  const cnt = u16(ifd);
  if (cnt > 600) return 0;
  for (let k = 0; k < cnt; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > b.length) break;
    if (u16(e) === 0x0112) { const v = u16(e + 8); return v >= 1 && v <= 8 ? v : 0; }
  }
  return 0;
}
function tiffOrient(b) {
  let r = tiffOrientAt(b, 0);
  if (r) return r;
  const lim = Math.min(b.length - 4, 1 << 20);
  for (let i = 0; i < lim; i++) {
    if ((b[i] === 0x49 && b[i + 1] === 0x49 && b[i + 2] === 0x2a && b[i + 3] === 0) || (b[i] === 0x4d && b[i + 1] === 0x4d && b[i + 2] === 0 && b[i + 3] === 0x2a)) {
      r = tiffOrientAt(b, i);
      if (r) return r;
    }
  }
  return 1;
}
function jpegHasOrient(b) {
  let i = 2;
  while (i < b.length - 10 && b[i] === 0xff) {
    const m = b[i + 1];
    if (m === 0xda) break;
    const len = (b[i + 2] << 8) | b[i + 3];
    if (m === 0xe1 && b[i + 4] === 0x45 && b[i + 5] === 0x78 && b[i + 6] === 0x69 && b[i + 7] === 0x66) return tiffOrientAt(b, i + 10) > 0;
    i += 2 + len;
  }
  return false;
}
function extract(buf) {
  let time = 0;
  const head = buf.subarray(0, Math.min(buf.length, 1 << 19)).toString('latin1');
  const m = head.match(/((?:19|20)\d\d):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/);
  if (m) time = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() || 0;
  const j = bestJpeg(buf);
  if (!j) return null;
  const jpeg = buf.subarray(j.s, j.e);
  const rot = jpegHasOrient(jpeg) ? 1 : tiffOrient(buf);
  return { jpeg: new Uint8Array(jpeg), rot, time, w: j.w };
}
module.exports = { extract, parseJpeg, bestJpeg };
