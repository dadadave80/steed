"""Cargo quadrotor with a strapped parcel, four outrunners and pitched propellers."""
from math import atan2, cos, hypot, pi, radians as deg, sin, tau
import bpy
from studio import (
    block, cylinder, group, mark, material, mesh, plate, ring, skin,
)

def canopy(parent, name, sections, base, mat):
    loops = []
    for y,x,high in sections:
        loop = [(-.80*x,base),(-x,base+.065),(-x,high-.19),(-.80*x,high-.045),
                (-.53*x,high),(.53*x,high),(.80*x,high-.045),(x,high-.19),(x,base+.065),(.80*x,base)]
        loops.append([(px,y,z) for px,z in loop])
    pts,fs = skin(loops)
    return mesh(parent,name,pts,fs,mat,.033,4,angle=15)

def fin(parent, mat, tip, reverse):
    sections = [(0.07,.11,0,.000),(.23,.165,0,.030),(.43,.220,.025,.054),
                (.72,.205,.052,.061),(1.10,.173,.098,.052),(1.36,.142,.148,.040),
                (1.44,.139,.165,.038),(1.49,.108,.183,.035),(1.52,.045,.202,.033)]
    loops = []
    for x,w,sweep,height in sections:
        angle = deg((25-12*x) * reverse)
        plane = []
        for j in range(12):
            chord, thick = .5*w*cos(j*tau/12), .018*sin(j*tau/12)
            plane.append((x, sweep*reverse+chord*cos(angle)-thick*sin(angle),
                          height+chord*sin(angle)+thick*cos(angle)))
        loops.append(plane)
    pts,fs = skin(loops)
    blade = mesh(parent,"Swept blade",pts,fs,mat,smooth=True)
    blade.data.materials.append(tip)
    for face in blade.data.polygons[5*12:6*12]:
        face.material_index = 1
    return blade

def engine(parent, index, spin, mats):
    carbon, ebony, alloy, chrome, rubber, lime, led, warm = mats
    copper = material("Copper winding","bd633b",.24,.8)
    cylinder(parent,"Motor flange",(0,0,.012),.289,.20,ebony,.038,n=48)
    cylinder(parent,"Lower cover",(0,0,-.119),.245,.12,carbon,.035,n=48)
    cylinder(parent,"Anti-collision light",(0,0,-.155),.242,.038,warm if index%2 else led,.013,n=48)
    cylinder(parent,"Stator",(0,0,.16),.226,.182,alloy,.012,n=48)
    for i in range(18):
        t = i*tau/18
        block(parent,"Coil",(.22*cos(t),.22*sin(t),.202),(.031,.045,.085),copper,.012,(0,0,t))
    cylinder(parent,"Outrunner drum",(0,0,.318),.264,.178,carbon,.031,n=48)
    ring(parent,"Bearing race",(0,0,.306),.265,.009,alloy)
    cylinder(parent,"Hub",(0,0,.424),.172,.073,ebony,.02,n=48)
    cylinder(parent,"Lock plate",(0,0,.484),.122,.089,alloy,.015,n=32)
    cylinder(parent,"Nylon nut",(0,0,.547),.073,.052,chrome,.008,n=6)
    cylinder(parent,"Threaded shaft",(0,0,.58),.038,.022,ebony,.003,n=12)
    for i in range(8):
        t = i*tau/8
        block(parent,"Motor vent",(.192*cos(t),.192*sin(t),.405),(.085,.054,.006),rubber,.002,(0,0,t))
    prop = group(parent, "Rotor %d" % index,(0,0,.453))
    for a in (0,pi):
        fin(prop,carbon,lime,spin).rotation_euler.z = a
    for frame in [0,1,2]:
        prop.rotation_euler.z = deg((frame-1)*255*spin+index*41)
        prop.keyframe_insert(data_path="rotation_euler",frame=frame)
    for action in [prop.animation_data.action]:
        for layer in action.layers:
            for strip in layer.strips:
                for channel in strip.channelbags:
                    for curve in channel.fcurves:
                        for key in curve.keyframe_points:
                            key.interpolation = "LINEAR"

def parcel(parent, mats):
    carbon, ebony, alloy, chrome, rubber, lime, led, warm = mats
    kraft = material("Kraft","bc8352",.72,grain=103)
    tape = material("Parcel tape","d4a677",.32,grain=95)
    white = material("Shipping label","ebdec9",.63,grain=110)
    parcel = group(parent,"Parcel",(0,0,-1.37))
    block(parcel,"Box",(0,0,0),(1.84,1.51,1.18),kraft,.03)
    block(parcel,"Packing tape",(0,0,0),(.33,1.517,1.19),tape,.008)
    for x in (-.656,.656):
        for y in (-.766,.766):
            block(parcel,"Shipping strap",(x,y,0),(.118,.028,1.19),ebony,.009)
            block(parcel,"Cam lock",(x,y*1.017,.322),(.169,.067,.175),alloy,.016)
            block(parcel,"Belt",(x,y*1.064,.322),(.096,.018,.124),rubber,.005)
        block(parcel,"Cradle",(x,0,-.585),(.126,1.534,.066),ebony,.022)
    for y in (-.59,.59):
        block(parcel,"Transverse strap",(0,y,0),(1.855,.067,1.187),carbon,.014)
    tag = group(parcel,"Air waybill",(-.933,-.06,.111),(deg(4),0,0))
    block(tag,"Thermal sticker",(0,0,0),(.009,.72,.438),white,.004)
    for i in range(21):
        block(tag,"Sort mark",(-.005,-.282+i*.028,-.06),
              (.003,.009+((i*26)%7)*.002,.19),rubber)
    for i in range(3):
        block(tag,"Label rule",(-.005,.04+i*.052,.11-i*.034),(.003,.51-i*.12,.011),alloy)
    mark(parcel,(.343,-.761,.016),.324,carbon,(pi/2,0,0),.004)
    for x in (-.84,.84):
        for y in (-.62,.62):
            block(parcel,"Corner bumper",(x,y,-.54),(.19,.30,.113),carbon,.021)
    block(parent,"Receiver",(0,0,-.673),(1.625,1.354,.218),carbon,.076)
    for x in (-.75,.75):
        for y in (-.59,.59):
            block(parent,"Corner catch",(x,y,-.73),(.238,.217,.222),alloy,.041)
            cylinder(parent,"Suspension",(x,y,-.54),.078,.18,rubber,.01)
    for x in (-.45,.45):
        block(parent,"Release latch",(x,-.694,-.68),(.246,.051,.098),lime,.019)

def build(opened=None,lit=16,breach=()):
    carbon = material("Anodized graphite","43474a",.345,.62,coat=.15,grain=104)
    ebony = material("Ink ceramic","191d21",.36,.39,grain=93)
    alloy = material("Titanium","777d81",.30,.79,grain=88,stretch=(1,.1,1))
    chrome = material("Bright fastener","bbc1c7",.22,.88)
    rubber = material("Gasket","0e1216",.59,.06,grain=90)
    lime = material("Chartreuse paint","c6fa23",.29,.14,glow=.13,coat=.35)
    led = material("Pilot lamp","ddff60",.22,glow=3.5)
    warm = material("Amber lamp","ff780c",.29,glow=2.7)
    mats = carbon, ebony, alloy, chrome, rubber, lime, led, warm
    drone = group(None,"Dispatch aircraft",(-.308,-.15,4.344),(deg(-8.8),deg(-4),deg(25)))
    drone.scale = (.973,)*3
    if opened is None: parcel(drone,mats)
    else:
        from coldbox import coldbox
        coldbox(drone,mats,opened,lit,breach)
    block(drone,"Equipment tray",(0,0,-.217),(2.027,2.67,.58),ebony,.16,steps=6)
    plate(drone,"Chassis seal",(0,0,-.052),(2.243,2.966,.195),.42,rubber,.036)
    plate(drone,"Reveal",(0,.028,.009),(2.32,3.03,.062),.46,alloy,.016)
    hull = [(-1.58,.66,.377),(-1.37,.91,.477),(-.64,1.205,.604),
            (.15,1.218,.635),(1.202,.983,.577),(1.52,.693,.419)]
    canopy(drone,"Monocoque",hull,.036,carbon)
    plate(drone,"Battery seal",(0,.296,.618),(1.32,1.39,.043),.16,ebony,.009,(deg(-2),0,0))
    plate(drone,"Battery cap",(0,.296,.65),(1.238,1.317,.077),.144,carbon,.017,(deg(-2),0,0))
    mark(drone,(0,.339,.695),.802,lime,(deg(-2),0,0))
    for x in (-1,1):
        for i in range(9):
            plate(drone,"Cooling slot",(x*.868,.652-i*.115,.593+i*.0035),
                  (.206,.052,.018),.022,ebony,.003,(0,x*deg(9),deg(x*18)))
        for i in range(5):
            block(drone,"Exhaust",(x*1.013,.35-i*.111,-.272),(.022,.055,.183),rubber,.01)
        for y in (-.274,.299):
            cylinder(drone,"Torx",(x*1.209,y,.193),.037,.035,chrome,.004,(0,pi/2,0),16)
    fascia = group(drone,"Optical array",(0,-1.584,.136),(pi/2,0,0))
    plate(fascia,"Bumper",(0,0,0),(1.36,.415,.146),.124,ebony,.036)
    plate(fascia,"Light pipe",(0,.024,.082),(1.065,.128,.026),.058,rubber,.011)
    plate(fascia,"Position light",(0,.027,.101),(.986,.059,.019),.028,led,.008)
    block(drone,"Gimbal",(0,-1.335,-.289),(.612,.329,.381),carbon,.089)
    glass = material("Coated optical glass","153641",.087,.66,coat=.82)
    for r,y,m in [(.174,-1.498,alloy),(.146,-1.537,ebony),(.11,-1.549,glass),(.060,-1.561,rubber)]:
        cylinder(drone,"Optical element",(0,y,-.284),r,.038,m,.006,(pi/2,0,0),48)
    for n,(x,y) in enumerate([(-3,-2.12),(3,-2.12),(3,2.12),(-3,2.12)]):
        p = -.76 if y<0 else .76
        q = -.8 if x<0 else .8
        length = hypot(x-q,y-p)
        yaw = atan2(y-p,x-q)
        arm = group(drone,"Outrigger",(q,p,-.048),(0,-.048,yaw))
        block(arm,"Arm",(length/2,0,0),(length,.304,.255),carbon,.077)
        block(arm,"Insert",(length/2,0,.125),(length-.21,.165,.024),ebony,.009)
        block(arm,"Hinge",(.211,0,0),(.52,.416,.378),ebony,.085)
        cylinder(arm,"Pivot",(.392,0,.183),.124,.045,alloy,.01)
        cylinder(arm,"Socket",(.392,0,.205),.067,.009,rubber,0,n=6)
        for d in [0,.11]:
            block(arm,"Identification band",(length-.534-d,0,0),(.058,.314,.263),lime,.028)
        mount = group(arm,"Outrunner",(length,0,0),(0,.048,0))
        engine(mount,n,-1 if n%2 else 1,mats)
    return drone
