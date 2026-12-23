"""Build original Steed geometry. Invoke via render.sh from a background Blender process."""
import argparse
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
import studio

parser = argparse.ArgumentParser()
parser.add_argument("slug",choices=("dispatch","disbursement"))
parser.add_argument("--size",type=int,default=840)
parser.add_argument("--samples",type=int,default=6)
parser.add_argument("--final",action="store_true")
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--glb",action="store_true",help="Export the interactive model instead of the still.")
mode.add_argument("--check-model",action="store_true",help="Reimport a generated GLB and render it for inspection.")
options = parser.parse_args(sys.argv[sys.argv.index("--")+1:])

scene = studio.set_up()
if options.check_model:
    import bpy
    bpy.ops.import_scene.gltf(filepath=str(studio.PUBLIC/(options.slug+".glb")))
elif options.slug == "dispatch":
    import airframe
    import harbor
    airframe.build()
    harbor.build(interactive=options.glb)
else:
    import printer
    printer.build(interactive=options.glb)

if options.slug == "dispatch":
    studio.stage(scene,12.05,(0,0,1.96),21,-.38)
else:
    studio.stage(scene,11.4,(0,0,1.4),29,-.01)
if options.glb:
    import inspection
    inspection.export(scene,options.slug)
else:
    name = options.slug+"-model" if options.check_model else options.slug
    studio.render(scene,name,options.size,options.samples,options.final and not options.check_model)
