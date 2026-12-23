"""Die-cast thermal printer with a perforated, curved ticket and four wired outputs."""
from math import cos, sin, pi, tau, radians as deg
from random import Random
from studio import (
    bezier, block, cord, cylinder, group, mark, material, mesh, plate, ring,
)

class Paper:
    def __init__(self, printer, materials, interactive):
        self.interactive = interactive
        self.root = group(printer,"Thermal feed")
        self.materials = materials
        self.width = 3.107
        self.feed = bezier((-1.57,2.415),(-2.77,2.428),(-2.996,1.65),(-3.88,1.04),120)
        self.feed += bezier((-3.88,1.04),(-4.776,.422),(-5.665,-.137),(-6.68,.191),120)[1:]
        self.length = sum((b-a).length for a,b in zip(self.feed,self.feed[1:]))
        self.cuts = [0]
        for a,b in zip(self.feed,self.feed[1:]):
            self.cuts.append(self.cuts[-1]+(b-a).length/self.length)

    def point(self,x,s,offset=.0):
        from bisect import bisect_right
        n = min(max(1,bisect_right(self.cuts,s)),len(self.feed)-1)
        ratio = (s-self.cuts[n-1])/(self.cuts[n]-self.cuts[n-1])
        y,z = self.feed[n-1].lerp(self.feed[n],ratio)
        dy,dz = (self.feed[n]-self.feed[n-1]).normalized()
        spring = s*s*(.028*cos(1.72*x+.15)+.012*sin(4.13*x))
        return (x,y+offset*dz,z+spring-offset*dy)

    def sheet(self):
        pts,faces = [],[]
        index = {}
        half = self.width/2
        steps,holes = (6 if self.interactive else 8),20
        across = 16 if self.interactive else 48
        def vert(x,s):
            key = (round(x,6),round(s,6))
            if key not in index:
                index[key] = len(pts)
                pts.append(self.point(x,s))
            return index[key]

        def grid(x0,x1,s0,s1,n,m,tear=False):
            lattice = []
            for j in range(m+1):
                line = []
                for i in range(n+1):
                    cut = .006*(i%2) if tear and j==m else 0
                    line.append(vert(x0+(x1-x0)*i/n,s0+(s1-s0)*j/m+cut))
                lattice.append(line)
            for a,b in zip(lattice,lattice[1:]):
                for i in range(n):
                    faces.append((a[i],b[i],b[i+1],a[i+1]))

        side = .316
        center = half-side
        for a,b,n in [(-half,-center,steps),(-center,center,across),(center,half,steps)]:
            grid(a,b,0,.043,n,7)
            grid(a,b,.958,1,n,4,True)
        grid(-center,center,.043,.958,across,holes*steps)
        for j in range(holes):
            s = .043+(.958-.043)*(j+.5)/holes
            for x in (-half+.5*side,half-.5*side):
                outer,inner = [],[]
                for k in range(4*steps):
                    a = k*pi/(2*steps)-pi*.25
                    u = k%steps / steps
                    nx,ny = [(1,2*u-1),(1-2*u,1),(-1,1-2*u),(2*u-1,-1)][k//steps]
                    outer.append(vert(x+nx*side/2,s+ny*(.958-.043)/(2*holes)))
                    inner.append(vert(x+.049*cos(a),s+.049*sin(a)/self.length))
                for k in range(len(outer)):
                    faces.append((outer[k],outer[k-1],inner[k-1],inner[k]))
        sheet = mesh(self.root,"Perforated stock",pts,faces,self.materials["paper"],smooth=True)
        solid = sheet.modifiers.new("Paper gauge","SOLIDIFY")
        solid.thickness = .012
        solid.offset = -1

    def ink(self,name,x,s,w,h,m):
        samples = 4 if self.interactive else 10
        pts,faces = [],[]
        for i in range(samples+1):
            t = s+h/self.length*(i/samples-.5)
            pts.extend([self.point(x-w/2,t,.007),self.point(x+w/2,t,.007)])
            if i:
                j = i*2
                faces.append((j-2,j,j+1,j-1))
        mesh(self.root,name,pts,faces,m,smooth=True)

    def number(self,x,s,value,mat):
        # The marks live on the paper, matching the curvature of each printed bar.
        display = {"0":"abcdef","1":"bc","2":"abged","3":"abgcd","4":"fgbc"}
        parts = {"a":(0,-.14,.15,.033),"b":(.062,-.07,.033,.14),"c":(.062,.07,.033,.14),
                 "d":(0,.14,.15,.033),"e":(-.062,.07,.033,.14),"f":(-.062,-.07,.033,.14),
                 "g":(0,0,.15,.033)}
        for i,digit in enumerate(str(value).zfill(2)):
            for line in display[digit]:
                u,v,width,height = parts[line]
                self.ink("Sequence",x+i*.218+u,s+v/self.length,width+.012,height+.014,mat)

    def print_rows(self):
        for i,s in enumerate([.208,.390,.577,.775]):
            m = self.materials["ink" if i<3 else "hot_ink"]
            self.number(-1.083,s,i+1,m)
            # A repeated pattern in the final row is a visual duplicate, not a working payment code.
            rng = Random(min(i,2)+42)
            pattern = [2,1,1,2]+[rng.choice([1,1,1,2,2,3]) for _ in range(35)]+[2,1,2,1,1]
            bar_width = 1.705/sum(pattern)
            x = -.597
            for k,count in enumerate(pattern):
                w = count*bar_width
                if k%2==0:
                    self.ink("Printed bar",x+w/2,s,w,.425 if i<3 else .481,m)
                x += w
            for j in range(16):
                self.ink("Cut register",-1.095+j*.145,s+.085,.058,.011,self.materials["perforation"])

def body(device,materials):
    p = materials
    dark,case,metal,black = (p[k] for k in ["gasket","case","metal","black"])
    for x in (-1.926,1.926):
        for y in (-1.419,1.419):
            cylinder(device,"Silicone foot",(x,y,.121),.253,.246,dark,.038,n=48)
    block(device,"Footing",(0,0,.258),(4.615,3.437,.253),black,.124,steps=6)
    block(device,"Enclosure",(0,0,1.212),(4.984,3.869,2.049),case,.211,steps=9)
    block(device,"Inner frame",(0,.322,2.386),(4.805,3.158,.94),black,.162,steps=7)
    for a in (-1,1):
        block(device,"Cheek",(a*2.139,-1.559,2.31),(.512,.674,.876),case,.11,steps=7)
        block(device,"Side shell",(a*2.465,.01,1.874),(.085,3.456,2.985),case,.038,steps=6)
        for i in range(9):
            y = .032+i*.161
            plate(device,"Vent",(a*2.512,y,.911),(.483,.061,.019),.029,dark,.005,(0,pi/2,0))
        for y in (-1.501,1.574):
            for z in (.544,3.131):
                cylinder(device,"Side fastener",(a*2.514,y,z),.055,.016,black,.005,(0,pi/2,0),32)
                cylinder(device,"Socket",(a*2.524,y,z),.024,.009,dark,0,(0,pi/2,0),6)
    block(device,"Platen cavity",(0,-1.447,2.393),(4.193,.359,.739),dark,.075)
    block(device,"Anvil",(0,-1.842,2.114),(4.088,.147,.244),black,.066)
    block(device,"Lower reveal",(0,-1.896,2.016),(3.859,.072,.077),metal,.032)
    for i in range(2):
        z,r = [(2.227,.182),(2.559,.141)][i]
        cylinder(device,"Platen",(0,-1.798,z),r,3.73,black,.021,(0,pi/2,0),64)
        for side in (-1,1):
            for a in range(6):
                x = side*(1.623+a*.041)
                ring(device,"Knurl",(x,-1.798,z),r,.009,metal,(0,pi/2,0))
    block(device,"Upper cover",(0,-.018,3.071),(4.984,3.872,1.081),case,.247,steps=10)
    plate(device,"Lid reveal",(0,.018,3.599),(4.424,3.368,.055),.224,dark,.014)
    plate(device,"Access panel",(0,.018,3.641),(4.347,3.299,.088),.207,p["brushed"],.028,steps=6)
    mark(device,(0,.038,3.691),1.355,p["silver"],thickness=.021)
    for x in (-1.724,1.724):
        cylinder(device,"Hinge",(x,1.776,3.51),.136,.362,black,.021,(0,pi/2,0))
    # Cutting teeth, guards, recessed light guide and a tactile feed button.
    for i in range(68):
        x = -1.708+i*.051
        block(device,"Cutter",(x,-1.867,2.523),(.039,.024,.048),metal,.002,(0,deg(45),0))
    plate(device,"Lens recess",(0,-1.956,3.05),(1.378,.268,.028),.127,dark,.011,(pi/2,0,0))
    plate(device,"LED carrier",(0,-1.976,3.05),(1.222,.145,.028),.068,black,.009,(pi/2,0,0))
    plate(device,"Ready lamp",(0,-1.991,3.05),(1.105,.089,.039),.043,p["lamp"],.012,(pi/2,0,0))
    plate(device,"Button recess",(-1.943,-1.961,3.05),(.314,.318,.029),.151,dark,.01,(pi/2,0,0))
    cylinder(device,"Feed",(-1.943,-1.988,3.05),.124,.062,metal,.014,(pi/2,0,0))
    cylinder(device,"Button face",(-1.943,-2.022,3.05),.091,.021,black,.007,(pi/2,0,0))
    for a in (-1,1):
        block(device,"Feed mark",(-1.943+.026*a,-2.038,3.05),(.016,.008,.082),p["silver"],.003,(0,-a*deg(40),0))
    for i in range(17):
        z=.61+i*.073
        block(device,"Front rib",(0,-1.935,z),(4.241,.027,.019),black,.009)

def outputs(root,p):
    dark,metal = p["black"],p["metal"]
    for i in range(4):
        fault = i==3
        light = p["amber"] if fault else p["signal"]
        shell = p["bronze"] if fault else p["terminal"]
        y = 5.512-3.106*i
        x = 4.348 + i*.082
        angle = deg(29)
        terminal = group(root,"Output %02d"%(i+1),(x,y,0),(0,0,angle))
        block(terminal,"Pad",(0,0,.071),(.779,.779,.151),dark,.069,steps=5)
        block(terminal,"Base",(0,0,.224),(.943,.943,.279),dark,.085,steps=6)
        block(terminal,"Diffuser",(0,0,.36),(.916,.916,.158),light,.064,steps=6)
        block(terminal,"Housing",(0,0,.685),(.964,.964,.591),shell,.097,steps=7)
        plate(terminal,"Indicator well",(0,0,.984),(.488,.169,.029),.082,dark,.009)
        plate(terminal,"Window",(0,0,1.0),(.365,.072,.023),.035,light,.009)
        connectors = [.209,-.209] if i==2 else [0]
        for outlet in connectors:
            for x0,radius,m in [(-.45,.127,metal),(-.515,.102,dark),(-.58,.081,metal)]:
                cylinder(terminal,"Jack",(x0,outlet,.224),radius,.077,m,.009,(0,pi/2,0),24)
            if fault:
                cylinder(terminal,"Empty socket",(-.621,0,.224),.065,.011,p["gasket"],.002,(0,pi/2,0),24)
                ring(terminal,"Socket indicator",(-.63,0,.224),.082,.012,p["amber"],(0,pi/2,0))
        start = (-1.515,1.446-1.562*i,.086)
        sx,sy,_ = start
        # The fourth trace duplicates row three. Output four has no attached cable.
        outlet = .209 if i==2 else (-.209 if fault else 0)
        dx,dy = (4.512,-.70) if fault else (x,y)
        end = (dx-.562*cos(angle)-outlet*sin(angle),dy-.562*sin(angle)+outlet*cos(angle),.224)
        ex,ey,_ = end
        elbow = 1.437+i*.638
        direction = 1 if ey>sy else -1
        d = min(.648,abs(ey-sy)*.399)
        path = [start,(elbow-d,sy,.086)]
        if fault:
            path = [(.395,sy,.024),(1.26,sy,.024)]
            path += bezier(path[-1],(1.698,sy,.024),(1.705,sy,.086),(2.007,sy,.086),14)[1:]
            path.append((elbow-d,sy,.086))
        path += bezier(path[-1],(elbow-d*.42,sy,.086),(elbow,sy+d*.42*direction,.086),
                       (elbow,sy+d*direction,.086),18)[1:]
        path.append((elbow,ey-d*direction,.086))
        path += bezier(path[-1],(elbow,ey-.05*direction,.086),(ex-.395,ey-.21,.224),end,24)[1:]
        cord(root,"Cable jacket",path,.078,dark)
        wire = [(a,b-.042,c+.060) for a,b,c in path]
        cord(root,"Signal trace",wire,.039,light)

def build(interactive=False):
    p = {
        "case":material("Black oxide","393d42",.314,.72,coat=.18,grain=93),
        "brushed":material("Brushed titanium","626466",.31,.79,grain=25,stretch=(.055,5.7,1)),
        "black":material("Black polymer","171a1d",.348,.26,grain=122),
        "terminal":material("Terminal","585e63",.293,.72,coat=.23,grain=113),
        "gasket":material("Dark gasket","0a0c0e",.686,grain=105),
        "metal":material("Steel","777e84",.293,.82,grain=97),
        "silver":material("Stamped silver","ebede7",.256,.62,glow=.08,grain=94),
        "lamp":material("Pilot light","c4ff24",.236,.14,glow=3.1),
        "signal":material("Optical guide","b4ef03",.28,.11,glow=.714),
        "amber":material("Fault guide","ff8604",.28,.11,glow=.66),
        "bronze":material("Anodized orange","bf610a",.357,.59,coat=.168,grain=106),
        "paper":material("Warm thermal stock","e0dfdf",.76,grain=97),
        "ink":material("Thermal ink","191d20",.643),
        "hot_ink":material("Orange ink","b35103",.69),
        "perforation":material("Registration marks","aaa79c",.69),
    }
    root = group(None,"Disbursement")
    device = group(root,"Printer",(-2.049,1.49,0),(0,0,deg(18)))
    body(device,p)
    slip = Paper(device,p,interactive)
    slip.sheet()
    slip.print_rows()
    outputs(root,p)
    return root
