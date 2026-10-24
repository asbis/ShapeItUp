/**
 * Write shapes to a STEP file — replicad's `exportSTEP`, minus its double free.
 *
 * Replicad's version (replicad.js, `exportSTEP`) does
 *
 *   const r = GCWithScope();
 *   const session = r(new oc.XSControl_WorkSession());
 *   const writer = r(new oc.STEPCAFControl_Writer_2(
 *     r(new oc.Handle_XSControl_WorkSession_2(session)), false));
 *
 * The session is a Standard_Transient, so the Handle — and the writer, which
 * keeps a copy of it — own it by refcount. `r(session)` also queues a direct
 * `session.delete()` for when the scope is garbage-collected. All three run
 * from replicad's FinalizationRegistry, in whatever order V8 picks: whichever
 * frees the session second frees it twice. That shows up as "function
 * signature mismatch" or "table index is out of bounds" in the finalizer (the
 * session's vtable is already gone) and, a few allocations later, as "memory
 * access out of bounds" in whatever OCCT call comes next. It lands whenever GC
 * runs, so it hits the call AFTER an export, not the export.
 *
 * Here every object has exactly one owner: transients are reached only
 * through their Handle, and everything is deleted before returning, in an
 * order that never touches freed memory. Nothing is left for GC to free.
 * The output matches replicad's: same writer settings, names and colours.
 */

/** One part of the file. The same shape `exportSTEP` takes. */
export interface StepPart {
  shape: { wrapped: unknown };
  name?: string;
  /** Hex, `#rgb` or `#rrggbb`. Defaults to replicad's `#f00`. */
  color?: string;
  alpha?: number;
}

export interface StepUnits {
  unit?: string;
  modelUnit?: string;
}

interface Deletable {
  delete(): void;
}

/** Emscripten FS path the writer goes through. Unlinked before returning. */
const STEP_FILE = "shapeitup-export.step";

/** Write `parts` as one STEP file and return its bytes. */
export function writeStep(
  oc: any,
  parts: StepPart[],
  { unit, modelUnit }: StepUnits = {},
): Uint8Array<ArrayBuffer> {
  // Deleted last-in-first-out, so the writer goes before the session it holds
  // and every label and attribute handle before the document they live in.
  const owned: Deletable[] = [];
  const own = <T extends Deletable>(value: T): T => {
    owned.push(value);
    return value;
  };
  const text = (s: string) => own(new oc.TCollection_ExtendedString_2(s, true));

  try {
    const doc = own(new oc.Handle_TDocStd_Document_2(new oc.TDocStd_Document(text("XmlOcaf"))));
    oc.XCAFDoc_ShapeTool.SetAutoNaming(false);
    const mainLabel = own(doc.get().Main());
    const shapeTool = own(oc.XCAFDoc_DocumentTool.ShapeTool(mainLabel)).get();
    const colorTool = own(oc.XCAFDoc_DocumentTool.ColorTool(mainLabel)).get();
    for (const { shape, name, color, alpha } of parts) {
      const node = own(shapeTool.NewShape());
      shapeTool.SetShape(node, shape.wrapped);
      own(oc.TDataStd_Name.Set_1(node, text(name || uuid())));
      colorTool.SetColor_3(node, own(rgba(oc, color || "#f00", alpha ?? 1)), oc.XCAFDoc_ColorType.XCAFDoc_ColorSurf);
    }
    shapeTool.UpdateAssemblies();

    if (unit || modelUnit) {
      // Constructing a writer registers the STEP parameters SetCVal writes to.
      own(new oc.STEPCAFControl_Writer_1());
      oc.Interface_Static.SetCVal("xstep.cascade.unit", (modelUnit || unit || "MM").toUpperCase());
      oc.Interface_Static.SetCVal("write.step.unit", (unit || modelUnit || "MM").toUpperCase());
    }

    // The session is owned by its Handle alone. It is freed when the last
    // Handle to it goes, which is this one, after the writer's copy.
    const session = own(new oc.Handle_XSControl_WorkSession_2(new oc.XSControl_WorkSession()));
    const writer = own(new oc.STEPCAFControl_Writer_2(session, false));
    writer.SetColorMode(true);
    writer.SetLayerMode(true);
    writer.SetNameMode(true);
    oc.Interface_Static.SetIVal("write.surfacecurve.mode", true);
    oc.Interface_Static.SetIVal("write.precision.mode", 0);
    oc.Interface_Static.SetIVal("write.step.assembly", 2);
    oc.Interface_Static.SetIVal("write.step.schema", 5);
    writer.Transfer_1(doc, oc.STEPControl_StepModelType.STEPControl_AsIs, null, own(new oc.Message_ProgressRange_1()));

    if (writer.Write(STEP_FILE) !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) {
      throw new Error("WRITE STEP FILE FAILED.");
    }
    // A fresh copy, not a view into the WASM heap.
    const bytes: Uint8Array<ArrayBuffer> = oc.FS.readFile("/" + STEP_FILE);
    oc.FS.unlink("/" + STEP_FILE);
    return bytes;
  } finally {
    for (let i = owned.length - 1; i >= 0; i--) {
      try {
        owned[i].delete();
      } catch {
        // Already broken; one leak beats aborting the rest of the cleanup.
      }
    }
  }
}

/**
 * Drop-in for replicad's `exportSTEP`, for scripts that call it themselves:
 * same arguments, same Blob.
 */
export function makeExportSTEP(getOC: () => any) {
  return function exportSTEP(parts: StepPart[] = [], units: StepUnits = {}): Blob {
    return new Blob([writeStep(getOC(), parts, units)], { type: "application/STEP" });
  };
}

function rgba(oc: any, hex: string, alpha: number): Deletable {
  let h = hex.startsWith("#") ? hex.slice(1) : hex;
  if (h.length === 3) h = h.replace(/([0-9a-f])/gi, "$1$1");
  const channel = (i: number) => parseInt(h.slice(i * 2, i * 2 + 2), 16) / 255;
  return new oc.Quantity_ColorRGBA_5(channel(0), channel(1), channel(2), alpha);
}

/** Replicad names unnamed parts with a random v4-style UUID; so does this. */
function uuid(): string {
  return "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16),
  );
}
