import { describe, expect, it } from "vitest";
import {
  buildSyntheticShapeEntry,
  isOptionalReexportWarning,
  SHAPE_BUNDLE_LOADERS,
  shapeBundleOptions,
} from "./bundle-spec.js";

// esbuild's text for an import the wrapper makes that the user's file doesn't
// satisfy, e.g. `export const sim = __shapeitup_entry__.sim;`.
const warning = (name: string) =>
  `Import "${name}" will always be undefined because there is no matching export in "bracket.shape.ts"`;

describe("isOptionalReexportWarning", () => {
  it("covers every optional name the synthetic wrapper re-exports", () => {
    const wrapper = buildSyntheticShapeEntry("/tmp/bracket.shape.ts");
    const names = [...wrapper.matchAll(/^export const (\w+) =/gm)].map((m) => m[1]);
    expect(names).toContain("sim");
    for (const name of names) {
      expect(isOptionalReexportWarning(warning(name)), name).toBe(true);
    }
  });

  it("keeps the same warning for a user's own missing import", () => {
    expect(isOptionalReexportWarning(warning("bracketWidth"))).toBe(false);
    expect(isOptionalReexportWarning(warning("simulate"))).toBe(false);
  });
});

describe("SHAPE_BUNDLE_LOADERS", () => {
  it("loads STEP files as bytes, in both cases esbuild distinguishes", () => {
    for (const ext of [".step", ".stp", ".STEP", ".STP"]) {
      expect(SHAPE_BUNDLE_LOADERS[ext as keyof typeof SHAPE_BUNDLE_LOADERS], ext).toBe("binary");
    }
  });

  it("is what shapeBundleOptions passes to esbuild", () => {
    const opts = shapeBundleOptions("/tmp/part.shape.ts", "/tmp", (a, b) => `${a}/${b}`);
    expect(opts.loader).toEqual(SHAPE_BUNDLE_LOADERS);
  });
});
