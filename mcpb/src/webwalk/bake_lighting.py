"""Bake the lighting of a SketchUp MCP web walk with Blender Cycles (Blender 3.6 or later).

Run it from the exported folder (the one with index.html), in the background:
    blender -b -P bake/bake_lighting.py -- [--samples 64] [--sun 5.0] [--sky 0.25] [--lamp 40] [--cpu]

It reads model/scene.gltf (exported with lightmap=true: every face has its place in one atlas, the second UV set) and
model/walk.json (sun direction, light fittings), lights the scene with a sun, a sky and one warm lamp under each LT
fitting, bakes the diffuse light (direct and bounced, without the surface colour) of every surface into the atlas and
writes model/lightmap.jpg and model/lightmap.json. The page uses them the next time it is loaded. Nothing else in the
folder is changed; no .blend is saved unless --keep is given.

The stored value is the baked light divided by "range" and sRGB encoded, so 8 bits hold both sunlit and dim surfaces.
"""
import json
import math
import os
import sys
import time

import bpy
import numpy as np
from mathutils import Vector

T0 = time.time()
ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []


def arg(name, default):
    return type(default)(ARGS[ARGS.index(name) + 1]) if name in ARGS else default


FOLDER = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL = os.path.join(FOLDER, "model")
SAMPLES = arg("--samples", 64)
SUN = arg("--sun", 5.0)      # W/m2 on a surface facing the sun
SKY = arg("--sky", 0.25)     # strength of the sky colour
LAMP = arg("--lamp", 40.0)   # W of each LT fitting (Blender watts: about a strong downlight)
SKY_COLOR = (0.62, 0.76, 1.0)
SUN_COLOR = (1.0, 0.93, 0.82)
LAMP_COLOR = (1.0, 0.85, 0.68)


def say(*parts):
    print("WEBWALK_BAKE", *parts, flush=True)


def web_to_blender(v):
    """glTF axes (Y up, -Z forward) to Blender axes (Z up)."""
    return Vector((v[0], -v[2], v[1]))


with open(os.path.join(MODEL, "walk.json"), encoding="utf-8") as fh:
    cfg = json.load(fh)

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=os.path.join(MODEL, "scene.gltf"))
sc = bpy.context.scene
meshes = [o for o in sc.objects if o.type == "MESH" and len(o.data.uv_layers) >= 2]
if not meshes:
    raise SystemExit("WEBWALK_BAKE_ERROR the model has no lightmap coordinates: export it again with lightmap=true")
skipped = [o.name for o in sc.objects if o.type == "MESH" and len(o.data.uv_layers) < 2]

# ---------------------------------------------------------------- lights
world = bpy.data.worlds.new("Sky")
world.use_nodes = True
bg = world.node_tree.nodes["Background"]
bg.inputs["Color"].default_value = (*SKY_COLOR, 1.0)
bg.inputs["Strength"].default_value = SKY
sc.world = world

sun_dir = web_to_blender(cfg["sun"]["dir"]) if cfg.get("sun") else Vector((0.45, -0.35, 0.75))
if sun_dir.z < 0.15:   # the page does the same: a sun under the horizon lights nothing
    sun_dir.z = 0.15
sun_dir.normalize()
sun_data = bpy.data.lights.new("Sun", "SUN")
sun_data.energy = SUN
sun_data.color = SUN_COLOR
sun_data.angle = math.radians(1.5)
sun = bpy.data.objects.new("Sun", sun_data)
sun.rotation_euler = sun_dir.to_track_quat("Z", "Y").to_euler()   # a sun lamp shines along its -Z
sc.collection.objects.link(sun)

for i, lt in enumerate(cfg.get("lights") or []):
    d = bpy.data.lights.new("LT %d" % (i + 1), "POINT")
    d.energy = LAMP
    d.color = LAMP_COLOR
    d.shadow_soft_size = 0.06
    ob = bpy.data.objects.new(d.name, d)
    ob.location = web_to_blender(lt["pos"]) - Vector((0.0, 0.0, 0.08))
    sc.collection.objects.link(ob)

# ---------------------------------------------------------------- render settings
sc.render.engine = "CYCLES"
sc.cycles.samples = SAMPLES
sc.cycles.use_denoising = True
sc.cycles.max_bounces = 6
sc.cycles.sample_clamp_indirect = 4.0   # no fireflies from small bright lamps
sc.cycles.diffuse_bounces = 4
device = "CPU"
if "--cpu" not in ARGS:
    prefs = bpy.context.preferences.addons["cycles"].preferences
    for kind in ("OPTIX", "CUDA", "HIP", "METAL", "ONEAPI"):
        try:
            prefs.compute_device_type = kind
            prefs.get_devices()
            gpus = [d for d in prefs.devices if d.type == kind]
        except Exception:   # this build has no such backend
            continue
        if gpus:
            for d in prefs.devices:
                d.use = d.type == kind
            sc.cycles.device = "GPU"
            device = "%s %s" % (kind, gpus[0].name)
            break

# ---------------------------------------------------------------- the atlas, and where every material bakes to
size = int((cfg.get("lightmap") or {}).get("size") or 4096)
atlas = bpy.data.images.new("lightmap", size, size, alpha=False, float_buffer=True)
atlas.colorspace_settings.name = "Non-Color"
for mat in {s.material for o in meshes for s in o.material_slots if s.material}:
    mat.use_nodes = True
    node = mat.node_tree.nodes.new("ShaderNodeTexImage")
    node.image = atlas
    for n in mat.node_tree.nodes:
        n.select = False
    node.select = True
    mat.node_tree.nodes.active = node
for o in meshes:
    uv = o.data.uv_layers
    uv[0].active_render = True   # the surface textures keep the first set
    uv.active = uv[1]            # the bake goes to the second
    if not o.material_slots:
        raise SystemExit("WEBWALK_BAKE_ERROR object without material: %s" % o.name)

# One object: Cycles prepares the whole scene again for every object it bakes.
bpy.ops.object.select_all(action="DESELECT")
for o in meshes:
    o.select_set(True)
bpy.context.view_layer.objects.active = meshes[0]
if len(meshes) > 1:
    bpy.ops.object.join()
target = bpy.context.view_layer.objects.active
target.data.uv_layers[0].active_render = True
target.data.uv_layers.active = target.data.uv_layers[1]
bake = sc.render.bake
bake.use_pass_direct = True
bake.use_pass_indirect = True
bake.use_pass_color = False
bake.margin = 2          # every chart has two texels of margin in the atlas
bake.use_clear = True
sc.cycles.bake_type = "DIFFUSE"
say("start", len(meshes), "objects,", size, "px,", SAMPLES, "samples,", device)
bpy.ops.object.bake(type="DIFFUSE")

# ---------------------------------------------------------------- denoise the atlas (Open Image Denoise, in the compositor)
denoised = False
if "--no-denoise" not in ARGS:
    try:
        tmp = os.path.join(FOLDER, "bake", "_denoise")
        sc.use_nodes = True
        tree = sc.node_tree
        tree.nodes.clear()
        src = tree.nodes.new("CompositorNodeImage")
        src.image = atlas
        dn = tree.nodes.new("CompositorNodeDenoise")
        fo = tree.nodes.new("CompositorNodeOutputFile")
        fo.base_path = tmp
        fo.format.file_format = "OPEN_EXR"
        fo.format.color_depth = "32"
        fo.file_slots[0].path = "atlas"
        tree.links.new(src.outputs["Image"], dn.inputs["Image"])
        tree.links.new(dn.outputs["Image"], fo.inputs[0])
        sc.render.resolution_x = sc.render.resolution_y = size
        sc.render.resolution_percentage = 100
        sc.frame_set(1)
        bpy.ops.render.render(write_still=False)
        made = [f for f in os.listdir(tmp) if f.lower().endswith(".exr")]
        clean = bpy.data.images.load(os.path.join(tmp, made[0]))
        if clean.size[0] == size and clean.size[1] == size:
            atlas = clean
            denoised = True
    except Exception as exc:   # the bake is still usable, only grainier
        say("denoise skipped:", repr(exc))

# The model may have been exported again while this ran: its faces then have other places in the lightmap.
try:
    with open(os.path.join(MODEL, "walk.json"), encoding="utf-8") as fh:
        now = json.load(fh).get("export_id")
except (OSError, ValueError):
    now = None
if now != cfg.get("export_id"):
    raise SystemExit("WEBWALK_BAKE_ERROR the model was exported again while this bake ran: nothing was written")

# ---------------------------------------------------------------- 8-bit file: light / range, sRGB encoded
px = np.empty(size * size * 4, dtype=np.float32)
atlas.pixels.foreach_get(px)
px = px.reshape(-1, 4)
rgb = np.nan_to_num(px[:, :3], nan=0.0, posinf=0.0, neginf=0.0).clip(min=0.0)
lum = rgb.max(axis=1)
lit = lum[lum > 1e-6]
# Range: just above the sunlit surfaces, so the dim rooms still get most of the 8 bits.
rng = float(np.clip(np.percentile(lit, 99.7) * 1.15, 0.5, 64.0)) if lit.size else 1.0
v = (rgb / rng).clip(0.0, 1.0)
enc = np.where(v <= 0.0031308, v * 12.92, 1.055 * np.power(v, 1.0 / 2.4) - 0.055)
out = bpy.data.images.new("lightmap8", size, size, alpha=False)
out.colorspace_settings.name = "sRGB"
buf = np.ones((size * size, 4), dtype=np.float32)
buf[:, :3] = enc
out.pixels.foreach_set(buf.ravel())
out.filepath_raw = os.path.join(MODEL, "lightmap.jpg")
out.file_format = "JPEG"
out.save(quality=93)

info = {
    "file": "lightmap.jpg", "stamp": int(time.time()), "size": size, "range": round(rng, 4), "encoding": "srgb", "samples": SAMPLES, "denoised": denoised, "device": device,
    "sun": SUN, "sky": SKY, "lamp_w": LAMP, "lights": len(cfg.get("lights") or []), "objects": len(meshes),
    "not_baked": skipped, "median_light": round(float(np.median(lit)), 4) if lit.size else 0.0,
    "seconds": round(time.time() - T0, 1), "blender": bpy.app.version_string,
}
with open(os.path.join(MODEL, "lightmap.json"), "w", encoding="utf-8") as fh:
    json.dump(info, fh)
if "--keep" in ARGS:
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(FOLDER, "bake", "bake_lighting.blend"))
if denoised:
    import shutil
    shutil.rmtree(os.path.join(FOLDER, "bake", "_denoise"), ignore_errors=True)
say("done", json.dumps(info))
