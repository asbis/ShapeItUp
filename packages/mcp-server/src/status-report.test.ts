/**
 * What a render's status text tells an agent, through the real engine.
 *
 * Two gaps benchmark agents hit: a script's `console.log` / `console.warn`
 * went to the server's stderr (so a try/catch that logged and carried on read
 * as a clean success), and a single part's volume was only available from an
 * `export_shape { bom: true }`.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearBundleCache, executeShapeFile } from "./engine.js";
import { formatStatusText } from "./tools.js";

async function render(source: string[]) {
  const workdir = mkdtempSync(join(tmpdir(), "siu-status-"));
  const storage = mkdtempSync(join(tmpdir(), "siu-status-storage-"));
  try {
    const file = join(workdir, "part.shape.ts");
    writeFileSync(file, source.join("\n"));
    const { status } = await executeShapeFile(file, storage);
    return { status, text: formatStatusText(status) };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
    rmSync(storage, { recursive: true, force: true });
  }
}

beforeEach(() => clearBundleCache());

describe("status text — the script's console output", () => {
  it("shows what a try/catch logged instead of reading as a clean success", async () => {
    const { status, text } = await render([
      `import { drawRectangle } from "replicad";`,
      `export default function main() {`,
      `  let box = drawRectangle(10, 10).sketchOnPlane("XY").extrude(5);`,
      `  console.log("box built");`,
      `  try {`,
      `    box = box.fillet(1, (e) => (e as any).inDirection("X").orr((e2: any) => e2.inDirection("Y")));`,
      `  } catch (err) {`,
      `    console.warn("fillet skipped:", err);`,
      `  }`,
      `  return box;`,
      `}`,
    ]);
    expect(status.success).toBe(true);
    expect(status.consoleOutput).toEqual([
      "box built",
      expect.stringMatching(/^\[warn\] fillet skipped: TypeError: .*orr is not a function/),
    ]);
    expect(text).toMatch(/\nConsole output:\n {2}box built\n {2}\[warn\] fillet skipped: TypeError/);
  }, 60_000);

  it("keeps the output of a script that threw", async () => {
    const { status, text } = await render([
      `export default function main() {`,
      `  console.log("wall =", 0.4);`,
      `  throw new Error("wall too thin");`,
      `}`,
    ]);
    expect(status.success).toBe(false);
    expect(status.consoleOutput).toEqual(["wall = 0.4"]);
    expect(text).toMatch(/^Render FAILED\nError: .*wall too thin[\s\S]*\nConsole output:\n {2}wall = 0\.4\n/);
  }, 60_000);

  it("adds nothing when the script printed nothing", async () => {
    const { status, text } = await render([
      `import { drawRectangle } from "replicad";`,
      `export default function main() {`,
      `  return drawRectangle(10, 10).sketchOnPlane("XY").extrude(5);`,
      `}`,
    ]);
    expect(status.consoleOutput).toBeUndefined();
    expect(text).not.toContain("Console output");
  }, 60_000);
});

describe("status text — volume without a material", () => {
  it("measures a single part", async () => {
    const { status, text } = await render([
      `import { drawRectangle } from "replicad";`,
      `export default function main() {`,
      `  return drawRectangle(10, 20).sketchOnPlane("XY").extrude(5);`,
      `}`,
    ]);
    expect(status.properties?.totalVolume).toBeCloseTo(1000, 6);
    expect(status.properties?.totalSurfaceArea).toBeCloseTo(2 * (200 + 50 + 100), 6);
    expect(status.properties?.centerOfMass?.[2]).toBeCloseTo(2.5, 6);
    expect(text).toContain("volume: 1000.00 mm³ (1.00 cm³)");
  }, 60_000);

  it("keeps the fast path for an assembly", async () => {
    const { status } = await render([
      `import { drawRectangle } from "replicad";`,
      `export default function main() {`,
      `  const a = drawRectangle(10, 10).sketchOnPlane("XY").extrude(5);`,
      `  const b = drawRectangle(10, 10).sketchOnPlane("XY").extrude(5).translateX(20);`,
      `  return [{ shape: a, name: "a" }, { shape: b, name: "b" }];`,
      `}`,
    ]);
    expect(status.success).toBe(true);
    expect(status.properties?.totalVolume).toBeUndefined();
    expect(status.properties?.parts?.every((p) => p.volume === undefined)).toBe(true);
  }, 60_000);
});
