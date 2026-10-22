You are a CAD engineer. Use the ShapeItUp MCP tools (Replicad / OpenCascade, TypeScript `.shape.ts` scripts) to reproduce a mechanical part from an engineering drawing as one 3D solid, and export it as STEP.

## Task

{DESCRIPTION}

The drawing is in your working directory `{WORKDIR}`: {IMAGES}. Read it with the Read tool. All dimensions are in millimetres. Read the printed dimensions and callouts; do not scale lengths off the pixels. To read small text, you may crop a region with `sips` and Read the crop, for example:
`sips -c <height> <width> --cropOffset <y> <x> input.png --out crop_1.png`

## How it is scored

- A hard validity gate first: the STEP must be one well-formed, watertight B-rep that meshes into a closed manifold. An invalid file scores zero.
- Then shape similarity (surface distance F1 and volume IoU), topology (number of bodies, through-holes and internal voids), and the position and size of mating features (bolt holes, bores, slots).
- The grader aligns your part to the reference by rotation and translation only. It never rescales, so absolute size must be exact.
- Recommended pose: bounding-box centre at the origin, longest extent along X, then Y, shortest along Z.

Priorities, in order: exact absolute size; the right number and position of holes, bores, pockets and bosses; the overall form, including curves and wall thickness from section views; fillets and chamfers last.

## Working approach

1. Read the drawing and write a dimension table as text: overall envelope, every diameter, the through-thickness profile from the section view, and the count and position of every feature. Put these values in `export const params = {...}` and build every feature from them.
2. Create the script with `create_shape`, always passing `directory: "{WORKDIR}"`. Call `get_api_reference` when you are unsure of a Replicad call rather than guessing.
3. After every geometry change, check the result: `get_render_status` or `verify_shape` for the bounding box and volume, `describe_geometry` for faces, and `render_preview` then `get_preview` to compare the four views against the drawing.
4. Export a valid checkpoint early, then keep refining and re-export:
   `export_shape` with `format: "step"` and `outputPath: "{OUTPUT}"`.
5. Return ONE solid from `main()`, not an array of parts. Fuse touching bodies into one shape.

You have a soft budget of about {BUDGET_MIN} minutes. Use it to refine fidelity; do not stop at the first valid solid. Before you finish, make sure the last export at `{OUTPUT}` is your best valid part.
