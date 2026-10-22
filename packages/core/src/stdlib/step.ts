/**
 * Load an existing STEP file into a script, synchronously.
 *
 * The bundlers load `.step` / `.stp` imports as bytes (see
 * `SHAPE_BUNDLE_LOADERS` in `@shapeitup/shared`), so a script can write
 *
 *   import part from "./input.step";
 *   import { importStep } from "shapeitup";
 *   export default function main() {
 *     return importStep(part).cut(makeCylinder(3, 50).translate(10, 5, -1));
 *   }
 *
 * Replicad ships `importSTEP(blob)`, but it is async — only because it awaits
 * `blob.arrayBuffer()` — and the executor calls `main()` synchronously, so a
 * Promise can never reach the renderer. Everything after reading the bytes is
 * synchronous OCCT, which is what this does: write the bytes to the Emscripten
 * FS, read them with `STEPControl_Reader`, transfer the roots, cast the result.
 */
import {
  CompSolid,
  Compound,
  Shell,
  Solid,
  cast,
  compoundShapes,
  getOC,
  type AnyShape,
  type Shape3D,
} from "replicad";

/** What `importStep` accepts: the imported bytes, or the file's text. */
export type StepSource = Uint8Array | ArrayBuffer | string;

const HOW_TO_IMPORT =
  `Import the file so the bundler inlines its bytes, then pass those:\n` +
  `  import part from "./input.step";\n` +
  `  import { importStep } from "shapeitup";\n` +
  `  export default function main() { return importStep(part); }`;

/** Every STEP file (ISO 10303-21) opens with this keyword. */
const STEP_MAGIC = "ISO-10303-21";

let importCount = 0;

function toBytes(source: StepSource): Uint8Array {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (typeof source === "string") {
    // A path is the likely mistake here, and OCCT's answer to one is a bare
    // "read failed". Only text that is itself a STEP file is accepted.
    if (!source.trimStart().startsWith(STEP_MAGIC)) {
      throw new Error(
        `importStep() got a string that is not STEP file content` +
          ` (${JSON.stringify(source.slice(0, 40))}). It takes the file's bytes, not its path.\n` +
          HOW_TO_IMPORT,
      );
    }
    return new TextEncoder().encode(source);
  }
  const s = source as any;
  if (s && typeof s.arrayBuffer === "function") {
    throw new Error(
      `importStep() got a Blob/File. A Blob can only be read asynchronously, and main() runs synchronously.\n` +
        HOW_TO_IMPORT,
    );
  }
  throw new Error(
    `importStep() expects the STEP file's bytes (a Uint8Array), got ${s === null ? "null" : typeof s}.\n` +
      HOW_TO_IMPORT,
  );
}

const is3D = (shape: AnyShape): shape is Shape3D =>
  shape instanceof Solid ||
  shape instanceof Compound ||
  shape instanceof Shell ||
  shape instanceof CompSolid;

function looksLikeStep(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.subarray(0, 256)).replace(/^﻿/, "");
  return head.trimStart().startsWith(STEP_MAGIC);
}

/**
 * Read a STEP file into a shape. Synchronous, so it works inside `main()`.
 *
 * Lengths come back in millimetres whatever unit the file was written in —
 * OCCT converts on transfer. A file with one body returns that `Solid`; a file
 * with several returns a `Compound`, which `.cut()` / `.fuse()` accept as is.
 * A file holding only a surface comes back as a `Shell`, and one holding only
 * curves as a `Compound` of edges, so the result is always a `Shape3D`.
 *
 * @param source the file's bytes — `import part from "./input.step"` gives you
 *   these — or the STEP text itself.
 */
export function importStep(source: StepSource): Shape3D {
  const bytes = toBytes(source);
  if (bytes.byteLength === 0) {
    throw new Error(`importStep(): the STEP file is empty.`);
  }

  const oc = getOC() as any;
  // Unique per call: two imports in one script must not share a path.
  const path = `/shapeitup-import-${++importCount}.step`;
  oc.FS.writeFile(path, bytes);

  const reader = new oc.STEPControl_Reader_1();
  const progress = new oc.Message_ProgressRange_1();
  let root: any;
  try {
    const status = reader.ReadFile(path);
    if (status !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) {
      throw new Error(
        looksLikeStep(bytes)
          ? `importStep(): OpenCascade could not parse this STEP file (status ${status?.value ?? "unknown"}).`
          : `importStep(): the data is not a STEP file — it does not start with "${STEP_MAGIC}". ` +
              `Only STEP (.step / .stp) is supported.`,
      );
    }
    reader.TransferRoots(progress);
    root = reader.OneShape();
    if (root.IsNull()) {
      throw new Error(`importStep(): the STEP file parsed, but contains no shape OpenCascade can transfer.`);
    }
    // `cast` wraps a fresh downcast handle, so `root` is ours to free.
    const shape = cast(root);
    // OCCT already returns a Shell for a lone face and a Compound for curves;
    // `cast` is typed AnyShape, so anything else is wrapped to keep that true.
    return is3D(shape) ? shape : (compoundShapes([shape]) as Shape3D);
  } finally {
    try {
      oc.FS.unlink(path);
    } catch {
      // Already gone — nothing to free.
    }
    root?.delete();
    progress.delete();
    reader.delete();
  }
}
