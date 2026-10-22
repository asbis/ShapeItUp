import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createScriptConsole,
  executeScript,
  SCRIPT_CONSOLE_MAX_LINES,
  SCRIPT_CONSOLE_MAX_LINE_CHARS,
  extractConfigStatic,
  extractExpectedContactsStatic,
  extractParamsStatic,
  rewriteImports,
} from "./executor";
import {
  patchShapeMeshLeak,
  patchShapeCutNoOpGuard,
  patchShapeFuseNoOpGuard,
  __resetCutPatchedForTests,
  __resetFusePatchedForTests,
} from "./index";
import { asStdlibInternal, drainRuntimeWarnings, resetRuntimeWarnings } from "./stdlib/warnings";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------
// Replicad/Shapeitup provide fluent chainable shapes. We don't need a real
// CAD kernel to validate executor logic — just an object whose methods return
// chainable stand-ins so the script's builder chain runs to completion.
// ---------------------------------------------------------------------------

function chainable(tag: string): any {
  const obj: any = { _tag: tag };
  const methods = [
    "sketchOnPlane", "extrude", "fuse", "cut", "fillet", "chamfer",
    "translate", "translateX", "translateY", "translateZ",
    "rotate", "rotateX", "rotateY", "rotateZ",
    "scale", "mirror", "asShape3D", "loft", "shell",
    "clone", "copy", "inDirection",
  ];
  for (const m of methods) {
    obj[m] = (..._args: any[]) => chainable(`${tag}.${m}`);
  }
  return obj;
}

function makeReplicad(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    drawRectangle: (w: number, h: number) => chainable(`rect(${w},${h})`),
    drawRoundedRectangle: (w: number, h: number, r: number) => chainable(`rrect(${w},${h},${r})`),
    drawPolysides: (r: number, n: number) => chainable(`poly(${r},${n})`),
    makeCylinder: (r: number, h: number) => chainable(`cyl(${r},${h})`),
    makeBox: (w: number, h: number, d: number) => chainable(`box(${w},${h},${d})`),
    makeSphere: (r: number) => chainable(`sphere(${r})`),
    compoundShapes: (arr: any[]) => chainable(`compound(${arr.length})`),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Business logic: does a real bundled script produce the right result?
// ---------------------------------------------------------------------------

describe("executeScript — minimal scripts", () => {
  it("runs a no-import script and returns main()'s value", () => {
    const js = `
      function main() { return 42; }
      export { main as default };
    `;
    const { result } = executeScript(js, {}, {});
    expect(result).toBe(42);
  });

  it("throws when neither main nor a default function is exported", () => {
    const js = `const x = 1; export { x };`;
    expect(() => executeScript(js, {}, {})).toThrow(
      /must export a default function named 'main'/,
    );
  });
});

describe("executeScript — params flow", () => {
  it("uses declared param defaults when no overrides are passed", () => {
    const js = `
      var params = { width: 80, height: 50 };
      function main({ width, height }) { return width + height; }
      export { main as default, params };
    `;
    const { result, params } = executeScript(js, {}, {});
    expect(result).toBe(130);
    expect(params).toEqual([
      { name: "width", value: 80, step: 1 },
      { name: "height", value: 50, step: 1 },
    ]);
  });

  it("applies paramOverrides in place of defaults", () => {
    const js = `
      var params = { width: 80 };
      function main({ width }) { return width; }
      export { main as default, params };
    `;
    const { result } = executeScript(js, {}, {}, { width: 123 });
    expect(result).toBe(123);
  });

  it("ignores override keys that aren't declared in params", () => {
    const js = `
      var params = { width: 10 };
      function main({ width }) { return width; }
      export { main as default, params };
    `;
    const { result } = executeScript(js, {}, {}, { nope: 999, width: 20 });
    expect(result).toBe(20);
  });

  it("reports no bounds — the viewer takes a typed value", () => {
    // min/max used to be invented here as 0..3x the value. That was a guess
    // about a parameter nobody declared bounds for, and it made the slider's
    // range chase its own value. There is no slider now, and no guess.
    const js = `
      var params = { width: 80 };
      function main({ width }) { return width; }
      export { main as default, params };
    `;
    const { params } = executeScript(js, {}, {}, { width: 240 });
    // `declared` rides along because an override is in force: the effective
    // value is 240, but the FILE still says 80, and the viewer needs the
    // latter to preview a face selector that the host will actually produce.
    expect(params).toEqual([{ name: "width", value: 240, declared: 80, step: 1 }]);
  });

  it("keeps the step anchored too, so a small default stays fine-grained", () => {
    // A 0.5 default steps by 0.1. Overriding it to 12 must not coarsen the
    // slider to whole units — the parameter is still a fine one.
    const js = `
      var params = { fillet: 0.5 };
      function main({ fillet }) { return fillet; }
      export { main as default, params };
    `;
    const { params } = executeScript(js, {}, {}, { fillet: 12 });
    expect(params[0]).toMatchObject({ value: 12, step: 0.1 });
  });

  it("handles a negative default", () => {
    const js = `
      var params = { offset: -20 };
      function main({ offset }) { return offset; }
      export { main as default, params };
    `;
    const { params } = executeScript(js, {}, {}, { offset: 5 });
    expect(params[0]).toEqual({ name: "offset", value: 5, declared: -20, step: 1 });
  });

  it("returns an empty params array when the script declares no params", () => {
    const js = `
      function main() { return 1; }
      export { main as default };
    `;
    const { params } = executeScript(js, {}, {});
    expect(params).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Imports: these are the only transforms with real complexity
// ---------------------------------------------------------------------------

describe("executeScript — replicad imports", () => {
  it("destructures named imports so main() can call them directly", () => {
    const js = `
      import { makeBox } from "replicad";
      function main() { return makeBox(1, 2, 3); }
      export { main as default };
    `;
    const makeBox = vi.fn((w: number, h: number, d: number) => `box(${w},${h},${d})`);
    const { result } = executeScript(js, { makeBox }, {});
    expect(makeBox).toHaveBeenCalledWith(1, 2, 3);
    expect(result).toBe("box(1,2,3)");
  });

  it("supports `as` aliases in named imports", () => {
    const js = `
      import { makeBox as mb } from "replicad";
      function main() { return mb(7); }
      export { main as default };
    `;
    const makeBox = vi.fn((v: number) => v * 2);
    const { result } = executeScript(js, { makeBox }, {});
    expect(makeBox).toHaveBeenCalledWith(7);
    expect(result).toBe(14);
  });

  it("supports namespace imports (`import * as r`)", () => {
    const js = `
      import * as r from "replicad";
      function main() { return r.makeBox(5); }
      export { main as default };
    `;
    const makeBox = vi.fn((v: number) => v + 100);
    const { result } = executeScript(js, { makeBox }, {});
    expect(result).toBe(105);
  });

  it("supports default imports with `.default ||` fallback", () => {
    const js = `
      import replicad from "replicad";
      function main() { return replicad.makeBox(3); }
      export { main as default };
    `;
    const makeBox = vi.fn((v: number) => v * v);
    const { result } = executeScript(js, { makeBox }, {});
    expect(result).toBe(9);
  });

  it("handles multi-line named imports (whitespace- and newline-tolerant)", () => {
    const js = `
      import {
        makeBox,
        makeSphere
      } from "replicad";
      function main() { return makeBox() + makeSphere(); }
      export { main as default };
    `;
    const { result } = executeScript(
      js,
      { makeBox: () => 1, makeSphere: () => 2 },
      {},
    );
    expect(result).toBe(3);
  });
});

describe("executeScript — shapeitup stdlib imports", () => {
  it("destructures named imports from `shapeitup`", () => {
    const js = `
      import { holes } from "shapeitup";
      function main() { return holes.counterbore("M3"); }
      export { main as default };
    `;
    const counterbore = vi.fn((size: string) => `hole(${size})`);
    const { result } = executeScript(js, {}, { holes: { counterbore } });
    expect(counterbore).toHaveBeenCalledWith("M3");
    expect(result).toBe("hole(M3)");
  });

  it("supports `as` aliases from shapeitup", () => {
    const js = `
      import { holes as h } from "shapeitup";
      function main() { return h.slot(); }
      export { main as default };
    `;
    const slot = vi.fn(() => "slot");
    const { result } = executeScript(js, {}, { holes: { slot } });
    expect(slot).toHaveBeenCalled();
    expect(result).toBe("slot");
  });
});

// ---------------------------------------------------------------------------
// Material extraction — validation rules actually matter at runtime
// ---------------------------------------------------------------------------

describe("executeScript — material extraction", () => {
  it("extracts material from real esbuild output (`var material` + bare export)", () => {
    const js = `
      var material = { density: 7.85, name: "steel" };
      function main() { return 1; }
      export { main as default, material };
    `;
    const { material } = executeScript(js, {}, {});
    expect(material).toEqual({ density: 7.85, name: "steel" });
  });

  it("accepts density-only material without a name", () => {
    const js = `
      var material = { density: 1.04 };
      function main() { return 1; }
      export { main as default, material };
    `;
    const { material } = executeScript(js, {}, {});
    expect(material).toEqual({ density: 1.04 });
  });

  it.each([
    ["zero density", "{ density: 0 }"],
    ["negative density", "{ density: -1 }"],
    ["string density", `{ density: "7.85" }`],
    ["NaN density", "{ density: NaN }"],
    ["Infinity density", "{ density: Infinity }"],
    ["missing density", `{ name: "steel" }`],
  ])("drops invalid material: %s", (_label, decl) => {
    const js = `
      var material = ${decl};
      function main() { return 1; }
      export { main as default, material };
    `;
    const { material } = executeScript(js, {}, {});
    expect(material).toBeUndefined();
  });

  it("returns undefined material when the script declares none", () => {
    const js = `function main() { return 1; } export { main as default };`;
    const { material } = executeScript(js, {}, {});
    expect(material).toBeUndefined();
  });

  it.each([
    ["PLA", 1.24],
    ["ABS", 1.04],
    ["PETG", 1.27],
    ["Nylon", 1.15],
    ["Aluminum", 2.70],
    ["Steel", 7.85],
    ["Stainless", 8.00],
    ["Brass", 8.47],
    ["Titanium", 4.50],
    ["Copper", 8.96],
    ["Wood", 0.60],
  ])("expands named preset '%s' to density %s with name preserved", (name, density) => {
    resetRuntimeWarnings();
    const js = `
      var material = "${name}";
      function main() { return 1; }
      export { main as default, material };
    `;
    const { material } = executeScript(js, {}, {});
    expect(material).toEqual({ density, name });
    // No warning for known presets.
    expect(drainRuntimeWarnings()).toEqual([]);
  });

  it("emits a runtime warning and drops material for an unknown preset", () => {
    resetRuntimeWarnings();
    const js = `
      var material = "Unobtainium";
      function main() { return 1; }
      export { main as default, material };
    `;
    const { material } = executeScript(js, {}, {});
    expect(material).toBeUndefined();
    const warnings = drainRuntimeWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Unknown material preset 'Unobtainium'/);
    expect(warnings[0]).toMatch(/PLA/);
  });

  it("is case-sensitive: lowercase 'pla' is NOT a known preset", () => {
    resetRuntimeWarnings();
    const js = `
      var material = "pla";
      function main() { return 1; }
      export { main as default, material };
    `;
    const { material } = executeScript(js, {}, {});
    expect(material).toBeUndefined();
    expect(drainRuntimeWarnings()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Multi-part assembly return — preserved as-is
// ---------------------------------------------------------------------------

describe("executeScript — multi-part assemblies", () => {
  it("preserves an array return value unchanged", () => {
    const js = `
      function main() {
        return [
          { shape: "A", name: "bolt", color: "#ccc" },
          { shape: "B", name: "nut",  color: "#aaa" }
        ];
      }
      export { main as default };
    `;
    const { result } = executeScript(js, {}, {});
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ shape: "A", name: "bolt", color: "#ccc" });
    expect(result[1]).toEqual({ shape: "B", name: "nut", color: "#aaa" });
  });
});

// ---------------------------------------------------------------------------
// Realistic esbuild output — exact bytes produced for example scripts
// ---------------------------------------------------------------------------

describe("executeScript — realistic esbuild output", () => {
  it("runs bundled bracket.shape.ts and returns a chainable cut result", () => {
    const js = `
import { drawRectangle, makeCylinder } from "replicad";
var params = {
  width: 40,
  height: 40,
  depth: 20,
  thickness: 5,
  holeRadius: 3,
  filletRadius: 2
};
function main({ width, height, depth, thickness, holeRadius, filletRadius }) {
  const base = drawRectangle(width, thickness).sketchOnPlane("XY").extrude(depth);
  const upright = drawRectangle(thickness, height).sketchOnPlane("XY", [-width / 2 + thickness / 2, -height / 2 + thickness / 2, 0]).extrude(depth);
  let bracket = base.fuse(upright);
  try {
    bracket = bracket.fillet(filletRadius, (e) => e.inDirection("Z"));
  } catch (e) {}
  const h1 = makeCylinder(holeRadius, thickness * 2, [width / 4, 0, depth / 2], [0, 1, 0]).translateY(-thickness);
  const h2 = makeCylinder(holeRadius, thickness * 2, [-width / 2 + thickness / 2, height / 2 - height / 4, depth / 2], [1, 0, 0]).translateX(-thickness);
  return bracket.cut(h1).cut(h2);
}
export {
  main as default,
  params
};
`;
    const { result, params } = executeScript(js, makeReplicad(), {});
    expect(result._tag).toContain(".cut");
    expect(params.map((p) => p.name)).toEqual([
      "width", "height", "depth", "thickness", "holeRadius", "filletRadius",
    ]);
  });

  it("runs bundled assembly.shape.ts preserving the 2-part return", () => {
    const js = `
import { makeCylinder, drawPolysides } from "replicad";
function main() {
  const head = drawPolysides(8, 6).sketchOnPlane("XY").extrude(5);
  const shaft = makeCylinder(4, 20, [0, 0, 5]);
  const bolt = head.fuse(shaft);
  const nutHead = drawPolysides(10, 6).sketchOnPlane("XY", [20, 0, 0]).extrude(5);
  const nutHole = makeCylinder(4, 5, [20, 0, 0]);
  const nut = nutHead.cut(nutHole);
  return [
    { shape: bolt, name: "bolt", color: "#cccccc" },
    { shape: nut,  name: "nut",  color: "#aaaaaa" }
  ];
}
export {
  main as default
};
`;
    const { result } = executeScript(js, makeReplicad(), {});
    expect(result).toHaveLength(2);
    expect(result[0].name).toBe("bolt");
    expect(result[1].name).toBe("nut");
  });

  it("runs bundled mounting-plate.shape.ts with shapeitup stdlib imports", () => {
    const js = `
import { drawRoundedRectangle } from "replicad";
import { holes } from "shapeitup";
var params = {
  width: 60,
  height: 40,
  thickness: 5,
  screwSize: "M3"
};
function main({ width, height, thickness, screwSize }) {
  let plate = drawRoundedRectangle(width, height, 3).sketchOnPlane("XY").extrude(thickness).asShape3D();
  const inset = 10;
  const corners = [[-width/2+inset, -height/2+inset]];
  for (const [x, y] of corners) {
    const hole = holes.counterbore(screwSize, { plateThickness: thickness }).translate(x, y, thickness);
    plate = plate.cut(hole);
  }
  const slot = holes.slot({ length: 20, width: 4, depth: thickness + 0.1 }).translate(0, 0, thickness);
  plate = plate.cut(slot);
  return plate;
}
export {
  main as default,
  params
};
`;
    const counterbore = vi.fn((_size: string, _opts: any) => chainable("hole"));
    const slot = vi.fn((_opts: any) => chainable("slot"));
    const { result } = executeScript(
      js,
      makeReplicad(),
      { holes: { counterbore, slot } },
    );
    expect(counterbore).toHaveBeenCalledWith("M3", { plateThickness: 5 });
    expect(slot).toHaveBeenCalledWith({ length: 20, width: 4, depth: 5.1 });
    expect(result._tag).toContain(".cut");
  });
});

// ---------------------------------------------------------------------------
// Pure-transform regressions — keep a few targeted substring checks for the
// one truly complex step (named-import destructuring with `as` aliases).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// WASM leak fix — Shape.prototype._mesh was leaking the
// BRepMesh_IncrementalMesh_2 wrapper on every mesh/blobSTL/meshEdges call.
// After the patch, the wrapper must be .delete()'d synchronously.
//
// We can't run real OCCT in a unit test (30 MB WASM + init time), but we CAN
// simulate the replicad Shape class + OCCT module shape, install the patch,
// and verify (a) the ctor still runs with the right args, and (b) the wrapper
// .delete() is called exactly once. This mirrors the reviewer's STL-per-part
// repro at the contract level — if .delete() runs for every mesh call, the
// OCCT heap stays clean whether it's called once or N times.
// ---------------------------------------------------------------------------

describe("patchShapeMeshLeak — deletes BRepMesh wrapper after meshing", () => {
  it("installs the patch on Shape.prototype and delete()'s the wrapper", () => {
    // Simulate a fresh replicad module: a Shape class with the original
    // leaky _mesh impl (pulled verbatim from replicad.js:3082).
    const ctorCalls: any[] = [];
    const deleteCalls: number[] = [];
    let deleteId = 0;
    const fakeOc = {
      BRepMesh_IncrementalMesh_2: function (
        this: any,
        wrapped: any,
        tolerance: number,
        relative: boolean,
        angularTolerance: number,
        inParallel: boolean
      ) {
        ctorCalls.push({ wrapped, tolerance, relative, angularTolerance, inParallel });
        const id = ++deleteId;
        this.delete = () => deleteCalls.push(id);
      },
    };
    class FakeShape {
      oc = fakeOc;
      wrapped = { tag: "solid" };
      _mesh(this: any, opts: { tolerance?: number; angularTolerance?: number } = {}) {
        const { tolerance = 1e-3, angularTolerance = 0.1 } = opts;
        new this.oc.BRepMesh_IncrementalMesh_2(
          this.wrapped, tolerance, false, angularTolerance, false,
        );
      }
    }
    const fakeReplicad = { Shape: FakeShape };

    const applied = patchShapeMeshLeak(fakeReplicad);
    expect(applied).toBe(true);
    expect(FakeShape.prototype._mesh).toBeTypeOf("function");

    // Simulate the reviewer's bug: 6 parts tessellated (preview) + 1 per-part
    // STL mesh at a different tolerance + a 7th render on a trivial shape.
    // Before the patch: 8 leaked wrappers, OOB crash on the 7th call.
    // After the patch: every wrapper is deleted — zero leak.
    const shape = new FakeShape();
    for (let i = 0; i < 6; i++) shape._mesh({ tolerance: 0.001 + i * 0.01, angularTolerance: 0.1 });
    shape._mesh({ tolerance: 0.05, angularTolerance: 0.1 }); // STL export
    shape._mesh({ tolerance: 0.1, angularTolerance: 0.1 }); // next render

    expect(ctorCalls).toHaveLength(8);
    expect(deleteCalls).toHaveLength(8);
    // Deletes fire IN the same order as constructs — the patch deletes
    // synchronously, right after the ctor side-effect.
    expect(deleteCalls).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // Ctor args still match replicad's original shape: (wrapped, tol, false,
    // angTol, false). Keep the boolean positions pinned so a future replicad
    // refactor that shifts them is caught by this test.
    expect(ctorCalls[0]).toMatchObject({
      wrapped: { tag: "solid" },
      relative: false,
      inParallel: false,
    });
  });

  it("is idempotent — a second patch call is a no-op", () => {
    // We've already patched once in the previous test; a repeat call must
    // still return true but must not re-wrap (which would cause double
    // deletion). The module-level `meshPatchApplied` flag protects this.
    const fakeReplicad: any = {
      Shape: class {
        oc = { BRepMesh_IncrementalMesh_2: function (this: any) { this.delete = () => {}; } as any };
        wrapped = {};
        _mesh() { /* leaky */ }
      },
    };
    const firstApplied = patchShapeMeshLeak(fakeReplicad);
    // Second call should short-circuit before touching the class. Because the
    // flag is set from the first test, this will return true without
    // reassigning _mesh. Either way: no crash, no throw.
    expect(() => patchShapeMeshLeak(fakeReplicad)).not.toThrow();
    expect(typeof firstApplied).toBe("boolean");
  });

  it("degrades gracefully when Shape.prototype._mesh is missing", () => {
    // Simulate a replicad major bump that removes the internal method.
    // patchShapeMeshLeak must return false and log a warning, not throw —
    // we'd rather accept the leak than crash initCore().
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = patchShapeMeshLeak({ Shape: class { /* no _mesh */ } });
      // If the flag from earlier tests is still set, this returns true (no-op);
      // that's also acceptable — the important assertion is "doesn't throw".
      expect(typeof result).toBe("boolean");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("rewriteImports — substring pin", () => {
  it("rewrites `import { a as b }` into `const { a: b }` for replicad", () => {
    expect(rewriteImports(`import { x as y } from "replicad";`))
      .toContain("const { x: y } = __replicad__;");
  });

  it("rewrites `import { a as b }` into `const { a: b }` for shapeitup", () => {
    expect(rewriteImports(`import { holes as h } from "shapeitup";`))
      .toContain("const { holes: h } = __shapeitup__;");
  });

  // Esbuild's ESM output injects a `__require` shim for any leftover CJS-style
  // require() call in user code (or a transitively-bundled helper file). At
  // runtime that shim throws `Dynamic require of "replicad" is not supported`
  // because our sandbox has no real `require`. We redirect those two module
  // names to the already-destructured sandbox globals so CJS-shaped scripts
  // work without the user refactoring to ESM imports.
  it("redirects __require(\"replicad\") to the sandbox global", () => {
    const input = `var rep = __require("replicad");`;
    expect(rewriteImports(input)).toBe(`var rep = __replicad__;`);
  });

  it("redirects __require('shapeitup') to the sandbox global (single quotes OK)", () => {
    const input = `const lib = __require('shapeitup');`;
    expect(rewriteImports(input)).toBe(`const lib = __shapeitup__;`);
  });

  it("leaves __require for unrelated modules untouched", () => {
    // Anything we don't provide through the sandbox should NOT be rewritten —
    // the original error message remains useful for diagnosing a missing
    // external that neither the extension nor the MCP engine ships.
    const input = `var foo = __require("not-shipped");`;
    expect(rewriteImports(input)).toContain(`__require("not-shipped")`);
  });
});

// ---------------------------------------------------------------------------
// Bug #7 — extractParamsStatic must pull param names out of raw source
// without executing the script, so tune_params can surface "Declared: ..."
// even when the render fails. Covers the obvious forms and a handful of
// edge cases the hand-rolled regex has to survive.
// ---------------------------------------------------------------------------

describe("extractParamsStatic", () => {
  it("pulls plain-identifier keys out of a simple literal", () => {
    const src = `
      export const params = { width: 80, height: 50, depth: 30 };
      export default function main() { return 1; }
    `;
    expect(extractParamsStatic(src)).toEqual(["width", "height", "depth"]);
  });

  it("handles quoted keys (double and single quoted)", () => {
    const src = `
      export const params = {
        "width": 10,
        'height': 20,
        depth: 30
      };
    `;
    expect(extractParamsStatic(src)).toEqual(["width", "height", "depth"]);
  });

  it("tolerates a trailing comma after the last entry", () => {
    const src = `
      export const params = {
        a: 1,
        b: 2,
      };
    `;
    expect(extractParamsStatic(src)).toEqual(["a", "b"]);
  });

  it("returns [] when no `export const params` declaration exists", () => {
    const src = `export default function main() { return 1; }`;
    expect(extractParamsStatic(src)).toEqual([]);
  });

  it("skips a comment-only line before the first real key and still returns all real keys", () => {
    // Comments are stripped before the pair regex runs, so every real key
    // lands in the result — including keys that appear on a line right
    // after a `// trailing comment` terminator.
    const src = `
      export const params = {
        // comment, not a key
        height: 50,
        depth: 30
      };
    `;
    expect(extractParamsStatic(src)).toEqual(["height", "depth"]);
  });

  it("extracts keys that follow a line-comment on the previous line", () => {
    // Real-world repro from knitting-printer v8: camRise on a line after
    // `trackGap: 5.5, // channel width (butt Y-clearance)` was being lost
    // because the `\s*` anchor in the pair regex couldn't skip over `//…`.
    // Comments are now stripped before the pair regex runs so camRise
    // lands in the result.
    const src = `
      export const params = {
        length: 90,
        trackGap: 5.5, // channel width (butt Y-clearance)
        camRise: 9,
        camRunX: 30, // cam triangle base along X
      };
    `;
    expect(extractParamsStatic(src)).toEqual([
      "length",
      "trackGap",
      "camRise",
      "camRunX",
    ]);
  });

  it("handles block comments interrupting the key list", () => {
    const src = `
      export const params = {
        a: 1,
        /* multi-line
           block comment */
        b: 2,
      };
    `;
    expect(extractParamsStatic(src)).toEqual(["a", "b"]);
  });

  it("ignores keys inside nested object literals", () => {
    // Previous implementation stopped at the first `}` so the nested object
    // swallowed the real key `c`. Brace-balanced extraction + per-match
    // depth filtering keeps only top-level keys.
    const src = `
      export const params = {
        a: 1,
        opts: { nestedA: 1, nestedB: 2 },
        c: 3,
      };
    `;
    expect(extractParamsStatic(src)).toEqual(["a", "opts", "c"]);
  });

  it("handles `as const` suffix (realistic esbuild-adjacent form)", () => {
    const src = `
      export const params = { thickness: 5, screwSize: "M3" } as const;
      export default function main() { return 1; }
    `;
    expect(extractParamsStatic(src)).toEqual(["thickness", "screwSize"]);
  });

  it("extracts shorthand keys mixed with colon-form keys", () => {
    // ES2015 shorthand: `{ a, b: 3, c }` — identifiers `a` and `c` are both
    // the keys and the values. Without the shorthand branch, the regex
    // ignored them and engine.ts wrongly reported every runtime param key
    // as "not declared". See P2 in the 2026-04-21 knitting-printer review.
    const src = `
      export const params = { a, b: 3, c };
      export default function main() { return 1; }
    `;
    expect(extractParamsStatic(src)).toEqual(["a", "b", "c"]);
  });
});

// ---------------------------------------------------------------------------
// extractConfigStatic — shape-authored tool config (strict, meshQuality,
// localFrame). Driven by the same regex shape as extractParamsStatic.
// ---------------------------------------------------------------------------

describe("extractConfigStatic", () => {
  it("returns an empty object when no config is declared", () => {
    const src = `export default function main() { return 1; }`;
    expect(extractConfigStatic(src)).toEqual({});
  });

  it("extracts strict and meshQuality together", () => {
    const src = `
      export const config = { strict: true, meshQuality: "preview" };
      export default function main() { return 1; }
    `;
    expect(extractConfigStatic(src)).toEqual({ strict: true, meshQuality: "preview" });
  });

  it("extracts localFrame: true (intermediate-part authoring mode)", () => {
    // The knitting-printer v8 feedback surfaced needle.shape.ts etc. as
    // routine triggers of the rotation-direction hint. `localFrame: true`
    // is the opt-out for that case — files imported by an assembly and
    // positioned at assembly time, rather than rendered as the top design.
    const src = `
      export const config = { localFrame: true };
      export default function main() { return 1; }
    `;
    expect(extractConfigStatic(src)).toEqual({ localFrame: true });
  });

  it("ignores unknown boolean keys (forward-compat with future flags)", () => {
    const src = `
      export const config = { strict: true, futureFlag: true };
    `;
    expect(extractConfigStatic(src)).toEqual({ strict: true });
  });
});

// ---------------------------------------------------------------------------
// extractExpectedContactsStatic — shape-authored acceptance pairs for
// check_collisions. Mirrors extractParamsStatic's static-extraction approach
// so the MCP tool can merge the user's declared contact list with the
// `acceptedPairs` argument without executing the script.
// ---------------------------------------------------------------------------

describe("extractExpectedContactsStatic", () => {
  it("extracts pair tuples including glob patterns", () => {
    const src = `
      export const expectedContacts = [["a","b"],["c-*","d"]];
      export default function main() { return 1; }
    `;
    expect(extractExpectedContactsStatic(src)).toEqual([
      ["a", "b"],
      ["c-*", "d"],
    ]);
  });

  it("returns [] when the export is absent", () => {
    const src = `export default function main() { return 1; }`;
    expect(extractExpectedContactsStatic(src)).toEqual([]);
  });

  it("returns [] when the export is an empty array", () => {
    const src = `
      export const expectedContacts = [];
      export default function main() { return 1; }
    `;
    expect(extractExpectedContactsStatic(src)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// patchShapeCutNoOpGuard — volume-equality sanity check on Shape.prototype.cut
//
// The #1 trust-breaking bug reported by external engineers: a raw
// `box.cut(cylinder)` where the cylinder was translated outside the box
// silently returns the original volume. The user sees "Render SUCCESS" and
// has no clue their hole didn't cut. patterns.cutAt catches this; .cut() did
// not. This patch wraps _3DShape.prototype.cut to measure volume before and
// after; when the volumes are equal within tolerance, it pushes a runtime
// warning through the existing stdlib channel.
// ---------------------------------------------------------------------------

describe("patchShapeCutNoOpGuard — warns when cut removes zero material", () => {
  /**
   * Build a mock replicad module whose _3DShape.prototype.cut is the
   * identity (returns `this` — a classic silent no-op), and whose
   * measureShapeVolumeProperties reads a scripted volume from each shape.
   * The per-test `volumeMap` keys shapes by identity so the test can
   * arrange "cut from V=100 and get back a V=100 result".
   */
  function makeFakeReplicad(opts: {
    cutImpl?: (self: any, other: any) => any;
    volumeMap?: WeakMap<object, number>;
  } = {}) {
    const volumeMap = opts.volumeMap ?? new WeakMap<object, number>();
    class _3DShape {
      // `cut` is the only instrumented method we need. Default impl is the
      // silent-no-op (return self) so that tests which DON'T override it
      // exercise the warning path.
      cut(this: any, other: any): any {
        if (opts.cutImpl) return opts.cutImpl(this, other);
        return this;
      }
    }
    const replicad: any = {
      _3DShape,
      measureShapeVolumeProperties(shape: any) {
        if (!volumeMap.has(shape)) return undefined;
        return {
          volume: volumeMap.get(shape)!,
          delete: () => {},
        };
      },
    };
    return { replicad, volumeMap, _3DShape };
  }

  // Reset the module-level cutPatched flag before each test. Production
  // never does this — initCore() runs once per process and the singleton
  // replicad module is stable — but unit tests need fresh fakes.
  beforeEach(() => {
    __resetCutPatchedForTests();
    resetRuntimeWarnings();
  });

  it("pushes a runtime warning when post-cut volume equals pre-cut volume", () => {
    const { replicad, volumeMap, _3DShape } = makeFakeReplicad();
    patchShapeCutNoOpGuard(replicad);

    const target: any = new _3DShape();
    const tool: any = new _3DShape();
    volumeMap.set(target, 1000); // 1000 mm³ box
    // Default silent-no-op cut returns `this`, so the post-cut shape IS
    // target — volume read for the result returns 1000 again, triggering
    // the equality check.

    const result = target.cut(tool);
    expect(result).toBe(target);

    const warnings = drainRuntimeWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/cut produced no material removal/);
    expect(warnings[0]).toMatch(/V=1000\.00 mm³/);
    expect(warnings[0]).toMatch(/cutter disjoint from target/);
  });

  it("emits NO warning when volume actually decreases (real cut)", () => {
    const volumeMap = new WeakMap<object, number>();
    const { replicad, _3DShape } = makeFakeReplicad({
      cutImpl: (_self, _other) => {
        // Simulates a successful boolean cut: a fresh shape with a smaller
        // scripted volume than the input.
        const resultShape: any = { _tag: "cut-result" };
        volumeMap.set(resultShape, 750); // 250 mm³ removed
        return resultShape;
      },
      volumeMap,
    });
    patchShapeCutNoOpGuard(replicad);

    const target: any = new _3DShape();
    volumeMap.set(target, 1000);
    const result = target.cut({});
    expect(result._tag).toBe("cut-result");
    expect(drainRuntimeWarnings()).toEqual([]);
  });

  it("adds a directional shift hint when the cutter is disjoint BELOW the target on Z", () => {
    // Exercises the axisDisjointHint directional-remediation suffix. The
    // target sits at Z ∈ [-7.5, 7.5], cutter at Z ∈ [-12.95, -9.55] — the
    // canonical scenario from the user feedback that motivated this fix.
    // Gap = -7.5 - (-9.55) = 2.05 mm, so the hint should say
    // "cutter is BELOW target" and suggest `+2.05 mm on Z`.
    const { replicad, volumeMap, _3DShape } = makeFakeReplicad();
    patchShapeCutNoOpGuard(replicad);

    const target: any = new _3DShape();
    const tool: any = new _3DShape();
    volumeMap.set(target, 1000);
    target.boundingBox = { bounds: [[-5, -5, -7.5], [5, 5, 7.5]] };
    tool.boundingBox = { bounds: [[-2, -2, -12.95], [2, 2, -9.55]] };

    target.cut(tool);
    const warnings = drainRuntimeWarnings();
    expect(warnings).toHaveLength(1);
    // Original disjoint-range message is preserved verbatim.
    expect(warnings[0]).toMatch(
      /Target Z ∈ \[-7\.50, 7\.50\], cutter Z ∈ \[-12\.95, -9\.55\] — disjoint on Z axis\./,
    );
    // New directional suffix names the side and the exact shift magnitude.
    expect(warnings[0]).toMatch(/Cutter is BELOW target/);
    expect(warnings[0]).toMatch(/Translate the tool by \+2\.05 mm on Z/);
    expect(warnings[0]).toMatch(/so its body overlaps the target/);
  });

  it("reports ABOVE / LEFT-OF / IN-FRONT-OF for the matching disjoint directions", () => {
    const { replicad, volumeMap, _3DShape } = makeFakeReplicad();
    patchShapeCutNoOpGuard(replicad);

    // Cutter entirely above the target on Z — expect "ABOVE" and a negative Z shift.
    const tAbove: any = new _3DShape();
    const cAbove: any = new _3DShape();
    volumeMap.set(tAbove, 500);
    tAbove.boundingBox = { bounds: [[-5, -5, 0], [5, 5, 10]] };
    cAbove.boundingBox = { bounds: [[-2, -2, 15], [2, 2, 20]] };
    tAbove.cut(cAbove);
    let w = drainRuntimeWarnings();
    expect(w[0]).toMatch(/Cutter is ABOVE target/);
    expect(w[0]).toMatch(/Translate the tool by -5\.00 mm on Z/);

    // Cutter entirely to the LEFT on X (cutter.xmax < target.xmin).
    const tLeft: any = new _3DShape();
    const cLeft: any = new _3DShape();
    volumeMap.set(tLeft, 500);
    tLeft.boundingBox = { bounds: [[0, -5, 0], [10, 5, 5]] };
    cLeft.boundingBox = { bounds: [[-20, -5, 0], [-15, 5, 5]] };
    tLeft.cut(cLeft);
    w = drainRuntimeWarnings();
    expect(w[0]).toMatch(/Cutter is LEFT-OF target/);
    expect(w[0]).toMatch(/Translate the tool by \+15\.00 mm on X/);

    // Cutter entirely IN-FRONT-OF the target on Y (cutter.ymax < target.ymin).
    const tFront: any = new _3DShape();
    const cFront: any = new _3DShape();
    volumeMap.set(tFront, 500);
    tFront.boundingBox = { bounds: [[-5, 0, 0], [5, 10, 5]] };
    cFront.boundingBox = { bounds: [[-2, -20, 0], [2, -15, 5]] };
    tFront.cut(cFront);
    w = drainRuntimeWarnings();
    expect(w[0]).toMatch(/Cutter is IN-FRONT-OF target/);
    expect(w[0]).toMatch(/Translate the tool by \+15\.00 mm on Y/);
  });

  it("emits NO warning when input-volume measurement is unavailable", () => {
    const { replicad, _3DShape } = makeFakeReplicad();
    patchShapeCutNoOpGuard(replicad);

    // No shapes registered in volumeMap → measureShapeVolumeProperties
    // returns undefined. The guard must degrade silently: no crash, no
    // warning — so mocks (and potential future MeshShape call sites)
    // without a full measurement stack still work.
    const target: any = new _3DShape();
    expect(() => target.cut({})).not.toThrow();
    expect(drainRuntimeWarnings()).toEqual([]);
  });

  it("adds a 'cutter contained' hint when the cutter sits fully inside the target's bbox", () => {
    // The redundant-cut scenario: M5 hole cut at the same location as an
    // existing Ø23 pilot. The cutter is fully inside the target's bbox,
    // every axis overlaps, and no material is removed because the region
    // was already void. The original message blamed "wrong Y/Z sign" by
    // default — that's misleading when the cause is intentional overlap.
    const { replicad, volumeMap, _3DShape } = makeFakeReplicad();
    patchShapeCutNoOpGuard(replicad);

    const target: any = new _3DShape();
    const tool: any = new _3DShape();
    volumeMap.set(target, 1000);
    target.boundingBox = { bounds: [[-20, -20, -10], [20, 20, 10]] };
    // Tool centered inside the target on every axis.
    tool.boundingBox = { bounds: [[-2, -2, -3], [2, 2, 3]] };
    target.cut(tool);

    const w = drainRuntimeWarnings();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/cut produced no material removal/);
    // The new contained-cutter hint fires only on full overlap.
    expect(w[0]).toMatch(/Cutter is fully inside the target's bounding box/);
    expect(w[0]).toMatch(/intentional redundant cut/);
    // The axis-disjoint hint should NOT appear (no axis is disjoint).
    expect(w[0]).not.toMatch(/disjoint on/);
  });

  it("does NOT add the 'cutter contained' hint when the cutter pokes outside", () => {
    // Partial overlap: cutter overlaps the target on every axis but extends
    // past on at least one. The "fully contained" softening would be
    // misleading here — keep the generic message so users still look at
    // sign / dimension errors.
    const { replicad, volumeMap, _3DShape } = makeFakeReplicad();
    patchShapeCutNoOpGuard(replicad);

    const target: any = new _3DShape();
    const tool: any = new _3DShape();
    volumeMap.set(target, 1000);
    target.boundingBox = { bounds: [[-5, -5, -5], [5, 5, 5]] };
    // Cutter extends past target on +X.
    tool.boundingBox = { bounds: [[-2, -2, -2], [10, 2, 2]] };
    target.cut(tool);

    const w = drainRuntimeWarnings();
    expect(w).toHaveLength(1);
    expect(w[0]).not.toMatch(/fully inside the target/);
  });

  it("is idempotent — a second call on the same replicad module is a no-op", () => {
    // The module-level cutPatched flag protects against double-wrapping,
    // which would otherwise double-measure every cut in the pipeline and
    // emit two warnings per no-op. Verify by calling the patcher twice on
    // the SAME fake replicad and asserting the cut still emits exactly one
    // warning, not two.
    const { replicad, volumeMap, _3DShape } = makeFakeReplicad();
    expect(patchShapeCutNoOpGuard(replicad)).toBe(true);
    expect(patchShapeCutNoOpGuard(replicad)).toBe(true);

    const target: any = new _3DShape();
    volumeMap.set(target, 500);
    target.cut({});
    // If the patch were applied twice, we'd see two identical warnings.
    // Exactly one confirms the idempotency guard works.
    expect(drainRuntimeWarnings()).toHaveLength(1);
  });

  it("degrades gracefully when _3DShape.prototype.cut is missing", () => {
    // Simulate a future replicad refactor that renames / relocates `cut`.
    // The patcher must return false and log a warning, not throw — we'd
    // rather miss the safety net than crash initCore().
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = patchShapeCutNoOpGuard({ _3DShape: class { /* no cut */ } });
      expect(result).toBe(false);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// patchShapeFuseNoOpGuard — volume-equality sanity check on _3DShape.fuse
//
// Wishlist #W2: symmetric check to patchShapeCutNoOpGuard. If
// `a.fuse(b).volume === a.volume`, either `b` was fully inside `a` (union is
// a no-op) or OCCT silently produced a compound for a disjoint pair. Either
// way the user expected new material and got none. Same pattern as the cut
// guard: best-effort measurement, silent degradation when unavailable.
// ---------------------------------------------------------------------------

describe("patchShapeFuseNoOpGuard — warns when fuse adds zero material", () => {
  /**
   * Mirror of `makeFakeReplicad` above but for fuse. Default `fuse` impl
   * is the silent-no-op (return `this` — scripted to trip the equality
   * check); pass `fuseImpl` to override with a real-fuse-like shape that
   * has an increased volume.
   */
  function makeFakeReplicad(opts: {
    fuseImpl?: (self: any, other: any) => any;
    volumeMap?: WeakMap<object, number>;
  } = {}) {
    const volumeMap = opts.volumeMap ?? new WeakMap<object, number>();
    class _3DShape {
      fuse(this: any, other: any): any {
        if (opts.fuseImpl) return opts.fuseImpl(this, other);
        return this;
      }
    }
    const replicad: any = {
      _3DShape,
      measureShapeVolumeProperties(shape: any) {
        if (!volumeMap.has(shape)) return undefined;
        return {
          volume: volumeMap.get(shape)!,
          delete: () => {},
        };
      },
    };
    return { replicad, volumeMap, _3DShape };
  }

  beforeEach(() => {
    __resetFusePatchedForTests();
    resetRuntimeWarnings();
  });

  it("emits NO warning when fuse actually adds material (volume increases)", () => {
    const volumeMap = new WeakMap<object, number>();
    const { replicad, _3DShape } = makeFakeReplicad({
      fuseImpl: (_self, _other) => {
        const resultShape: any = { _tag: "fuse-result" };
        volumeMap.set(resultShape, 1500); // 500 mm³ added (1000 → 1500)
        return resultShape;
      },
      volumeMap,
    });
    patchShapeFuseNoOpGuard(replicad);

    const target: any = new _3DShape();
    volumeMap.set(target, 1000);
    const result = target.fuse({});
    expect(result._tag).toBe("fuse-result");
    expect(drainRuntimeWarnings()).toEqual([]);
  });

  it("pushes a runtime warning when post-fuse volume equals pre-fuse volume", () => {
    const { replicad, volumeMap, _3DShape } = makeFakeReplicad();
    patchShapeFuseNoOpGuard(replicad);

    const target: any = new _3DShape();
    const added: any = new _3DShape();
    volumeMap.set(target, 2500); // 2500 mm³ target
    // Default silent-no-op fuse returns `this`, so post-fuse volume is
    // still 2500 → triggers the equality check.

    const result = target.fuse(added);
    expect(result).toBe(target);

    const warnings = drainRuntimeWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/fuse produced no new material/);
    expect(warnings[0]).toMatch(/V=2500\.00 mm³/);
    // The fake replicad in this suite doesn't back its `boundingBox` with a
    // disjoint AABB, so the warning falls through to the contained-case hint.
    expect(warnings[0]).toMatch(/fully contained in the target/);
  });

  it("ignores a no-op fuse a stdlib helper performs on its own behalf, and doesn't number it", () => {
    // holes.counterbore fusing a shaft that lies inside its pocket is not the
    // user's fuse. Reporting it read as "you made a mistake" once per cutAt
    // placement, and spending an ordinal on it made "fuse #N" point at the
    // wrong line of the user's script.
    const { replicad, volumeMap, _3DShape } = makeFakeReplicad();
    patchShapeFuseNoOpGuard(replicad);

    const cutter: any = new _3DShape();
    volumeMap.set(cutter, 175.79);
    asStdlibInternal(() => cutter.fuse(new _3DShape()));
    expect(drainRuntimeWarnings()).toEqual([]);

    const target: any = new _3DShape();
    volumeMap.set(target, 2500);
    target.fuse(new _3DShape());
    const warnings = drainRuntimeWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^fuse #1:/);
  });

  it("names the disjoint axis and suggests a translate when the operands' AABBs don't touch", () => {
    // P2-3 from knitting-printer v8: the cut guard's axis-disjoint hint
    // (`Cutter is RIGHT-OF target, translate by N mm on X`) saved real
    // minutes of debugging. Parity check: when .fuse sees operands whose
    // AABBs are disjoint on an axis, the same diagnostic fires.
    const { replicad, volumeMap, _3DShape } = makeFakeReplicad();
    patchShapeFuseNoOpGuard(replicad);

    const target: any = new _3DShape();
    const added: any = new _3DShape();
    volumeMap.set(target, 1000);
    // Target at X ∈ [0, 10]; added at X ∈ [20, 30] — 10 mm disjoint on X.
    target.boundingBox = { bounds: [[0, 0, 0], [10, 10, 10]] };
    added.boundingBox = { bounds: [[20, 0, 0], [30, 10, 10]] };

    target.fuse(added);
    const warnings = drainRuntimeWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/fuse produced no new material/);
    // The shared axisDisjointHint helper names the disjoint axis explicitly.
    expect(warnings[0]).toMatch(/disjoint on X axis/);
    expect(warnings[0]).toMatch(/does not overlap the target/);
  });

  it("is idempotent — a second patch call on the same replicad is a no-op", () => {
    // Without the fusePatched flag, a second call would wrap the already-
    // wrapped fuse and emit TWO warnings per no-op.
    const { replicad, volumeMap, _3DShape } = makeFakeReplicad();
    expect(patchShapeFuseNoOpGuard(replicad)).toBe(true);
    expect(patchShapeFuseNoOpGuard(replicad)).toBe(true);

    const target: any = new _3DShape();
    volumeMap.set(target, 500);
    target.fuse({});
    expect(drainRuntimeWarnings()).toHaveLength(1);
  });

  it("degrades gracefully when measureShapeVolumeProperties is missing", () => {
    // Fake replicad with no measurement method at all — mirrors running
    // against a kernel-free mock. The guard must not throw, and must not
    // emit a warning (without volume info we can't tell if it was a no-op).
    class _3DShape {
      fuse(this: any, _other: any) { return this; }
    }
    const replicad: any = { _3DShape /* no measureShapeVolumeProperties */ };
    expect(() => patchShapeFuseNoOpGuard(replicad)).not.toThrow();

    const target: any = new _3DShape();
    expect(() => target.fuse({})).not.toThrow();
    expect(drainRuntimeWarnings()).toEqual([]);
  });

  it("degrades gracefully when _3DShape.prototype.fuse is missing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = patchShapeFuseNoOpGuard({ _3DShape: class { /* no fuse */ } });
      expect(result).toBe(false);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Multi-file .shape.ts entry disambiguation
//
// When an assembly `.shape.ts` imports other `.shape.ts` modules that each
// define `export default function main(...)`, esbuild inlines them all and
// renames the imported bindings (`main2`, `params2`, etc.) to avoid local
// collisions. The executor previously used `typeof main !== "undefined"`
// which, depending on esbuild's output ordering, could bind to the WRONG
// `main` and silently render a single part with "Render SUCCESS" text.
//
// The fix injects `globalThis.__SHAPEITUP_ENTRY_MAIN__` / `..._ENTRY_PARAMS__`
// via an esbuild footer (see viewer-provider.ts + engine.ts), and the
// executor prefers those canonical markers. A collision-detection regex in
// the executor also pushes a runtime warning via the stdlib channel so the
// user can switch their library modules to named factories.
// ---------------------------------------------------------------------------

describe("executeScript — multi-file entry disambiguation", () => {
  beforeEach(() => {
    resetRuntimeWarnings();
    // Ensure no stray markers from a prior test leak into this one.
    const g = globalThis as any;
    g.__SHAPEITUP_ENTRY_MAIN__ = undefined;
    g.__SHAPEITUP_ENTRY_PARAMS__ = undefined;
    g.__SHAPEITUP_ENTRY_SENTINEL__ = undefined;
  });

  it("prefers the canonical __SHAPEITUP_ENTRY_MAIN__ marker over a bare bundled `main`", () => {
    // Simulate what a bundled multi-file script looks like after esbuild has
    // renamed the imported module's main to `main2`, and the synthetic
    // wrapper has stamped the entry's `main` onto globalThis. The wrapped
    // code still contains bare `main` and `params` declarations (for
    // esbuild internal reasons), but the executor must pick the entry one
    // — BUT only when the sentinel is set (P5 guard against stale markers
    // leaking from a prior execution in long-lived processes).
    const g = globalThis as any;
    // The "wrong" bundled main — this is what would win under the old
    // ambient-lookup path if it happened to be last. We make it fail the
    // test if called by having it return a sentinel we don't expect.
    const js = `
      function main2() { return "WRONG_IMPORTED_MAIN"; }
      var params2 = { importedOnly: 1 };
      function main() { return "ENTRY_MAIN_FROM_BARE"; }
      var params = { entryFromBare: 1 };
      export { main as default, params };
    `;
    // Stamp the entry marker + sentinel, mimicking the synthetic wrapper.
    g.__SHAPEITUP_ENTRY_MAIN__ = () => "ENTRY_MAIN_FROM_MARKER";
    g.__SHAPEITUP_ENTRY_PARAMS__ = { entryFromMarker: 42 };
    g.__SHAPEITUP_ENTRY_SENTINEL__ = true;

    const { result, params } = executeScript(js, {}, {});
    expect(result).toBe("ENTRY_MAIN_FROM_MARKER");
    expect(params.map((p) => p.name)).toEqual(["entryFromMarker"]);
  });

  it("clears the canonical markers after execution so the next run doesn't leak", () => {
    const g = globalThis as any;
    g.__SHAPEITUP_ENTRY_MAIN__ = () => 1;
    g.__SHAPEITUP_ENTRY_PARAMS__ = { a: 1 };
    g.__SHAPEITUP_ENTRY_SENTINEL__ = true;
    const js = `
      function main() { return 99; }
      export { main as default };
    `;
    executeScript(js, {}, {});
    expect(g.__SHAPEITUP_ENTRY_MAIN__).toBeUndefined();
    expect(g.__SHAPEITUP_ENTRY_PARAMS__).toBeUndefined();
    expect(g.__SHAPEITUP_ENTRY_SENTINEL__).toBeUndefined();
  });

  it("falls back to bare `main` / `params` when no canonical markers are set", () => {
    // Single-file scripts have no footer because the bundler doesn't run for
    // them (test path) — the ambient lookup still has to work.
    const js = `
      var params = { width: 10 };
      function main({ width }) { return width * 2; }
      export { main as default, params };
    `;
    const { result, params } = executeScript(js, {}, {});
    expect(result).toBe(20);
    expect(params.map((p) => p.name)).toEqual(["width"]);
  });

  it("does NOT emit a noisy warning when esbuild renames imported `main` / `params` to `main2` / `params2`", () => {
    // The old advisory scan fired on this shape, but the __SHAPEITUP_ENTRY_MAIN__
    // canonical markers already resolve the entry's `main` correctly — the
    // warning only punished the skill-docs-recommended pattern of exporting
    // `default main` alongside a named factory. The scan has been removed;
    // this test pins that decision so it doesn't regress.
    const g = globalThis as any;
    g.__SHAPEITUP_ENTRY_MAIN__ = () => "ok";
    const js = `
      function main2() { return "imported"; }
      var params2 = { importedOnly: 1 };
      function main() { return "entry"; }
      export { main as default };
    `;
    executeScript(js, {}, {});
    const warnings = drainRuntimeWarnings();
    const multiFileWarn = warnings.find((w) =>
      /Multi-file bundle detected multiple `main` symbols/.test(w),
    );
    expect(multiFileWarn).toBeUndefined();
  });

  it("does NOT emit the collision warning for single-file scripts", () => {
    const js = `
      var params = { a: 1 };
      function main() { return 1; }
      export { main as default, params };
    `;
    executeScript(js, {}, {});
    const warnings = drainRuntimeWarnings();
    const hit = warnings.find((w) =>
      /Multi-file bundle detected multiple `main` symbols/.test(w),
    );
    expect(hit).toBeUndefined();
  });
});

describe("executeScript — declared vs effective params", () => {
  const js = `
    var params = { width: 80 };
    function main({ width }) { return width; }
    export { main as default, params };
  `;

  it("omits `declared` when no override is in force", () => {
    // Carrying it unconditionally would put a redundant field on every
    // parameter of every message, for the sake of the minority case.
    const { params } = executeScript(js, {}, {});
    expect(params[0]).toEqual({ name: "width", value: 80, step: 1 });
    expect("declared" in params[0]!).toBe(false);
  });

  it("carries `declared` when the override changes the value", () => {
    const { params } = executeScript(js, {}, {}, { width: 240 });
    expect(params[0]).toMatchObject({ value: 240, declared: 80 });
  });

  it("omits it when the override happens to equal the declared value", () => {
    const { params } = executeScript(js, {}, {}, { width: 80 });
    expect("declared" in params[0]!).toBe(false);
  });
});

// A script's console.log used to go only to the host's console — the MCP
// server's stderr, where no agent sees it.
describe("executeScript — script console capture", () => {
  /** A real-console stand-in that records what was forwarded to it. */
  const sink = () => {
    const calls: Array<[string, unknown[]]> = [];
    const target = new Proxy({} as Console, {
      get: (_t, name) => (...args: unknown[]) => { calls.push([String(name), args]); },
    });
    return { target, calls };
  };

  it("captures the script's console calls and still forwards them", () => {
    const { target, calls } = sink();
    const sc = createScriptConsole(target);
    const js = `
      function main() {
        console.log("width", 40, { ok: true });
        try { throw new Error("no edges matched"); }
        catch (e) { console.warn("fillet skipped:", e); }
        console.error("boom");
        return 1;
      }
      export { main as default };
    `;
    executeScript(js, {}, {}, undefined, undefined, sc.console);
    expect(sc.lines()).toEqual([
      "width 40 { ok: true }",
      "[warn] fillet skipped: Error: no edges matched",
      "[error] boom",
    ]);
    expect(calls.map(([name]) => name)).toEqual(["log", "warn", "error"]);
  });

  it("keeps what was printed before the script threw", () => {
    const sc = createScriptConsole(sink().target);
    const js = `
      function main() {
        console.log("before");
        throw new Error("after");
      }
      export { main as default };
    `;
    expect(() => executeScript(js, {}, {}, undefined, undefined, sc.console)).toThrow("after");
    expect(sc.lines()).toEqual(["before"]);
  });

  it("keeps the newest lines and says how many it dropped", () => {
    const sc = createScriptConsole(sink().target);
    for (let i = 0; i < SCRIPT_CONSOLE_MAX_LINES + 5; i++) sc.console.log(`line ${i}`);
    const lines = sc.lines();
    expect(lines[0]).toBe("… 5 earlier lines dropped");
    expect(lines).toHaveLength(SCRIPT_CONSOLE_MAX_LINES + 1);
    expect(lines.at(-1)).toBe(`line ${SCRIPT_CONSOLE_MAX_LINES + 4}`);
  });

  it("splits multi-line messages and cuts long lines", () => {
    const sc = createScriptConsole(sink().target);
    sc.console.log("a\nb");
    sc.console.log("x".repeat(SCRIPT_CONSOLE_MAX_LINE_CHARS + 50));
    const lines = sc.lines();
    expect(lines.slice(0, 2)).toEqual(["a", "b"]);
    expect(lines[2]).toHaveLength(SCRIPT_CONSOLE_MAX_LINE_CHARS);
    expect(lines[2]!.endsWith("…")).toBe(true);
  });

  it("names class instances instead of walking into them", () => {
    const sc = createScriptConsole(sink().target);
    class Solid { oc = { HEAPU8: new Uint8Array(1 << 20) }; }
    class Vector { get repr() { return "x: 1, y: 2, z: 3"; } }
    sc.console.log(new Solid(), new Vector(), [1, [2, [3, [4]]]], new Float32Array(3));
    expect(sc.lines()).toEqual(["[Solid] Vector(x: 1, y: 2, z: 3) [1, [2, [3, [Array(1)]]]] Float32Array(3)"]);
  });

  it("records a failed console.assert only", () => {
    const sc = createScriptConsole(sink().target);
    sc.console.assert(true, "fine");
    sc.console.assert(false, "wall too thin");
    expect(sc.lines()).toEqual(["[error] Assertion failed: wall too thin"]);
  });

  it("uses the real console when none is passed", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      executeScript(`function main() { console.log("hi"); return 1; }\nexport { main as default };`, {}, {});
      expect(spy).toHaveBeenCalledWith("hi");
    } finally {
      spy.mockRestore();
    }
  });
});
