// Ambient module types for the files ShapeItUp's bundler loads as raw bytes.
// `import part from "./input.step"` gives a Uint8Array to pass to
// `importStep` from "shapeitup". Kept as a script file (no import/export) so
// the wildcard declarations are global; index.d.ts pulls it in by reference.
//
// The extension build copies this file next to the generated wrapper
// (esbuild.config.mjs › copyExtensionTypings). The extension list mirrors
// SHAPE_BUNDLE_LOADERS in packages/shared/src/bundle-spec.ts.

declare module "*.step" {
  const bytes: Uint8Array;
  export default bytes;
}
declare module "*.stp" {
  const bytes: Uint8Array;
  export default bytes;
}
declare module "*.STEP" {
  const bytes: Uint8Array;
  export default bytes;
}
declare module "*.STP" {
  const bytes: Uint8Array;
  export default bytes;
}
