"""Generate compact inspection assemblies, with live pivots for the four rotors."""
import re
from collections import defaultdict
from mathutils import Matrix
import bpy
from studio import PUBLIC

def part_name(obj):
    if obj.name in {"Dispatch aircraft", "Port of departure", "Flight path", "Parcel",
                    "Disbursement", "Thermal feed", "Printer"}:
        return obj.name
    if re.fullmatch(r"Rotor [0-3]|Output 0[1-4]",obj.name):
        return obj.name
    return None

def parent_part(obj):
    anchor = obj.parent
    while anchor and not part_name(anchor):
        anchor = anchor.parent
    return anchor

def optimize_scene(scene):
    # Fine-radius edge rolloff belongs to the studio still. On the interactive
    # version small fasteners and architectural trim need only one chamfer.
    for obj in scene.objects:
        if obj.type == "CURVE":
            obj.data.bevel_resolution = 1 if obj.data.bevel_depth > .025 else 0
        if obj.type != "MESH":
            continue
        edge = obj.modifiers.get("Radius")
        if not edge:
            continue
        if edge.width >= .03:
            edge.segments = min(3,edge.segments)
        elif edge.width > .006:
            edge.segments = 1
        else:
            obj.modifiers.clear()
            obj.data.polygons.foreach_set("use_smooth", [False]*len(obj.data.polygons))
    for material in bpy.data.materials:
        nt = material.node_tree
        if not nt: continue
        surface = nt.nodes.get("Principled BSDF")
        if not surface: continue
        # Procedural finish maps are for Cycles. Retain the matching PBR constants.
        for channel in ("Roughness","Normal"):
            for link in list(surface.inputs[channel].links):
                nt.links.remove(link)

def export(scene,slug):
    PUBLIC.mkdir(parents=True,exist_ok=True)
    scene.frame_set(1)
    optimize_scene(scene)
    bpy.context.view_layer.update()
    graph = bpy.context.evaluated_depsgraph_get()
    groups = defaultdict(list)
    originals = [obj for obj in scene.objects if obj.type in ("MESH","CURVE") and not obj.is_shadow_catcher]
    for obj in originals:
        anchor = parent_part(obj)
        if not anchor: continue
        baked = bpy.data.meshes.new_from_object(obj.evaluated_get(graph),depsgraph=graph)
        transform = anchor.matrix_world.inverted() @ obj.matrix_world
        groups[anchor].append((baked,transform))

    # Bake each part into its own coordinate space so it has one draw per finish.
    pivots = {}
    for anchor,components in groups.items():
        bpy.ops.object.select_all(action="DESELECT")
        carrier = bpy.data.objects.new("Part",bpy.data.meshes.new(part_name(anchor)))
        bpy.context.collection.objects.link(carrier)
        carrier.select_set(True)
        for data,transform in components:
            obj = bpy.data.objects.new("Surface",data)
            bpy.context.collection.objects.link(obj)
            obj.matrix_world = transform
            obj.select_set(True)
        bpy.context.view_layer.objects.active = carrier
        bpy.context.view_layer.update()
        bpy.ops.object.join()
        pivots[anchor] = carrier

    bpy.ops.object.select_all(action="DESELECT")
    for anchor,part in pivots.items():
        parent = parent_part(anchor)
        part.parent = pivots.get(parent)
        base = parent.matrix_world.inverted() if parent in pivots else Matrix.Identity(4)
        part.matrix_basis = base @ anchor.matrix_world
        part.select_set(True)
    for anchor,part in pivots.items():
        name = anchor.name
        anchor.name = "Source " + name
        part.name = name
        print("Part",name,"vertices",len(part.data.vertices))

    bpy.context.view_layer.update()
    bpy.ops.export_scene.gltf(filepath=str(PUBLIC/(slug+".glb")),export_format="GLB",check_existing=False,
                              use_selection=True,export_animations=False,export_cameras=False,
                              export_lights=False,export_normals=True,export_texcoords=False,
                              export_materials="EXPORT",export_yup=True,export_current_frame=True)
