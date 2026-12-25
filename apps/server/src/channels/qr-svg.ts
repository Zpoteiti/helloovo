/**
 * Pure TypeScript QR code encoder + SVG renderer (byte mode, ECC level L).
 *
 * No external dependency and no DOM/Node-specific APIs beyond TextEncoder so it
 * can run in the server or in tests. Supports versions 1..15 (up to 523 bytes),
 * which comfortably covers WeChat iLink login URLs.
 */

interface BlockSpec {
  count: number;
  total: number;
  data: number;
}

interface VersionSpec {
  version: number;
  ecPerBlock: number;
  blocks: BlockSpec[];
  align: number[];
}

const VERSION_SPECS: VersionSpec[] = [
  { version: 1, ecPerBlock: 7, blocks: [{ count: 1, total: 26, data: 19 }], align: [] },
  { version: 2, ecPerBlock: 10, blocks: [{ count: 1, total: 44, data: 34 }], align: [6, 18] },
  { version: 3, ecPerBlock: 15, blocks: [{ count: 1, total: 70, data: 55 }], align: [6, 22] },
  { version: 4, ecPerBlock: 20, blocks: [{ count: 1, total: 100, data: 80 }], align: [6, 26] },
  { version: 5, ecPerBlock: 26, blocks: [{ count: 1, total: 134, data: 108 }], align: [6, 30] },
  { version: 6, ecPerBlock: 18, blocks: [{ count: 2, total: 86, data: 68 }], align: [6, 34] },
  { version: 7, ecPerBlock: 20, blocks: [{ count: 2, total: 98, data: 78 }], align: [6, 22, 38] },
  { version: 8, ecPerBlock: 24, blocks: [{ count: 2, total: 121, data: 97 }], align: [6, 24, 42] },
  { version: 9, ecPerBlock: 30, blocks: [{ count: 2, total: 146, data: 116 }], align: [6, 26, 46] },
  {
    version: 10,
    ecPerBlock: 18,
    blocks: [
      { count: 2, total: 86, data: 68 },
      { count: 2, total: 87, data: 69 },
    ],
    align: [6, 28, 50],
  },
  { version: 11, ecPerBlock: 20, blocks: [{ count: 4, total: 101, data: 81 }], align: [6, 30, 54] },
  {
    version: 12,
    ecPerBlock: 24,
    blocks: [
      { count: 2, total: 116, data: 92 },
      { count: 2, total: 117, data: 93 },
    ],
    align: [6, 32, 58],
  },
  { version: 13, ecPerBlock: 26, blocks: [{ count: 4, total: 133, data: 107 }], align: [6, 34, 62] },
  {
    version: 14,
    ecPerBlock: 30,
    blocks: [
      { count: 3, total: 145, data: 115 },
      { count: 1, total: 146, data: 116 },
    ],
    align: [6, 26, 46, 66],
  },
  {
    version: 15,
    ecPerBlock: 22,
    blocks: [
      { count: 5, total: 109, data: 87 },
      { count: 1, total: 110, data: 88 },
    ],
    align: [6, 26, 48, 70],
  },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGenerator(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array<number>(poly.length + 1).fill(0);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = (next[j] ?? 0) ^ poly[j]!;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: number[], ecLength: number): number[] {
  const gen = rsGenerator(ecLength);
  const rem = new Array<number>(ecLength).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.shift();
    rem.push(0);
    for (let i = 0; i < ecLength; i += 1) {
      rem[i] = rem[i]! ^ gfMul(gen[i + 1]!, factor);
    }
  }
  return rem;
}

class BitBuffer {
  private bits: number[] = [];

  get length(): number {
    return this.bits.length;
  }

  append(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i -= 1) {
      this.bits.push((value >>> i) & 1);
    }
  }

  appendBytes(bytes: Uint8Array): void {
    for (const byte of bytes) this.append(byte, 8);
  }

  toCodewords(totalDataBytes: number): number[] {
    const capacityBits = totalDataBytes * 8;
    const terminator = Math.min(4, Math.max(0, capacityBits - this.bits.length));
    for (let i = 0; i < terminator; i += 1) this.bits.push(0);
    while (this.bits.length % 8 !== 0) this.bits.push(0);
    const bytes: number[] = [];
    for (let i = 0; i < this.bits.length; i += 8) {
      let value = 0;
      for (let j = 0; j < 8; j += 1) {
        value = (value << 1) | (this.bits[i + j] ?? 0);
      }
      bytes.push(value);
    }
    let pad = true;
    while (bytes.length < totalDataBytes) {
      bytes.push(pad ? 0xec : 0x11);
      pad = !pad;
    }
    return bytes.slice(0, totalDataBytes);
  }
}

function dataCapacityBytes(spec: VersionSpec): number {
  return spec.blocks.reduce((sum, block) => sum + block.count * block.data, 0);
}

function selectVersion(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= dataCapacityBytes(spec) * 8) return spec;
  }
  throw new Error(
    `QR content is too long (${byteLength} bytes; max supported 523 bytes)`,
  );
}

function buildCodewords(spec: VersionSpec, bytes: Uint8Array): number[] {
  const countBits = spec.version <= 9 ? 8 : 16;
  const buf = new BitBuffer();
  buf.append(0b0100, 4);
  buf.append(bytes.length, countBits);
  buf.appendBytes(bytes);
  const data = buf.toCodewords(dataCapacityBytes(spec));

  const blocks: Array<{ data: number[]; ec: number[] }> = [];
  let offset = 0;
  for (const group of spec.blocks) {
    for (let i = 0; i < group.count; i += 1) {
      const chunk = data.slice(offset, offset + group.data);
      offset += group.data;
      blocks.push({ data: chunk, ec: rsRemainder(chunk, spec.ecPerBlock) });
    }
  }

  const out: number[] = [];
  const maxDataLen = Math.max(...blocks.map((block) => block.data.length));
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of blocks) {
      if (i < block.data.length) out.push(block.data[i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of blocks) out.push(block.ec[i]!);
  }
  return out;
}

function bchRemainder(value: number, poly: number): number {
  const degree = Math.floor(Math.log2(poly));
  let remainder = value;
  while (Math.floor(Math.log2(remainder)) >= degree) {
    remainder ^= poly << (Math.floor(Math.log2(remainder)) - degree);
  }
  return remainder;
}

function formatBits(mask: number): number {
  // ECC level L = 01
  const data = (0b01 << 3) | mask;
  const rem = bchRemainder(data << 10, 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version: number): number {
  const rem = bchRemainder(version << 12, 0x1f25);
  return (version << 12) | rem;
}

function getBit(value: number, index: number): boolean {
  return ((value >>> index) & 1) !== 0;
}

function maskApplies(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

interface Matrix {
  size: number;
  modules: Uint8Array; // 1 dark, 0 light
  isFunction: Uint8Array;
}

function createMatrix(size: number): Matrix {
  return {
    size,
    modules: new Uint8Array(size * size),
    isFunction: new Uint8Array(size * size),
  };
}

function idx(matrix: Matrix, row: number, col: number): number {
  return row * matrix.size + col;
}

function setFunction(
  matrix: Matrix,
  row: number,
  col: number,
  dark: boolean,
): void {
  if (row < 0 || col < 0 || row >= matrix.size || col >= matrix.size) return;
  const i = idx(matrix, row, col);
  matrix.modules[i] = dark ? 1 : 0;
  matrix.isFunction[i] = 1;
}

function drawFinder(matrix: Matrix, top: number, left: number): void {
  for (let r = -1; r <= 7; r += 1) {
    for (let c = -1; c <= 7; c += 1) {
      const row = top + r;
      const col = left + c;
      if (row < 0 || col < 0 || row >= matrix.size || col >= matrix.size) continue;
      const inFinder = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      const dark =
        inFinder &&
        (r === 0 ||
          r === 6 ||
          c === 0 ||
          c === 6 ||
          (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      setFunction(matrix, row, col, dark);
    }
  }
}

function drawAlignment(matrix: Matrix, centerRow: number, centerCol: number): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dark =
        Math.abs(dr) === 2 ||
        Math.abs(dc) === 2 ||
        (dr === 0 && dc === 0);
      setFunction(matrix, centerRow + dr, centerCol + dc, dark);
    }
  }
}

function drawFunctionPatterns(matrix: Matrix, spec: VersionSpec): void {
  const { size } = matrix;
  drawFinder(matrix, 0, 0);
  drawFinder(matrix, 0, size - 7);
  drawFinder(matrix, size - 7, 0);

  for (let i = 8; i <= size - 9; i += 1) {
    setFunction(matrix, 6, i, i % 2 === 0);
    setFunction(matrix, i, 6, i % 2 === 0);
  }

  const positions = spec.align;
  for (let i = 0; i < positions.length; i += 1) {
    for (let j = 0; j < positions.length; j += 1) {
      const r = positions[i]!;
      const c = positions[j]!;
      if (
        (r === 6 && c === 6) ||
        (r === 6 && c === size - 7) ||
        (r === size - 7 && c === 6)
      ) {
        continue;
      }
      drawAlignment(matrix, r, c);
    }
  }

  // Reserve format information cells.
  for (let i = 0; i <= 8; i += 1) {
    if (!matrix.isFunction[idx(matrix, 8, i)]) setFunction(matrix, 8, i, false);
    if (!matrix.isFunction[idx(matrix, i, 8)]) setFunction(matrix, i, 8, false);
  }
  for (let i = 0; i < 8; i += 1) {
    setFunction(matrix, 8, size - 1 - i, false);
    setFunction(matrix, size - 1 - i, 8, false);
  }
  setFunction(matrix, size - 8, 8, true);

  if (spec.version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(matrix, b, a, false);
      setFunction(matrix, a, b, false);
    }
  }
}

function drawFormatInfo(matrix: Matrix, mask: number): void {
  const { size } = matrix;
  const bits = formatBits(mask);
  for (let i = 0; i <= 5; i += 1) {
    setFunction(matrix, i, 8, getBit(bits, i));
  }
  setFunction(matrix, 7, 8, getBit(bits, 6));
  setFunction(matrix, 8, 8, getBit(bits, 7));
  setFunction(matrix, 8, 7, getBit(bits, 8));
  for (let i = 9; i < 15; i += 1) {
    setFunction(matrix, 8, 14 - i, getBit(bits, i));
  }
  for (let i = 0; i < 8; i += 1) {
    setFunction(matrix, 8, size - 1 - i, getBit(bits, i));
  }
  for (let i = 8; i < 15; i += 1) {
    setFunction(matrix, size - 15 + i, 8, getBit(bits, i));
  }
  setFunction(matrix, size - 8, 8, true);
}

function drawVersionInfo(matrix: Matrix, version: number): void {
  if (version < 7) return;
  const bits = versionBits(version);
  const { size } = matrix;
  for (let i = 0; i < 18; i += 1) {
    const bit = getBit(bits, i);
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunction(matrix, b, a, bit);
    setFunction(matrix, a, b, bit);
  }
}

function placeData(matrix: Matrix, codewords: number[]): void {
  const { size } = matrix;
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const col = right - j;
        const upward = ((right + 1) & 2) === 0;
        const row = upward ? size - 1 - vert : vert;
        const cell = idx(matrix, row, col);
        if (matrix.isFunction[cell]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          const byte = codewords[bitIndex >> 3] ?? 0;
          dark = ((byte >> (7 - (bitIndex & 7))) & 1) !== 0;
        }
        matrix.modules[cell] = dark ? 1 : 0;
        bitIndex += 1;
      }
    }
  }
}

function applyMask(matrix: Matrix, mask: number): Matrix {
  const out = createMatrix(matrix.size);
  out.modules.set(matrix.modules);
  out.isFunction.set(matrix.isFunction);
  for (let row = 0; row < out.size; row += 1) {
    for (let col = 0; col < out.size; col += 1) {
      const cell = idx(out, row, col);
      if (out.isFunction[cell]) continue;
      if (maskApplies(mask, row, col)) {
        out.modules[cell] = out.modules[cell] ? 0 : 1;
      }
    }
  }
  return out;
}

function penaltyScore(matrix: Matrix): number {
  const { size, modules } = matrix;
  let score = 0;

  // Rule 1: runs of 5+ same-color modules.
  for (let row = 0; row < size; row += 1) {
    let runColor = -1;
    let runLen = 0;
    for (let col = 0; col < size; col += 1) {
      const value = modules[idx(matrix, row, col)]!;
      if (value === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = value;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let col = 0; col < size; col += 1) {
    let runColor = -1;
    let runLen = 0;
    for (let row = 0; row < size; row += 1) {
      const value = modules[idx(matrix, row, col)]!;
      if (value === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = value;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 same-color blocks.
  for (let row = 0; row < size - 1; row += 1) {
    for (let col = 0; col < size - 1; col += 1) {
      const a = modules[idx(matrix, row, col)]!;
      const b = modules[idx(matrix, row, col + 1)]!;
      const c = modules[idx(matrix, row + 1, col)]!;
      const d = modules[idx(matrix, row + 1, col + 1)]!;
      if (a === b && a === c && a === d) score += 3;
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns.
  const pattern = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const reversePattern = [...pattern].reverse();
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col <= size - 11; col += 1) {
      let forward = true;
      let backward = true;
      for (let k = 0; k < 11; k += 1) {
        const value = modules[idx(matrix, row, col + k)]!;
        if (value !== pattern[k]) forward = false;
        if (value !== reversePattern[k]) backward = false;
      }
      if (forward) score += 40;
      if (backward) score += 40;
    }
  }
  for (let col = 0; col < size; col += 1) {
    for (let row = 0; row <= size - 11; row += 1) {
      let forward = true;
      let backward = true;
      for (let k = 0; k < 11; k += 1) {
        const value = modules[idx(matrix, row + k, col)]!;
        if (value !== pattern[k]) forward = false;
        if (value !== reversePattern[k]) backward = false;
      }
      if (forward) score += 40;
      if (backward) score += 40;
    }
  }

  // Rule 4: dark/light balance.
  let dark = 0;
  for (let i = 0; i < modules.length; i += 1) dark += modules[i]!;
  const total = size * size;
  score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  return score;
}

function buildMatrix(content: string): { size: number; dark: boolean[][] } {
  const bytes = new TextEncoder().encode(content);
  const spec = selectVersion(bytes.length);
  const codewords = buildCodewords(spec, bytes);
  const size = 17 + spec.version * 4;

  const base = createMatrix(size);
  drawFunctionPatterns(base, spec);
  placeData(base, codewords);
  drawVersionInfo(base, spec.version);

  let best: Matrix | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = applyMask(base, mask);
    drawFormatInfo(candidate, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  const chosen = best!;
  const dark: boolean[][] = [];
  for (let row = 0; row < size; row += 1) {
    const line: boolean[] = [];
    for (let col = 0; col < size; col += 1) {
      line.push(chosen.modules[idx(chosen, row, col)] === 1);
    }
    dark.push(line);
  }
  return { size, dark };
}

export function renderQrSvg(content: string, options: { border?: number } = {}): string {
  if (!content) throw new Error("QR content is required");
  const border = Math.max(0, Math.floor(options.border ?? 4));
  const { size, dark } = buildMatrix(content);
  const viewSize = size + border * 2;
  const pathParts: string[] = [];
  for (let row = 0; row < size; row += 1) {
    let col = 0;
    while (col < size) {
      if (!dark[row]![col]) {
        col += 1;
        continue;
      }
      let run = 1;
      while (col + run < size && dark[row]![col + run]) run += 1;
      pathParts.push(`M${col + border} ${row + border}h${run}v1h-${run}z`);
      col += run;
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges">`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
    `<path d="${pathParts.join("")}" fill="#111111"/>`,
    `</svg>`,
  ].join("");
}

export function renderQrDataUri(content: string, options: { border?: number } = {}): string {
  if (content.startsWith("data:image/")) return content;
  const svg = renderQrSvg(content, options);
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}
