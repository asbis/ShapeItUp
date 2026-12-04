/**
 * The STEP writer against real OCCT.
 *
 * The GC test is the one that matters. Replicad's exportSTEP queued a second
 * free of its work session for the garbage collector, so the damage landed
 * whenever GC next ran. This forces that collection instead of waiting for it.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Shape3D } from "replicad";
import { loadOCCTForTest } from "./testing/occt.js";

let oc: any;
let rc: typeof import("replicad");
let writeStep: typeof import("./step-writer.js").writeStep;
let makeExportSTEP: typeof import("./step-writer.js").makeExportSTEP;
let exportShapes: typeof import("./exporter.js").exportShapes;
let importStep: typeof import("./stdlib/step.js").importStep;

beforeAll(async () => {
  oc = await loadOCCTForTest();
  rc = await import("replicad");
  rc.setOC(oc);
  ({ writeStep, makeExportSTEP } = await import("./step-writer.js"));
  ({ exportShapes } = await import("./exporter.js"));
  ({ importStep } = await import("./stdlib/step.js"));
}, 120_000);

const plate = () =>
  (rc.drawRoundedRectangle(40, 30, 3).sketchOnPlane("XY").extrude(8) as Shape3D)
    .cut(rc.makeCylinder(4, 20, [0, 0, -5]))
    .fillet(1);

const text = (bytes: Uint8Array | ArrayBuffer) => new TextDecoder().decode(bytes);

/**
 * `gc()` without `--expose-gc` on the command line, which the test runner's
 * workers don't get. Finalizers run as tasks after a collection, so yield too.
 */
async function collectGarbage() {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  for (let i = 0; i < 3; i++) {
    gc();
    await new Promise((r) => setImmediate(r));
  }
}

describe("writeStep", () => {
  it("writes a STEP that reads back as the same solid", () => {
    const shape = plate();
    const bytes = writeStep(oc, [{ shape, name: "plate" }]);
    expect(text(bytes)).toMatch(/^ISO-10303-21;/);
    expect(rc.measureVolume(importStep(bytes))).toBeCloseTo(rc.measureVolume(shape), 1);
  });

  it("keeps replicad's names and colours", () => {
    const step = text(
      writeStep(oc, [
        { shape: plate(), name: "base" },
        { shape: plate().translate(60, 0, 0), name: "lid", color: "#0f0" },
      ]),
    );
    expect(step).toMatch(/PRODUCT\('base'/);
    expect(step).toMatch(/PRODUCT\('lid'/);
    // Unset colours default to red, as replicad's do. OCCT writes pure
    // primaries as named colours.
    expect(step).toMatch(/DRAUGHTING_PRE_DEFINED_COLOUR\('red'\)/);
    expect(step).toMatch(/DRAUGHTING_PRE_DEFINED_COLOUR\('green'\)/);
  });

  it("is what the exporter and the script-facing exportSTEP use", async () => {
    const exported = await exportShapes([{ shape: plate(), name: "plate", color: null }], "step", rc);
    expect(text(exported)).toMatch(/PRODUCT\('plate'/);
    const blob = makeExportSTEP(() => oc)([{ shape: plate(), name: "blob" }]);
    expect(blob.type).toBe("application/step"); // Blob lower-cases it
    expect(text(await blob.arrayBuffer())).toMatch(/PRODUCT\('blob'/);
  });

  it("leaves nothing for the garbage collector to free twice", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 5; i++) {
        const shape = plate();
        await exportShapes([{ shape, name: `plate_${i}`, color: null }], "step", rc);
        shape.delete();
      }
      await collectGarbage();

      // Replicad's registry logs what its finalizers throw rather than
      // rethrowing, so a double free shows up here first.
      const finalizerFailures = errors.mock.calls.map((args) => String(args[0]));
      expect(finalizerFailures).toEqual([]);

      // And the heap still works.
      for (let i = 0; i < 10; i++) {
        const shape = plate();
        shape.mesh({ tolerance: 0.1, angularTolerance: 0.3 });
        expect(rc.measureVolume(shape)).toBeGreaterThan(0);
        shape.delete();
      }
    } finally {
      errors.mockRestore();
    }
  });
});
