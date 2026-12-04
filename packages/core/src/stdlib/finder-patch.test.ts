/**
 * The finder `.and()` / `.or()` patches against real OCCT edges, faces and
 * drawing corners.
 *
 * A 10 x 20 x 30 box has 12 edges, four along each axis, and 6 faces, so every
 * expected count below can be checked by hand.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { loadOCCTForTest } from "../testing/occt.js";
import { ensureFinderPatched, patchFinderOr } from "./finder-patch.js";

let rc: typeof import("replicad");
let box: any;

beforeAll(async () => {
  const oc = await loadOCCTForTest();
  rc = await import("replicad");
  rc.setOC(oc);
  ensureFinderPatched();
  // Centred on X/Y, z from 0 to 30.
  box = rc.makeBaseBox(10, 20, 30);
}, 120_000);

const edges = () => new (rc as any).EdgeFinder();
const faces = () => new (rc as any).FaceFinder();

describe("EdgeFinder/FaceFinder .or()", () => {
  it("keeps what the chain keeps OR what the callback keeps — the documented example", () => {
    expect(edges().inDirection("X").find(box)).toHaveLength(4);
    expect(edges().inDirection("X").or((e: any) => e.inDirection("Y")).find(box)).toHaveLength(8);
  });

  it("is not either([fn]) appended to the chain, which ANDs", () => {
    // Why the patch can't just forward to either: this is X AND Y.
    expect(edges().inDirection("X").either([(e: any) => e.inDirection("Y")]).find(box)).toHaveLength(0);
  });

  it("takes an array of callbacks", () => {
    const all = edges()
      .inDirection("X")
      .or([(e: any) => e.inDirection("Y"), (e: any) => e.inDirection("Z")])
      .find(box);
    expect(all).toHaveLength(12);
  });

  it("ANDs filters chained after it with the union", () => {
    // Top face: two X edges and two Y edges at z = 30.
    const top = edges().inDirection("X").or((e: any) => e.inDirection("Y")).inPlane("XY", 30).find(box);
    expect(top).toHaveLength(4);
  });

  it("on a bare finder is either()", () => {
    expect(edges().or((e: any) => e.inDirection("Z")).find(box)).toHaveLength(4);
  });

  it("works on FaceFinder", () => {
    const caps = faces().inPlane("XY", 0).or((f: any) => f.inPlane("XY", 30)).find(box);
    expect(caps).toHaveLength(2);
  });

  it("works inside a fillet/chamfer callback, as the API reference shows it", () => {
    const before = rc.measureShapeVolumeProperties(box).volume;
    const chamfered = box.chamfer(0.5, (e: any) => e.inDirection("X").or((e2: any) => e2.inDirection("Y")));
    const after = rc.measureShapeVolumeProperties(chamfered).volume;
    // A 0.5 mm chamfer removes 0.125 mm³ per mm of edge. X edges alone are
    // 4 x 10 mm (5 mm³), Y edges alone 4 x 20 mm (10 mm³); both together
    // remove 15 mm³, a little less where they meet at the corners.
    expect(before - after).toBeGreaterThan(14);
    expect(before - after).toBeLessThanOrEqual(15.001);
  });

  it("says what it takes when given something else", () => {
    expect(() => edges().inDirection("X").or(42)).toThrow(/EdgeFinder\.or\(\) takes a callback/);
  });

  it("leaves an existing or() alone and is idempotent", () => {
    const own = function or() {};
    class EdgeFinder {
      either() {}
    }
    (EdgeFinder.prototype as any).or = own;
    patchFinderOr({ EdgeFinder });
    expect((EdgeFinder.prototype as any).or).toBe(own);

    const real = (rc as any).EdgeFinder.prototype.or;
    patchFinderOr(rc);
    expect((rc as any).EdgeFinder.prototype.or).toBe(real);
  });
});

describe("CornerFinder .or()", () => {
  it("rounds two opposite corners of a drawing", () => {
    // 10 x 20 rectangle centred on the origin; a r2 fillet on a square corner
    // removes r² (1 - π/4) of area. Two corners, extruded 1 mm.
    const plate = rc
      .drawRectangle(10, 20)
      .fillet(2, (c: any) => c.atPoint([5, 10]).or((c2: any) => c2.atPoint([-5, -10])))
      .sketchOnPlane("XY")
      .extrude(1);
    const removed = 200 - rc.measureShapeVolumeProperties(plate as any).volume;
    expect(removed).toBeCloseTo(2 * 4 * (1 - Math.PI / 4), 3);
  });
});

describe("EdgeFinder .and() with a single callback", () => {
  it("still works next to .or()", () => {
    const oneVertical = edges().inDirection("Z").and((e: any) => e.containsPoint([5, 10, 15])).find(box);
    expect(oneVertical).toHaveLength(1);
  });
});
