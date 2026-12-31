"""Cold box for the dispatch aircraft: white insulated shell, front hatch, 16-lamp logger strip."""
from math import pi, radians as deg
from studio import block, cylinder, group, mark, material, mesh, plate, ring

def coldbox(parent, mats, opened=False, lit=16, breach=(), alone=False, seal=None):
    carbon, ebony, alloy, chrome, rubber, lime, led, warm = mats
    shell = material("Insulated shell","eceee9",.52,grain=160)
    shade = material("Shell recess","c9cdc8",.6,grain=140)
    off = material("Lamp off","2b3132",.4)
    hot = material("Breach lamp","ff8a00",.4,glow=.95)
    cool = material("Reading lamp","c4fb23",.3,glow=1.3)
    label = material("Label stock","f7f8f4",.6)
    box = group(parent,"Parcel",(0,0,-1.47))
    W,D,H = 2.06,1.66,1.30
    block(box,"Shell",(0,0,-.05),(W,D,H-.16),shell,.13,steps=6)
    block(box,"Gasket",(0,0,H/2-.155),(W-.03,D-.03,.05),rubber,.02)
    block(box,"Lid",(0,0,H/2-.03),(W+.04,D+.04,.22),shell,.10,steps=6)
    block(box,"Lid grip",(0,-D/2-.03,H/2-.03),(.62,.05,.075),lime,.022)
    for x in (-W/2,W/2):
        for y in (-D/2,D/2):
            block(box,"Corner bumper",(x*.985,y*.985,-H/2+.10),(.26,.26,.22),carbon,.06)
            block(box,"Upper bumper",(x*.985,y*.985,H/2-.02),(.22,.22,.18),carbon,.05)
    for x in (-.60,.60):
        block(box,"Cradle",(x,0,-H/2-.03),(.14,D+.05,.07),ebony,.022)
    # Front hatch, hinged along its lower edge.
    fw,fh = 1.30,.60
    fz = -.20
    front = -D/2
    block(box,"Hatch frame",(-.21,front-.006,fz),(fw+.10,.03,fh+.10),rubber,.012)
    cavity = material("Warm interior","ff7d00",.6,glow=.62)
    if opened:
        block(box,"Cavity back",(-.21,front-.024,fz),(fw,.012,fh),cavity,.006)
        glass = material("Vial glass","dff3ee",.08,0,coat=.8)
        for i in range(6):
            x = -.21-.5+i*.20
            cylinder(box,"Vial",(x,front-.075,fz-.10),.066,.30,glass,.012,n=24)
            cylinder(box,"Vial cap",(x,front-.075,fz+.08),.052,.07,carbon if i%2 else lime,.01,n=24)
    hinge = group(box,"Hatch",(-.21,front-.03,fz-fh/2),(deg(112) if opened else 0,0,0))
    block(hinge,"Hatch panel",(0,-.03,fh/2),(fw,.075,fh),shell,.05,steps=5)
    block(hinge,"Hatch reveal",(0,-.071,fh/2),(fw-.16,.008,fh-.16),shade,.004)
    block(hinge,"Hatch handle",(0,-.10,fh-.10),(.42,.05,.07),lime,.02)
    mark(hinge,(0,-.077,fh/2-.055),.40,carbon,(pi/2,0,0),.006)
    if opened:
        block(hinge,"Hatch liner",(0,.012,fh/2),(fw-.06,.012,fh-.06),shade,.004)
    # Logger: a dark module with 16 lamps, one for each reading.
    lx = .73
    plate(box,"Logger body",(lx,front-.035,fz),(.44,.66,.09),.06,carbon,.02,(pi/2,0,0))
    plate(box,"Logger glass",(lx,front-.083,fz),(.37,.59,.012),.035,ebony,.004,(pi/2,0,0))
    for i in range(16):
        col,row = i%4, i//4
        m = off if i>=lit else (hot if (i+1) in breach else cool)
        cylinder(box,"Lamp",(lx-.12+col*.08,front-.094,fz+.20-row*.133),.027,.012,m,.004,(pi/2,0,0),20)
    # Side label.
    tag = group(box,"Air waybill",(-W/2-.006,-.06,-.12))
    block(tag,"Label",(0,0,0),(.012,.86,.52),label,.004)
    block(tag,"Label band",(-.004,0,.20),(.012,.86,.12),lime,.002)
    for i in range(24):
        block(tag,"Bar",(-.008,-.33+i*.028,-.10),(.004,.008+((i*26)%7)*.002,.20),rubber)
    for i in range(2):
        block(tag,"Rule",(-.008,.0+i*.08,.08-i*.045),(.004,.62-i*.16,.014),alloy)
    if seal:
        tamper_seal(box, carbon, lime, label, hot, broken=seal=="broken")
    if alone:
        return
    block(parent,"Receiver",(0,0,-.673),(1.625,1.354,.218),carbon,.076)
    for x in (-.75,.75):
        for y in (-.59,.59):
            block(parent,"Corner catch",(x,y,-.73),(.238,.217,.222),alloy,.041)
            cylinder(parent,"Suspension",(x,y,-.54),.078,.18,rubber,.01)

# The seal crosses the gap between lid and body, so the lid cannot lift without tearing it.
# Each pair is (y, z) on the front face, from the lid top down to the body.
LID = [(-.67,.739),(-.755,.737),(-.826,.707),(-.856,.64),(-.856,.58),(-.852,.52)]
BODY = [(-.838,.40),(-.838,.32),(-.838,.20),(-.836,.14)]

def ribbon(parent, name, x, width, path, mat, torn=None, cols=12):
    """A flat strip that follows the path. torn is (row, jag): that end gets a ragged edge."""
    pts, faces = [], []
    jag = (0,.8,-.5,1,-.2,.5,-1,.3,-.6,.9,-.3,.6,0)
    for r,(y,z) in enumerate(path):
        for c in range(cols+1):
            dz = torn[1]*jag[c%len(jag)] if torn and r==torn[0]%len(path) else 0
            pts.append((x-width/2+width*c/cols, y, z+dz))
    n = cols+1
    for r in range(len(path)-1):
        for c in range(cols):
            a = r*n+c
            faces.append((a, a+n, a+n+1, a+1))
    return mesh(parent, name, pts, faces, mat)

def tamper_seal(box, ink, lime, paper, residue, broken):
    x, w = -.63, .27
    def front(path, lift): return [(y-lift, z) for y,z in path]
    def stripes(path, name, torn=None):
        for dx in (-.105,.105):
            ribbon(box, name+" edge", x+dx, .032, front(path,.004), lime, torn, 2)
    def serial(y, z0):
        widths = (.014,.008,.022,.008,.008,.018,.012,.008,.02)
        at = x-.075
        for wd in widths:
            block(box,"Seal serial",(at+wd/2,y,z0),(wd,.004,.085),paper)
            at += wd+.0068
    if not broken:
        path = LID+BODY
        ribbon(box,"Seal",x,w,path,ink)
        stripes(path,"Seal")
        serial(-.846,.28)
        return
    top = LID[:-1]+[(-.856,.545)]
    ribbon(box,"Seal upper",x,w,top,ink,(-1,.028))
    stripes(top,"Seal upper")
    # The lower half has come away from the lid and hangs out from the body.
    tail = [(-.985,.385),(-.915,.355),(-.855,.30)]+BODY[2:]
    low = group(box,"Seal tail",(0,0,0))
    ribbon(low,"Seal lower",x,w,tail,ink,(0,.035))
    for dx in (-.105,.105):
        ribbon(low,"Seal lower edge",x+dx,.032,front(tail,.004),lime,(0,.035),2)
    serial(-.846,.21)
    # Tearing leaves a pattern behind where the strip was.
    for row,z in enumerate((.49,.452,.414,.376)):
        for i in range(4):
            block(box,"Seal residue",(x-.102+i*.064+(row%2)*.022,-.843,z),(.038,.006,.026),residue,.002)
