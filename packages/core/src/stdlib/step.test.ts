/**
 * importStep against real OCCT.
 *
 * The fixture is a 40 x 30 x 10 mm block that ShapeItUp exported itself — the
 * MCP engine ran
 *
 *   export default function main() {
 *     return { shape: drawRectangle(40, 30).sketchOnPlane("XY").extrude(10), name: "block" };
 *   }
 *
 * and `export_shape` wrote the STEP. Volumes are checked against that, not
 * snapshotted: the failures worth catching are an import that silently comes
 * back empty, or a shape that loads but won't take a boolean.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { loadOCCTForTest } from "../testing/occt.js";

const FIXTURE = new URL("../testing/fixtures/block-40x30x10.step", import.meta.url);
const BLOCK_VOLUME = 40 * 30 * 10;

let oc: any;
let rc: typeof import("replicad");
let importStep: typeof import("./step.js").importStep;
let writeStep: typeof import("../step-writer.js").writeStep;
let shapeitupStdlib: typeof import("./index.js").shapeitupStdlib;
let fixture: Uint8Array;

beforeAll(async () => {
  oc = await loadOCCTForTest();
  rc = await import("replicad");
  rc.setOC(oc);
  ({ importStep } = await import("./step.js"));
  ({ writeStep } = await import("../step-writer.js"));
  ({ shapeitupStdlib } = await import("./index.js"));
  fixture = new Uint8Array(readFileSync(FIXTURE));
}, 120_000);

const vol = (s: any) => rc.measureVolume(s);

describe("importStep", () => {
  it("is on the runtime stdlib object scripts destructure from", () => {
    expect(shapeitupStdlib.importStep).toBe(importStep);
  });

  it("returns the file's solid, synchronously", () => {
    const shape = importStep(fixture) as any;
    expect(shape instanceof Promise).toBe(false);
    expect(shape.constructor.name).toBe("Solid");
    expect(vol(shape)).toBeCloseTo(BLOCK_VOLUME, 1);
    const bb = shape.boundingBox;
    expect(bb.width).toBeCloseTo(40, 3);
    expect(bb.height).toBeCloseTo(30, 3);
    expect(bb.depth).toBeCloseTo(10, 3);
  });

  it("gives a shape that takes a boolean cut", () => {
    const hole = rc.makeCylinder(5, 20, [0, 0, -5]);
    const cut = (importStep(fixture) as any).cut(hole);
    expect(vol(cut)).toBeCloseTo(BLOCK_VOLUME - Math.PI * 25 * 10, 1);
  });

  it("accepts an ArrayBuffer and the STEP text itself", () => {
    const buffer = new ArrayBuffer(fixture.byteLength);
    new Uint8Array(buffer).set(fixture);
    expect(vol(importStep(buffer))).toBeCloseTo(BLOCK_VOLUME, 1);
    expect(vol(importStep(new TextDecoder().decode(fixture)))).toBeCloseTo(BLOCK_VOLUME, 1);
  });

  it("round-trips a multi-body export as a compound", () => {
    const a = rc.drawRectangle(10, 10).sketchOnPlane("XY").extrude(10);
    const b = rc.drawRectangle(10, 10).sketchOnPlane("XY").extrude(10).translate(30, 0, 0);
    const shape = importStep(
      writeStep(oc, [
        { shape: a, name: "a" },
        { shape: b, name: "b" },
      ]),
    );
    expect(shape.constructor.name).toBe("Compound");
    expect(vol(shape)).toBeCloseTo(2000, 1);
  });

  // Class checks compare names: on failure vitest would otherwise try to print
  // a replicad shape, whose graph reaches the whole OCCT module, and run out of
  // memory instead of reporting.
  it("returns a 3D shape for files with no solid in them", async () => {
    const face = (rc.drawRectangle(10, 20).sketchOnPlane("XY") as any).face();
    const surface = importStep(new Uint8Array(await face.blobSTEP().arrayBuffer())) as any;
    expect(surface.constructor.name).toBe("Shell");
    expect(rc.measureArea(surface)).toBeCloseTo(200, 3);

    const edge = rc.makeLine([0, 0, 0], [25, 0, 0]) as any;
    const curve = importStep(new Uint8Array(await edge.blobSTEP().arrayBuffer())) as any;
    expect(curve.constructor.name).toBe("Compound");
    expect(curve.edges).toHaveLength(1);
    expect(rc.measureLength(curve)).toBeCloseTo(25, 3);
  });

  it("leaves nothing behind in the Emscripten FS", () => {
    const before = oc.FS.readdir("/").filter((f: string) => f.startsWith("shapeitup-import-"));
    importStep(fixture);
    expect(() => importStep(new TextEncoder().encode("not a step file"))).toThrow();
    const after = oc.FS.readdir("/").filter((f: string) => f.startsWith("shapeitup-import-"));
    expect(after).toEqual(before);
  });

  it("says to pass bytes when given a path", () => {
    expect(() => importStep("./input.step")).toThrow(/bytes, not its path[\s\S]*import part from "\.\/input\.step"/);
  });

  it("says why a Blob can't work", () => {
    const blob = new Blob([fixture as BlobPart]);
    expect(() => importStep(blob as any)).toThrow(/Blob[\s\S]*synchronously/);
  });

  it("names the problem for data that isn't STEP", () => {
    expect(() => importStep(new TextEncoder().encode("solid cube\nendsolid cube\n"))).toThrow(
      /not a STEP file/,
    );
    expect(() => importStep(new Uint8Array())).toThrow(/empty/);
  });

  it("reports a STEP header with a body OCCT can't read as a parse failure", () => {
    const truncated = new TextEncoder().encode("ISO-10303-21;\nHEADER;\n");
    expect(() => importStep(truncated)).toThrow(/could not parse|contains no shape/);
  });
});
