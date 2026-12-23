"""Machining, finish and stage helpers for the two Steed product exhibits."""
from math import cos, radians as deg, pi, sin, tau
from pathlib import Path

import bpy
from mathutils import Vector

ROOT = Path(__file__).resolve().parent
WORK = ROOT / ".work"
PUBLIC = ROOT.parent.parent / "apps" / "web" / "public" / "exhibits"

def rgb(hex_code):
    def linear(n):
        c = int(n, 16) / 255.0
        return c / 12.92 if c < .04045 else ((c + .055) / 1.055) ** 2.4
    return tuple(linear(hex_code[i:i+2]) for i in (0, 2, 4))

def material(name, color, rough=.38, metal=0, glow=0, coat=0, grain=0, stretch=(1, 1, 1)):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    m.diffuse_color = (*rgb(color), 1)
    nt = m.node_tree
    surface = nt.nodes.get("Principled BSDF")
    surface.inputs["Base Color"].default_value = m.diffuse_color
    surface.inputs["Metallic"].default_value = metal
    surface.inputs["Roughness"].default_value = rough
    surface.inputs["Coat Weight"].default_value = coat
    surface.inputs["Coat Roughness"].default_value = .23
    if glow:
        surface.inputs["Emission Color"].default_value = m.diffuse_color
        surface.inputs["Emission Strength"].default_value = glow
    if grain:
        coords = nt.nodes.new("ShaderNodeTexCoord")
        mult = nt.nodes.new("ShaderNodeVectorMath")
        mult.operation = "MULTIPLY"
        mult.inputs[1].default_value = stretch
        nt.links.new(coords.outputs["Object"], mult.inputs[0])
        noise = nt.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = grain
        noise.inputs["Detail"].default_value = 2.7
        noise.inputs["Roughness"].default_value = .64
        nt.links.new(mult.outputs[0], noise.inputs["Vector"])
        bump = nt.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = .22
        bump.inputs["Distance"].default_value = .17 / grain
        nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
        nt.links.new(bump.outputs[0], surface.inputs["Normal"])
        remap = nt.nodes.new("ShaderNodeMapRange")
        remap.inputs["To Min"].default_value = max(.07, rough - .12)
        remap.inputs["To Max"].default_value = min(1, rough + .09)
        nt.links.new(noise.outputs["Fac"], remap.inputs["Value"])
        nt.links.new(remap.outputs[0], surface.inputs["Roughness"])
    return m

def place(parent, name, data, loc=(0, 0, 0), rot=(0, 0, 0)):
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    obj.parent = parent
    obj.location = loc
    obj.rotation_euler = rot
    return obj

def group(parent, name, loc=(0,0,0), rot=(0,0,0)):
    return place(parent, name, None, loc, rot)

def mesh(parent, name, points, faces, mat, edge=0, steps=3, loc=(0,0,0), rot=(0,0,0), smooth=False, angle=29):
    m = bpy.data.meshes.new(name)
    m.from_pydata(points, [], faces)
    m.materials.append(mat)
    m.update()
    obj = place(parent, name, m, loc, rot)
    if edge or smooth:
        m.polygons.foreach_set("use_smooth", [True] * len(m.polygons))
    if edge:
        bevel = obj.modifiers.new("Radius", "BEVEL")
        bevel.width = edge
        bevel.segments = steps
        bevel.limit_method = "ANGLE"
        bevel.angle_limit = deg(angle)
        bevel.harden_normals = True
        bevel.use_clamp_overlap = False
        normals = obj.modifiers.new("Machined faces", "WEIGHTED_NORMAL")
        normals.keep_sharp = True
        normals.weight = 60
    return obj

def skin(rings, caps=True):
    """Join rings whose points progress counterclockwise, viewed from the end."""
    n = len(rings[0])
    points = [p for r in rings for p in r]
    faces = []
    for j in range(len(rings)-1):
        for i in range(n):
            a, b = j*n+i, j*n+(i+1)%n
            faces.append((a, b, b+n, a+n))
    if caps:
        faces.extend([tuple(reversed(range(n))), tuple(range(len(points)-n, len(points)))])
    return points, faces

def block(parent, name, loc, dim, mat, edge=0, rot=(0,0,0), steps=3):
    x,y,z = (f/2 for f in dim)
    points, faces = skin([[(i*x,j*y,h) for i,j in [(-1,-1),(1,-1),(1,1),(-1,1)]]
                          for h in (-z,z)])
    radius = min(edge, min(x,y,z)*.96)
    return mesh(parent, name, points, faces, mat, radius, steps, loc, rot)

def cylinder(parent, name, loc, radius, depth, mat, edge=0, rot=(0,0,0), n=32):
    points, faces = skin([[(cos(i*tau/n)*radius, sin(i*tau/n)*radius,z) for i in range(n)]
                          for z in (-depth/2, depth/2)])
    obj = mesh(parent,name,points,faces,mat,min(edge, .45*depth, .44*radius),3,loc,rot)
    if not edge and n >= 16:
        for poly in list(obj.data.polygons)[:-2]:
            poly.use_smooth = True
    return obj

def rod(parent,name,p1,p2,radius,mat,n=12,edge=0):
    mid = (Vector(p1)+Vector(p2))*.5
    dz = Vector(p2)-Vector(p1)
    obj = cylinder(parent,name,mid,radius,dz.length,mat,edge,n=n)
    obj.rotation_euler = dz.to_track_quat("Z","Y").to_euler()
    return obj

def beam(parent,name,p1,p2,width,depth,mat,edge=0):
    mid = (Vector(p1)+Vector(p2))*.5
    dz = Vector(p2)-Vector(p1)
    obj = block(parent,name,mid,(width,depth,dz.length),mat,edge)
    obj.rotation_euler = dz.to_track_quat("Z","Y").to_euler()
    return obj

def cord(parent,name,points,radius,mat,segments=3,loop=False):
    curve = bpy.data.curves.new(name, "CURVE")
    curve.dimensions = "3D"
    curve.materials.append(mat)
    curve.resolution_u = 12
    curve.bevel_depth = radius
    curve.bevel_resolution = segments
    spline = curve.splines.new("POLY")
    spline.points.add(len(points)-1)
    spline.points.foreach_set("co", [e for p in points for e in (*p,1)])
    spline.use_cyclic_u = loop
    return place(parent,name,curve)

def ring(parent,name,loc,radius,width,mat,rot=(0,0,0),n=48):
    obj = cord(parent,name,[(radius*cos(i*tau/n),radius*sin(i*tau/n),0) for i in range(n)],
               width,mat,2,True)
    obj.location = loc
    obj.rotation_euler = rot
    return obj

def bezier(a,b,c,d,n=48):
    a,b,c,d = map(Vector,(a,b,c,d))
    return [a*(1-t)**3 + b*3*t*(1-t)**2 + c*3*t*t*(1-t) + d*t**3 for t in (i/n for i in range(n+1))]

def radius_rect(w,h,r,res=8):
    return [(cx+r*cos(start+i*pi/(2*res)), cy+r*sin(start+i*pi/(2*res)))
            for cx,cy,start in [(w/2-r,h/2-r,0),(-w/2+r,h/2-r,pi/2),
                                (-w/2+r,-h/2+r,pi),(w/2-r,-h/2+r,1.5*pi)]
            for i in range(res+1)]

def plate(parent,name,loc,dim,r,mat,edge=0,rot=(0,0,0),steps=3):
    w,h,t = dim
    profile = radius_rect(w,h,r)
    pts,fs = skin([[(x,y,z) for x,y in profile] for z in (-t/2,t/2)])
    return mesh(parent,name,pts,fs,mat,edge,steps,loc,rot)

def mark(parent,loc,size,mat,rot=(0,0,0),thickness=.008):
    """Raised S inlay traced from the approved Steed vector."""
    shape = [(62,4),(29,4)] + bezier((29,4),(22,4),(18,6),(14,11),9)[1:]
    shape += [(5,22)] + bezier((5,22),(1,27),(4,31),(10,31),10)[1:]
    shape += [(26,31),(34,21),(20,21),(25,15),(53,15)]
    emblem = group(parent,"Steed inlay",loc,rot)
    for s in (1,-1):
        pts,fs = skin([[((x-32)*size/60*s,(27-y)*size/60*s,z)
                        for x,y in shape] for z in (0,thickness)])
        mesh(emblem, "Insignia", pts,fs,mat)
    return emblem

def set_up():
    if not bpy.app.background or bpy.data.filepath:
        raise RuntimeError("Run render.sh in a fresh background process.")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.render.threads_mode = "FIXED"
    scene.render.threads = 8
    scene.cycles.seed = 942
    scene.cycles.max_bounces = 6
    scene.cycles.diffuse_bounces = 2
    scene.cycles.glossy_bounces = 4
    scene.cycles.transparent_max_bounces = 8
    scene.cycles.transmission_bounces = 4
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = .015
    scene.cycles.sample_clamp_indirect = 6
    scene.render.film_transparent = True
    scene.render.use_motion_blur = True
    scene.render.motion_blur_shutter = .623
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform = "Khronos PBR Neutral"
    scene.world = bpy.data.worlds.new("Cyclorama")
    scene.world.use_nodes = True
    background = scene.world.node_tree.nodes["Background"]
    background.inputs["Color"].default_value = (*rgb("9aabba"),1)
    background.inputs["Strength"].default_value = .22
    return scene

def softbox(name, loc, power, size, tint, aim, height=None):
    lamp = bpy.data.lights.new(name, "AREA")
    lamp.energy = power
    lamp.color = rgb(tint)
    lamp.shape = "RECTANGLE"
    lamp.size = size
    lamp.size_y = height or size
    obj = place(None,name,lamp,loc)
    obj.rotation_euler = (Vector(aim)-Vector(loc)).to_track_quat("-Z","Y").to_euler()

def stage(scene, width, center, elevation, floor, brightness=1):
    cam = bpy.data.cameras.new("Studio")
    cam.type = "ORTHO"
    cam.ortho_scale = width
    center = Vector(center)
    v = Vector((0,-cos(deg(elevation)),sin(deg(elevation))))
    scene.camera = place(None,"Camera",cam,center+v*36,(deg(90-elevation),0,0))
    softbox("North light",(-5,-5,10),1200*brightness,7,"fff5e5",center,5)
    softbox("Edge strip",(4,5,9),1650*brightness,6,"ccddff",center,1.8)
    softbox("Tall strip",(-8,2,5.5),920*brightness,3,"e3edff",center,8)
    softbox("Warm bounce",(8,-4,3.5),430*brightness,4,"ffdfbd",center,6)
    softbox("Front card",(.5,-8,2.5),180*brightness,6,"fff9f6",center,3)
    table = block(None,"Shadow catcher",(0,0,floor-.035),(90,90,.07),
                  material("Charcoal floor","383c40",.68))
    table.is_shadow_catcher = True

def render(scene, slug, size, samples, final):
    WORK.mkdir(exist_ok=True)
    PUBLIC.mkdir(exist_ok=True,parents=True)
    scene.render.resolution_x = size
    scene.render.resolution_y = round(size*.75)
    scene.render.resolution_percentage = 100
    scene.cycles.samples = samples
    scene.frame_set(1)
    if final:
        scene.render.image_settings.file_format = "WEBP"
        scene.render.image_settings.quality = 94
        scene.render.filepath = str(PUBLIC / (slug + ".webp"))
    else:
        scene.render.image_settings.file_format = "PNG"
        scene.render.filepath = str(WORK / (slug + ".png"))
    bpy.ops.render.render(write_still=True)
