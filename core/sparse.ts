// Android sparse image writer for raw images that do not fit into one
// fastboot download. Mirrors what AOSP fastboot does with libsparse: blocks
// that hold one repeated 32-bit value become FILL chunks, everything else
// RAW, and every split covers the whole image (DONT_CARE before and after
// its own range), so each split can be flashed on its own.
//
// Memory: one buffer of `maxPayload` bytes, reused for every split.

export const BLOCK = 4096;
const FILE_HEADER = 28;
const CHUNK_HEADER = 12;

const SPARSE_MAGIC = 0xed26ff3a;
const CHUNK_RAW = 0xcac1;
const CHUNK_FILL = 0xcac2;
const CHUNK_DONT_CARE = 0xcac3;

export interface SparseSplit {
  /** The sparse file to send with download:. Valid until the next split is requested. */
  payload: Uint8Array;
  /** Image bytes (uncompressed, unsparsed) this split covers. */
  imageBytes: number;
  index: number;
}

export function isSparse(head: Uint8Array): boolean {
  if (head.length < 4) return false;
  return new DataView(head.buffer, head.byteOffset, 4).getUint32(0, true) === SPARSE_MAGIC;
}

/** Reads a byte stream in exact 4 KiB blocks (the last one zero-padded). */
async function* blocks(stream: ReadableStream<Uint8Array>, total: number): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  const block = new Uint8Array(BLOCK);
  let fill = 0;
  let seen = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      let off = 0;
      seen += value.length;
      if (seen > total) throw new Error("image stream is longer than its declared size");
      while (off < value.length) {
        if (fill === 0 && value.length - off >= BLOCK) {
          // fast path: a whole block straight from the chunk
          yield value.subarray(off, off + BLOCK);
          off += BLOCK;
          continue;
        }
        const n = Math.min(BLOCK - fill, value.length - off);
        block.set(value.subarray(off, off + n), fill);
        fill += n;
        off += n;
        if (fill === BLOCK) {
          yield block;
          fill = 0;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (seen !== total) throw new Error(`image stream ended at ${seen} of ${total} bytes`);
  if (fill > 0) {
    block.fill(0, fill);
    yield block;
  }
}

function fillValue(b: Uint8Array): number | null {
  const v = new DataView(b.buffer, b.byteOffset, BLOCK);
  const first = v.getUint32(0, true);
  for (let i = 4; i < BLOCK; i += 4) if (v.getUint32(i, true) !== first) return null;
  return first;
}

/**
 * Splits a raw image stream into sparse files of at most maxPayload bytes.
 * The consumer must finish with each split before asking for the next one.
 */
export async function* sparseSplits(
  stream: ReadableStream<Uint8Array>,
  imageSize: number,
  maxPayload: number,
): AsyncGenerator<SparseSplit> {
  const totalBlocks = Math.ceil(imageSize / BLOCK);
  // header + leading skip + one raw chunk with at least one block + trailing skip
  if (maxPayload < FILE_HEADER + 3 * CHUNK_HEADER + BLOCK) throw new Error("max-download-size is too small");
  if (totalBlocks > 0xffffffff) throw new Error("image too large");

  const buf = new Uint8Array(maxPayload);
  const view = new DataView(buf.buffer);
  const BODY = FILE_HEADER + CHUNK_HEADER; // chunks always start here

  let splitStart = 0; // first block of this split
  let pos = BODY; // write position
  let chunks = 0;
  let blocksInSplit = 0;
  let cur: { type: number; at: number; blocks: number; fill: number } | null = null;
  let index = 0;

  const closeChunk = () => {
    if (!cur) return;
    const size = cur.type === CHUNK_RAW ? CHUNK_HEADER + cur.blocks * BLOCK : CHUNK_HEADER + 4;
    view.setUint16(cur.at, cur.type, true);
    view.setUint16(cur.at + 2, 0, true);
    view.setUint32(cur.at + 4, cur.blocks, true);
    view.setUint32(cur.at + 8, size, true);
    cur = null;
  };

  const writeDontCare = (at: number, nblocks: number) => {
    view.setUint16(at, CHUNK_DONT_CARE, true);
    view.setUint16(at + 2, 0, true);
    view.setUint32(at + 4, nblocks, true);
    view.setUint32(at + 8, CHUNK_HEADER, true);
  };

  const finish = (): SparseSplit => {
    closeChunk();
    let n = chunks;
    const end = splitStart + blocksInSplit;
    if (end < totalBlocks) {
      writeDontCare(pos, totalBlocks - end);
      pos += CHUNK_HEADER;
      n++;
    }
    let headerAt: number;
    if (splitStart > 0) {
      headerAt = 0;
      writeDontCare(FILE_HEADER, splitStart);
      n++;
    } else {
      headerAt = CHUNK_HEADER; // no leading skip: header sits right before the chunks
    }
    view.setUint32(headerAt, SPARSE_MAGIC, true);
    view.setUint16(headerAt + 4, 1, true); // major
    view.setUint16(headerAt + 6, 0, true); // minor
    view.setUint16(headerAt + 8, FILE_HEADER, true);
    view.setUint16(headerAt + 10, CHUNK_HEADER, true);
    view.setUint32(headerAt + 12, BLOCK, true);
    view.setUint32(headerAt + 16, totalBlocks, true);
    view.setUint32(headerAt + 20, n, true);
    view.setUint32(headerAt + 24, 0, true); // no checksum
    const imageBytes = Math.min(blocksInSplit * BLOCK, imageSize - splitStart * BLOCK);
    return { payload: buf.subarray(headerAt, pos), imageBytes, index: index++ };
  };

  const reset = (start: number) => {
    splitStart = start;
    pos = BODY;
    chunks = 0;
    blocksInSplit = 0;
    cur = null;
  };

  let blockNo = 0;
  for await (const b of blocks(stream, imageSize)) {
    const fv = fillValue(b);
    const type = fv === null ? CHUNK_RAW : CHUNK_FILL;
    const extends_ = cur !== null && cur.type === type && (type === CHUNK_RAW || cur.fill === fv);
    const need = extends_ ? (type === CHUNK_RAW ? BLOCK : 0) : type === CHUNK_RAW ? CHUNK_HEADER + BLOCK : CHUNK_HEADER + 4;
    // keep room for a trailing DONT_CARE
    if (pos + need + CHUNK_HEADER > maxPayload && blocksInSplit > 0) {
      yield finish();
      reset(blockNo);
    }
    const c = cur as { type: number; at: number; blocks: number; fill: number } | null;
    if (c && c.type === type && (type === CHUNK_RAW || c.fill === fv)) {
      if (type === CHUNK_RAW) {
        buf.set(b, pos);
        pos += BLOCK;
      }
      c.blocks++;
    } else {
      closeChunk();
      cur = { type, at: pos, blocks: 1, fill: fv ?? 0 };
      chunks++;
      pos += CHUNK_HEADER;
      if (type === CHUNK_RAW) {
        buf.set(b, pos);
        pos += BLOCK;
      } else {
        view.setUint32(pos, fv!, true);
        pos += 4;
      }
    }
    blocksInSplit++;
    blockNo++;
  }
  if (blocksInSplit > 0 || index === 0) yield finish();
}

/** Expands a sparse file into a raw image (for tests and the mock device). */
export function unsparse(sparse: Uint8Array, into?: Uint8Array): Uint8Array {
  const v = new DataView(sparse.buffer, sparse.byteOffset, sparse.byteLength);
  if (v.getUint32(0, true) !== SPARSE_MAGIC) throw new Error("not a sparse image");
  const hdr = v.getUint16(8, true);
  const chdr = v.getUint16(10, true);
  const bs = v.getUint32(12, true);
  const total = v.getUint32(16, true);
  const count = v.getUint32(20, true);
  const out = into ?? new Uint8Array(total * bs);
  let p = hdr;
  let blk = 0;
  for (let i = 0; i < count; i++) {
    const type = v.getUint16(p, true);
    const n = v.getUint32(p + 4, true);
    const size = v.getUint32(p + 8, true);
    const data = p + chdr;
    if (type === CHUNK_RAW) {
      if (size !== chdr + n * bs) throw new Error("bad raw chunk size");
      out.set(sparse.subarray(data, data + n * bs), blk * bs);
    } else if (type === CHUNK_FILL) {
      const fv = v.getUint32(data, true);
      const dv = new DataView(out.buffer, out.byteOffset + blk * bs, n * bs);
      for (let o = 0; o < n * bs; o += 4) dv.setUint32(o, fv, true);
    } else if (type !== CHUNK_DONT_CARE) {
      throw new Error(`unknown chunk type ${type.toString(16)}`);
    }
    blk += n;
    p += size;
  }
  if (blk !== total) throw new Error(`chunks cover ${blk} of ${total} blocks`);
  if (p !== sparse.length) throw new Error("trailing bytes after the last chunk");
  return out;
}
