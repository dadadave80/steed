#!/bin/sh
# Build the two exhibits on Blender 5.3 in isolated background processes.
set -eu
cd "$(dirname "$0")"
mkdir -p .work/blender/extensions
export BLENDER_USER_RESOURCES="$PWD/.work/blender"

case "${1:-help}" in
    help|--help|-h)
        cat <<'HELP'
Use Blender 5.3 with Cycles and the bundled glTF exporter.
Run from the repository root.

  art/exhibits/render.sh dispatch
  art/exhibits/render.sh disbursement
    Produce draft transparent PNGs under art/exhibits/.work/

  art/exhibits/render.sh dispatch --glb
    Export a static model with named pivots to apps/web/public/exhibits/

  art/exhibits/render.sh dispatch --check-model --size 552 --samples 12
    Reload the GLB into a separate process and render a review PNG.

  art/exhibits/render.sh release
    Rebuild the two 1920 × 1440 WebPs and both GLBs. This takes several
    minutes on a CPU. Only the four exhibit assets are replaced.

  bun test art/exhibits
    Validate the images, model structure and self-contained delivery.

Both renders use an orthographic camera. To match them in a Y-up renderer,
use a 4:3 viewport and point the camera at the target from 36 units away
on the positive Z side, raised by the specified elevation.

  dispatch       width 12.05    target (0, 1.96, 0)   elevation 21°
  disbursement   width 11.40    target (0, 1.40, 0)   elevation 29°

The GLBs are static and need scene lighting. Each rotor has a local Y pivot.
The barcode patterns illustrate a duplicated event and contain no account data.
HELP
        exit 0
        ;;
    release)
        "$PWD/render.sh" disbursement --size 1920 --samples 80 --final
        "$PWD/render.sh" dispatch --size 1920 --samples 216 --final
        "$PWD/render.sh" disbursement --glb
        "$PWD/render.sh" dispatch --glb
        exit 0
        ;;
esac

exec blender --background --factory-startup --disable-autoexec --python-exit-code 1 --python render.py -- "$@"
