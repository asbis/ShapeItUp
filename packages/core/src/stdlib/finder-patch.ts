/**
 * ShapeItUp compatibility patches for Replicad's finders (EdgeFinder,
 * FaceFinder, and CornerFinder for 2D drawings): `.and()` and `.or()`.
 *
 * Replicad's `.and()` expects an array of predicate callbacks. But the natural
 * single-callback form `.inDirection("Z").and(e => e.containsPoint(p))` is
 * widely taught in docs and feels consistent with `.not()`. Without this patch
 * a single callback throws "findersList.forEach is not a function" from deep
 * inside Replicad. We coerce a single function argument to [fn] so both forms
 * work.
 *
 * Replicad has no `.or()` at all — its OR combinator is `.either([...])`. Our
 * docs taught `e.inDirection("X").or(e2 => e2.inDirection("Y"))`, which threw
 * "or is not a function"; a script that caught that error went on with no
 * fillet at all. `.or()` now exists and means what that line reads as: the
 * chain so far OR the callback. That is NOT `either([fn])` appended to the
 * chain — `either` adds one more AND-ed filter, so
 * `e.inDirection("X").either([e2 => e2.inDirection("Y")])` keeps edges that are
 * both X and Y, i.e. none.
 *
 * The patches are idempotent — applying them twice is a no-op thanks to the
 * `__shapeitupPatched` sentinel — and safe to call before OCCT is loaded: we
 * only mutate class prototypes, which exist on the replicad module at import
 * time.
 */

import * as replicad from "replicad";

let patched = false;

// CornerFinder shares the Finder base (same `filters` list, same `either`), so
// it gets the same combinators — the bundled typings declare them on that base.
const FINDER_CLASSES = ["EdgeFinder", "FaceFinder", "CornerFinder"];

/**
 * Patch each finder class's `.and` in-place to accept a single callback in
 * addition to the documented array form. Idempotent.
 *
 * Exported so tests can invoke it against a mock replicad module, but the
 * stdlib auto-applies it at module load via {@link ensureFinderPatched}.
 */
export function patchFinderAnd(mod: any): void {
  for (const name of FINDER_CLASSES) {
    const Klass = mod?.[name];
    if (!Klass?.prototype) continue;
    const originalAnd = Klass.prototype.and;
    if (!originalAnd || (originalAnd as any).__shapeitupPatched) continue;
    Klass.prototype.and = function patchedAnd(findersList: any) {
      if (typeof findersList === "function") {
        return originalAnd.call(this, [findersList]);
      }
      return originalAnd.call(this, findersList);
    };
    (Klass.prototype.and as any).__shapeitupPatched = true;
  }
}

/**
 * Add `.or()` to each finder class. Takes a callback or an array of callbacks,
 * like the patched `.and()`.
 *
 * `a.b.or(c)` keeps what `a.b` keeps OR what `c` keeps, and filters chained
 * after it AND with that union. On a bare finder there is no chain to OR with,
 * so `e.or([f, g])` is exactly `e.either([f, g])`.
 *
 * Built on Replicad's own `either`: the filters gathered so far move into one
 * of its branches. Left alone if Replicad ever ships an `or` of its own.
 */
export function patchFinderOr(mod: any): void {
  for (const name of FINDER_CLASSES) {
    const Klass = mod?.[name];
    if (!Klass?.prototype || typeof Klass.prototype.either !== "function") continue;
    if (typeof Klass.prototype.or === "function") continue;
    Klass.prototype.or = function patchedOr(findersList: any) {
      const list = typeof findersList === "function" ? [findersList] : findersList;
      if (!Array.isArray(list)) {
        throw new TypeError(
          `${name}.or() takes a callback, e.g. .or(e => e.inDirection("Y")), or an array of them — got ${typeof findersList}.`,
        );
      }
      const chainSoFar = this.filters;
      if (!Array.isArray(chainSoFar) || chainSoFar.length === 0) {
        return this.either(list);
      }
      this.filters = [];
      try {
        return this.either([
          (f: any) => {
            f.filters = chainSoFar;
            return f;
          },
          ...list,
        ]);
      } catch (e) {
        this.filters = chainSoFar;
        throw e;
      }
    };
    (Klass.prototype.or as any).__shapeitupPatched = true;
  }
}

/**
 * Apply the finder `.and()` / `.or()` patches exactly once per process. Called
 * from `stdlib/index.ts` at module load — the replicad module is a singleton,
 * so patching the class prototypes once covers every subsequent Shape3D call.
 */
export function ensureFinderPatched(): void {
  if (patched) return;
  patched = true;
  patchFinderAnd(replicad);
  patchFinderOr(replicad);
}
