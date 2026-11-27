import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sparseSplits, unsparse } from "../core/sparse";
import { makeImage, memSource, sha256 } from "./helpers";

async function roundTrip(img: Uint8Array, max: number) {
  const out = new Uint8Array(Math.ceil(img.length / 4096) * 4096);
  const splits: number[] = [];
  let covered = 0;
  for await (const s of sparseSplits(memSource(img, 7777).stream(0, img.length), img.length, max)) {
    expect(s.payload.length).toBeLessThanOrEqual(max);
    splits.push(s.payload.length);
    covered += s.imageBytes;
    unsparse(s.payload.slice(), out);
  }
  expect(covered).toBe(img.length);
  expect(sha256(out.subarray(0, img.length))).toBe(sha256(img));
  return splits;
}

describe("sparse writer", () => {
  it("round-trips with many splits", async () => {
    const img = makeImage("system", 3 * 1024 * 1024, 1);
    const splits = await roundTrip(img, 300 * 1024);
    expect(splits.length).toBeGreaterThan(5);
  });

  it("round-trips a size that is not a multiple of 4096", async () => {
    await roundTrip(makeImage("odm", 1_000_001, 2), 128 * 1024);
  });

  it("packs an all-zero image into one tiny split", async () => {
    const splits = await roundTrip(new Uint8Array(8 * 1024 * 1024), 64 * 1024);
    expect(splits).toEqual([28 + 16]);
  });

  it("produces splits that AOSP simg2img accepts", async () => {
    const tool = process.env.SIMG2IMG;
    if (!tool || !existsSync(tool)) return;
    const img = makeImage("vendor", 2 * 1024 * 1024, 3);
    const dir = mkdtempSync(join(tmpdir(), "sparse-"));
    let n = 0;
    let at = 0;
    for await (const s of sparseSplits(memSource(img).stream(0, img.length), img.length, 256 * 1024)) {
      const f = join(dir, `p${n}.simg`);
      writeFileSync(f, s.payload);
      execFileSync(tool, [f, join(dir, `p${n}.raw`)]);
      const raw = readFileSync(join(dir, `p${n}.raw`));
      expect(raw.length).toBe(img.length);
      // each split carries exactly its own range, the rest is DONT_CARE
      expect(sha256(raw.subarray(at, at + s.imageBytes))).toBe(sha256(img.subarray(at, at + s.imageBytes)));
      at += s.imageBytes;
      n++;
    }
    expect(n).toBeGreaterThan(3);
    expect(at).toBe(img.length);
  });
});
