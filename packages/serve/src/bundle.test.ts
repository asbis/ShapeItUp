/**
 * The serve host's native-esbuild bundler, on a script that imports STEP files.
 *
 * `SHAPE_BUNDLE_LOADERS` maps `.step` / `.stp` to esbuild's `binary` loader, so
 * the bytes travel inside the bundle as base64. Without it esbuild stops with
 * `No loader is configured for ".step" files`. Loader keys are case-sensitive,
 * hence the upper-case file.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleShapeFile } from "./bundle.js";

describe("bundleShapeFile — STEP imports", () => {
  it("inlines .step and .STP files as bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "siu-serve-step-"));
    try {
      const lower = "ISO-10303-21;\nHEADER;\n/* lower */\n";
      const upper = "ISO-10303-21;\nHEADER;\n/* upper */\n";
      writeFileSync(join(dir, "input.step"), lower);
      writeFileSync(join(dir, "OTHER.STP"), upper);
      const entry = join(dir, "part.shape.ts");
      writeFileSync(
        entry,
        [
          `import input from "./input.step";`,
          `import other from "./OTHER.STP";`,
          `import { importStep } from "shapeitup";`,
          `export default function main() { return [importStep(input), importStep(other)]; }`,
        ].join("\n"),
      );

      const js = await bundleShapeFile(entry);
      expect(js).toContain("__toBinary(");
      expect(js).toContain(Buffer.from(lower).toString("base64"));
      expect(js).toContain(Buffer.from(upper).toString("base64"));
      // `shapeitup` stays external for the executor to supply.
      expect(js).toMatch(/from\s*["']shapeitup["']/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
