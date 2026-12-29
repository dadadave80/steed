import sys, argparse
sys.dont_write_bytecode = True
from pathlib import Path
from math import radians as deg
sys.path.insert(0,str(Path(__file__).resolve().parent))
# studio.py and harbor.py are the exhibit studio. airframe.py and coldbox.py here come first.
sys.path.insert(1,str(Path(__file__).resolve().parent.parent/"exhibits"))
import bpy, studio
from mathutils import Vector
p=argparse.ArgumentParser(); p.add_argument("shot"); p.add_argument("--w",type=int,default=900); p.add_argument("--samples",type=int,default=24); p.add_argument("--out",default="")
o=p.parse_args(sys.argv[sys.argv.index("--")+1:])
scene=studio.set_up(); scene.render.threads=6
import airframe
def persp(loc,aim,lens,fstop=0,focus=None,shift=(0,0)):
    cam=bpy.data.cameras.new("Hero"); cam.type="PERSP"; cam.lens=lens; cam.sensor_width=36
    cam.shift_x,cam.shift_y=shift
    ob=studio.place(None,"Camera",cam,loc); ob.rotation_euler=(Vector(aim)-Vector(loc)).to_track_quat("-Z","Y").to_euler()
    if fstop:
        cam.dof.use_dof=True; cam.dof.aperture_fstop=fstop; cam.dof.focus_distance=(Vector(focus or aim)-Vector(loc)).length
    scene.camera=ob
def lights(c,b=1):
    sb=studio.softbox
    sb("Key",(-6,-7,9),1500*b,6,"fff5e5",c,4); sb("Edge",(6,6,8),2100*b,6,"ccddff",c,1.8)
    sb("Rim left",(-8,4,5.5),1100*b,3,"e3edff",c,8); sb("Warm",(9,-5,2.5),380*b,4,"ffdfbd",c,6); sb("Front",(1,-10,3),330*b,7,"fff9f6",c,4)
if o.shot=="hero":
    import harbor
    d=airframe.build(True,0); harbor.build(interactive=False)
    paths=[ob for ob in scene.objects if ob.name.startswith("Flight path")]
    gone={c.name for ob in paths for c in [ob,*ob.children_recursive]}
    for n in gone: bpy.data.objects.remove(bpy.data.objects[n],do_unlink=True)
    d.location=(.35,-1.9,4.15); d.scale=(1.2,)*3; d.rotation_euler=(deg(-5),deg(-6),deg(24))
    persp((-3.0,-16.9,5.6),(.36,0,2.62),38,fstop=.30,focus=(.2,-3.0,2.9))
    lights((0,0,2.5)); W,H=o.w,round(o.w*.80)
    floor=studio.block(None,"Shadow catcher",(0,0,-.415),(90,90,.07),studio.material("Charcoal floor","383c40",.68)); floor.is_shadow_catcher=True
elif o.shot in ("lampscold","lampswarm","sealed","broken"):
    from coldbox import coldbox
    M=studio.material
    mats=(M("Anodized graphite","43474a",.345,.62,coat=.15,grain=104),M("Ink ceramic","191d21",.36,.39,grain=93),M("Titanium","777d81",.30,.79,grain=88),M("Bright fastener","bbc1c7",.22,.88),M("Gasket","0e1216",.59,.06,grain=90),M("Chartreuse paint","c6fa23",.29,.14,glow=.13,coat=.35),M("Pilot","ddff60",.22,glow=3.5),M("Amber","ff780c",.29,glow=2.7))
    g=studio.group(None,"Box",(0,0,1.47),(0,0,deg(27))); coldbox(g,mats,False,16,range(1,17) if o.shot=="lampswarm" else (),True,{"sealed":"closed","broken":"broken"}.get(o.shot))
    persp((0,-10.5,3.1),(0,0,-.06),84); lights((0,0,0)); W,H=o.w,round(o.w*.80)
    floor=studio.block(None,"Shadow catcher",(0,0,-.745),(90,90,.07),studio.material("Charcoal floor","383c40",.68)); floor.is_shadow_catcher=True
else:
    opened=o.shot=="open"
    d=airframe.build(opened,0)
    d.location=(0,0,0); d.rotation_euler=(deg(-5),deg(-6),deg(24)); d.scale=(1,)*3
    persp((-2.6,-15.5,4.2),(0,0,-.35),56)
    lights((0,0,0)); W,H=o.w,round(o.w*.72)
scene.render.resolution_x=W; scene.render.resolution_y=H; scene.render.resolution_percentage=100
scene.cycles.samples=o.samples; scene.frame_set(1)
scene.render.image_settings.file_format="PNG"; scene.render.filepath=o.out or str(Path(__file__).resolve().parent/(o.shot+".png"))
if o.shot=="lampscold":
    import json
    from bpy_extras.object_utils import world_to_camera_view as view
    bpy.context.view_layer.update()
    lamps=[ob for ob in scene.objects if ob.name.split(".")[0]=="Lamp"]
    print("LAMPS",json.dumps([[round(v.x*W,2),round((1-v.y)*H,2)] for v in (view(scene,scene.camera,ob.matrix_world.translation) for ob in lamps)]))
bpy.ops.render.render(write_still=True)
