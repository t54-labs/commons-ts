import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import sharp from "sharp";

interface Mp4Box {
  type: string;
  payloadStart: number;
  end: number;
  children: Mp4Box[];
}

const containerTypes = new Set(["dinf", "edts", "mdia", "minf", "moov", "stbl", "trak"]);

function parseBoxes(data: Buffer, start: number, end: number): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = data.readUInt32BE(offset);
    const type = data.subarray(offset + 4, offset + 8).toString("ascii");
    let headerSize = 8;
    if (size === 1) {
      assert.ok(offset + 16 <= end, `${type} extended-size header is truncated`);
      const extendedSize = data.readBigUInt64BE(offset + 8);
      assert.ok(extendedSize <= BigInt(Number.MAX_SAFE_INTEGER), `${type} is too large`);
      size = Number(extendedSize);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    assert.ok(size >= headerSize, `${type} has an invalid size`);
    const boxEnd = offset + size;
    assert.ok(boxEnd <= end, `${type} extends beyond its parent`);
    const payloadStart = offset + headerSize;
    const children = containerTypes.has(type) ? parseBoxes(data, payloadStart, boxEnd) : [];
    boxes.push({type, payloadStart, end: boxEnd, children});
    offset = boxEnd;
  }
  assert.equal(offset, end, "MP4 box structure has trailing bytes");
  return boxes;
}

function findBox(box: Mp4Box, type: string): Mp4Box | undefined {
  if (box.type === type) return box;
  for (const child of box.children) {
    const result = findBox(child, type);
    if (result) return result;
  }
  return undefined;
}

export async function verifyStill(outputPath: string, scene: string): Promise<void> {
  const data = readFileSync(outputPath);
  assert.ok(data.byteLength > 100_000, `${scene} frame is unexpectedly small`);

  const image = sharp(data);
  const [metadata, statistics] = await Promise.all([image.metadata(), image.stats()]);
  assert.equal(metadata.format, "png", `${scene} frame format`);
  assert.equal(metadata.width, 1920, `${scene} frame width`);
  assert.equal(metadata.height, 1080, `${scene} frame height`);
  assert.ok(statistics.entropy > 0.5, `${scene} frame entropy is too low: ${statistics.entropy}`);
  assert.ok(
    statistics.channels.some((channel) => channel.stdev > 20),
    `${scene} frame does not contain enough visual variation`,
  );
}

export function verifyMp4(outputPath: string): void {
  const data = readFileSync(outputPath);
  assert.ok(data.byteLength > 100_000, "encoded smoke video is unexpectedly small");
  const boxes = parseBoxes(data, 0, data.byteLength);
  assert.equal(boxes[0]?.type, "ftyp", "encoded smoke video is not an MP4 container");
  const moov = boxes.find((box) => box.type === "moov");
  assert.ok(moov, "encoded smoke video has no moov box");

  const tracks = moov.children
    .filter((box) => box.type === "trak")
    .map((track) => {
      const handler = findBox(track, "hdlr");
      const sampleTable = findBox(track, "stsz");
      assert.ok(handler && handler.payloadStart + 12 <= handler.end, "track handler is missing");
      assert.ok(
        sampleTable && sampleTable.payloadStart + 12 <= sampleTable.end,
        "track sample table is missing",
      );
      return {
        handler: data.subarray(handler.payloadStart + 8, handler.payloadStart + 12).toString("ascii"),
        sampleCount: data.readUInt32BE(sampleTable.payloadStart + 8),
      };
    });

  assert.ok(
    tracks.some((track) => track.handler === "vide" && track.sampleCount > 0),
    "encoded smoke video has no populated video track",
  );
  assert.ok(
    tracks.some((track) => track.handler === "soun" && track.sampleCount > 0),
    "encoded smoke video has no populated audio track",
  );
}
