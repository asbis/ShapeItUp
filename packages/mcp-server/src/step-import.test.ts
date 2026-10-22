import { describe, it, expect } from "vitest";
import { executeShapeFile, exportLastToFile } from "./engine.js";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A 40 x 30 x 10 mm block ShapeItUp exported itself — see core's step.test.ts.
const FIXTURE = fileURLToPath(
  new URL("../../core/src/testing/fixtures/block-40x30x10.step", import.meta.url),
);
const BLOCK = 40 * 30 * 10;
const hole = (r: number) => Math.PI * r * r * 10;

// The editing flow end to end, through the engine calls `export_shape` makes:
// esbuild-wasm inlines the STEP's bytes, the executor hands them to the
// stdlib's `importStep`, OCCT cuts, and the result goes back out as STEP.
//
// The export runs LAST and nothing executes after it. Replicad's exportSTEP
// leaves the OCCT heap in a state that an execution which rebundles can trip
// over ("memory access out of bounds", intermittently, with or without STEP
// imports involved). That is a separate bug; these tests must not depend on it.
describe("STEP import — edit an existing part", () => {
  const makeDirs = () => ({
    workdir: mkdtempSync(join(tmpdir(), "siu-step-")),
    storage: mkdtempSync(join(tmpdir(), "siu-step-storage-")),
  });

  const writeEdit = (path: string, inputSpec = "./input.step") =>
    writeFileSync(
      path,
      [
        `import { makeCylinder } from "replicad";`,
        `import { importStep } from "shapeitup";`,
        `import input from ${JSON.stringify(inputSpec)};`,
        `export const params = { holeRadius: 5 };`,
        `export default function main({ holeRadius }: typeof params) {`,
        `  const part = importStep(input);`,
        `  return { shape: part.cut(makeCylinder(holeRadius, 20, [0, 0, -5])), name: "block" };`,
        `}`,
      ].join("\n"),
    );

  it("loads an upper-case .STP", async () => {
    const { workdir, storage } = makeDirs();
    try {
      copyFileSync(FIXTURE, join(workdir, "INPUT.STP"));
      const entry = join(workdir, "edit.shape.ts");
      writeEdit(entry, "./INPUT.STP");
      const exec = await executeShapeFile(entry, storage, undefined, { partStats: "full" });
      expect(exec.status.error).toBeUndefined();
      expect(exec.parts![0].volume).toBeCloseTo(BLOCK - hole(5), 0);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
      rmSync(storage, { recursive: true, force: true });
    }
  });

  it("rebundles when the STEP file changes on disk", async () => {
    const { workdir, storage } = makeDirs();
    try {
      const input = join(workdir, "input.step");
      copyFileSync(FIXTURE, input);
      const entry = join(workdir, "edit.shape.ts");
      writeEdit(entry);
      const first = await executeShapeFile(entry, storage);
      expect(first.status.success).toBe(true);

      // Only the imported file changes, not the entry. Stale bytes would
      // render the block again; the new ones are not a STEP file at all.
      writeFileSync(input, "solid cube\nendsolid cube\n");
      const later = new Date(Date.now() + 5_000);
      utimesSync(input, later, later);

      const second = await executeShapeFile(entry, storage);
      expect(second.status.success).toBe(false);
      expect(second.status.error).toMatch(/not a STEP file/);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
      rmSync(storage, { recursive: true, force: true });
    }
  });

  it("explains an async main instead of 'must return one of'", async () => {
    const { workdir, storage } = makeDirs();
    try {
      copyFileSync(FIXTURE, join(workdir, "input.step"));
      const entry = join(workdir, "async.shape.ts");
      writeFileSync(
        entry,
        [
          `import { importStep } from "shapeitup";`,
          `import input from "./input.step";`,
          `export default async function main() {`,
          `  return importStep(input);`,
          `}`,
        ].join("\n"),
      );
      const exec = await executeShapeFile(entry, storage);
      expect(exec.status.success).toBe(false);
      expect(exec.status.error).toMatch(/main\(\) returned a Promise/);
      expect(exec.status.error).toMatch(/importStep/);
      expect(exec.status.error).not.toMatch(/must return one of/);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
      rmSync(storage, { recursive: true, force: true });
    }
  });

  it("imports a STEP, cuts a hole and exports STEP", async () => {
    const { workdir, storage } = makeDirs();
    try {
      copyFileSync(FIXTURE, join(workdir, "input.step"));
      const entry = join(workdir, "edit.shape.ts");
      writeEdit(entry);

      const exec = await executeShapeFile(entry, storage, undefined, { partStats: "full" });
      expect(exec.status.error).toBeUndefined();
      expect(exec.status.success).toBe(true);
      expect(exec.status.partNames).toEqual(["block"]);
      expect(exec.parts![0].volume).toBeCloseTo(BLOCK - hole(5), 0);

      const out = join(workdir, "edited.step");
      await exportLastToFile("step", out);
      const step = readFileSync(out, "utf-8");
      expect(step).toMatch(/^ISO-10303-21;/);
      // The input is all planes; the hole is the only cylinder, at r = 5.
      expect(step).toMatch(/CYLINDRICAL_SURFACE\('',#\d+,5\.\)/);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
      rmSync(storage, { recursive: true, force: true });
    }
  });
});
