import { describe, it, expect, vi } from "vitest";
import { executeShapeFile, exportLastToFile } from "./engine.js";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The sequence a benchmark run makes in one long-lived process: render, export
// STEP, the next script's local dependency changes, render again.
//
// Replicad's exportSTEP hands its XSControl_WorkSession both to a GC scope that
// deletes it directly and to a refcounting Handle the writer shares. Whichever
// of those frees it second frees it twice — once GC got round to the scope,
// usually during the rebundle's esbuild-wasm allocations. The render after it
// then died with "memory access out of bounds" about 4 runs in 5, and the
// rest logged "function signature mismatch" from the finalizer. Core now
// writes STEP itself (core/src/step-writer.ts) with one owner per object.
describe("STEP export, then a rebundle", () => {
  it("leaves OCCT healthy for the next execution", async () => {
    // Replicad's registry logs what its finalizers throw instead of rethrowing.
    const errors = vi.spyOn(console, "error");
    const workdir = mkdtempSync(join(tmpdir(), "siu-export-rebundle-"));
    const storage = mkdtempSync(join(tmpdir(), "siu-export-rebundle-storage-"));
    try {
      const dep = join(workdir, "dep.ts");
      writeFileSync(
        dep,
        [
          `import { drawRoundedRectangle, makeCylinder } from "replicad";`,
          `export function plate(width: number) {`,
          `  return drawRoundedRectangle(width, 30, 3).sketchOnPlane("XY").extrude(8)`,
          `    .cut(makeCylinder(4, 20, [0, 0, -5]))`,
          `    .fillet(1);`,
          `}`,
        ].join("\n"),
      );
      const entry = join(workdir, "part.shape.ts");
      writeFileSync(
        entry,
        [
          `import { plate } from "./dep";`,
          `export const params = { width: 40 };`,
          `export default function main({ width }: typeof params) {`,
          `  return { shape: plate(width), name: "plate" };`,
          `}`,
        ].join("\n"),
      );

      for (let round = 0; round < 4; round++) {
        for (const width of [40 + round, 50 + round]) {
          const exec = await executeShapeFile(entry, storage, { width });
          expect(exec.status.error, `round ${round}, width ${width}`).toBeUndefined();
        }

        const out = join(workdir, `round-${round}.step`);
        await exportLastToFile("step", out);
        expect(readFileSync(out, "utf-8")).toMatch(/^ISO-10303-21;/);

        // Only the dependency changes, so the next call must rebundle.
        const later = new Date(Date.now() + 5_000 * (round + 1));
        utimesSync(dep, later, later);

        const after = await executeShapeFile(entry, storage, { width: 60 + round });
        expect(after.status.error, `round ${round}, after export`).toBeUndefined();
        expect(after.status.engineReset).toBeUndefined();
      }
      const wasmErrors = errors.mock.calls.filter(([e]) => e instanceof Error && e.name === "RuntimeError");
      expect(wasmErrors.map(([e]) => String(e))).toEqual([]);
    } finally {
      errors.mockRestore();
      rmSync(workdir, { recursive: true, force: true });
      rmSync(storage, { recursive: true, force: true });
    }
  }, 120_000);
});
