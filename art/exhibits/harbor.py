"""Diorama of a container quay, twin traveling cranes and a coastal feeder ship."""
from math import cos, pi, radians as deg, sin, tau
from random import Random
from mathutils import Vector
from studio import (
    bezier, softbox, beam, block, cord, cylinder, group, mark, material, mesh, plate, ring, rod, skin,
)

def basin(port, paint, interactive):
    w,h = 8.53,7.14
    block(port,"Breakwater",(0,0,-.20),(w,h,.36),paint["ocean"],.028)
    block(port,"Base flange",(0,0,-.326),(w+.015,h+.015,.106),paint["rubber"],.042)
    nx,ny = (98,82) if interactive else (194,164)
    points,faces = [],[]
    for j in range(ny+1):
        for i in range(nx+1):
            x,y = w*(i/nx-.5), h*(j/ny-.5)
            gate = min(1,min(i,j,nx-i,ny-j)*.33)
            crest = .008*sin(16*x + 11*y + 1.05*sin(y*12))
            chop = .0045*sin(31*x-18*y+1.8*cos(9.1*x+5*y)) + .0055*cos(26*y+1.8*sin(x*5.6))
            swell = .006*sin(8*y+7.5*x)
            points.append((x,y,-.014 + gate*(crest+chop+swell)))
            if j and i:
                n = len(points)-1
                faces.append((n-nx-2,n-nx-1,n,n-1))
    mesh(port,"Tidal ripples",points,faces,paint["ocean"],smooth=True)

def quay(port,paint):
    stone,brass,dark,lime = (paint[k] for k in ["concrete","tape","rubber","lime"])
    rng = Random(12)
    def surface(x,y,w,h,n,m):
        block(port,"Caisson",(x,y,.042),(w,h,.246),paint["steel"],.017)
        for a in range(n):
            for b in range(m):
                center = (x+((a+.5)/n-.5)*w,y+((b+.5)/m-.5)*h,.187)
                block(port,"Deck panel",center,(w/n-.012,h/m-.012,.062),
                      stone if rng.random()<.78 else paint["slab"],.004)
    surface(-2.89,0,2.75,7.14,4,10)
    surface(.548,2.77,4.12,1.60,6,2)
    surface(1.429,.289,2.357,3.358,4,5)
    surface(3.44,3.065,1.646,1.01,3,2)
    def edge(x,y,n,axis,length):
        angle = 0 if axis==0 else pi/2
        step = length/n
        for j in range(n):
            u,v = (j-(n-1)*.5)*step,0
            px,py = x+u*cos(angle), y+u*sin(angle)
            block(port,"Fender",(px,py,.068),(.112,.081,.239),dark,.011,(0,0,angle))
            block(port,"Rub rail",(px,py,.185),(step-.012,.067,.075),stone,.008,(0,0,angle))
            if j%2==1:
                block(port,"Quay marking",(px,py,.236),(.21,.048,.012),brass,.003,(0,0,angle))
    edge(-2.89,-3.566,10,0,2.743)
    edge(-1.506,-.80,19,1,5.53)
    edge(2.616,.60,15,1,3.90)
    edge(.248,.30,13,1,3.33)
    edge(1.427,-1.392,9,0,2.37)
    for y in (-1.06,-.51,.08,.67,1.19,1.83,2.33):
        for x in (-1.58,2.54):
            cylinder(port,"Bollard",(x,y,.259),.027,.085,brass,n=8)
            cylinder(port,"Cap",(x,y,.30),.039,.026,dark,n=12)
    pad = group(port,"Landing zone",(-2.963,-2.316,.224))
    plate(pad,"Painted pad",(0,0,0),(2.10,2.10,.016),.055,paint["road"],.004)
    for r,width,m in [(.803,.025,lime),(.627,.011,stone)]:
        ring(pad,"Painted circle",(0,0,.014),r,width,m,n=96)
    for j in range(4):
        side = group(pad,"Approach edge",rot=(0,0,j*pi/2))
        for a in (-.867,.867):
            block(side,"Corner marking",(a,-1,.011),(.31,.039,.009),lime)
        for x in (-.62,-.31,0,.31,.62):
            cylinder(side,"Pad beacon",(x,-.986,.034),.022,.023,paint["lamps"],n=10)
    mark(pad,(0,0,.011),.873,lime,thickness=.009)
    for x in (-2.96,-1.754):
        for k in range(9):
            block(port,"Lane dash",(x,-1.17+k*.368,.224),(.029,.172,.014),paint["chalk"])
    for x,y in [(-1.74,-1.13),(-4.1,-1.2),(-1.72,1.29),(2.409,-1.26),(2.22,2.96)]:
        cylinder(port,"Pier light base",(x,y,.28),.056,.122,dark,n=12)
        rod(port,"Pier light mast",(x,y,.24),(x,y,.87),.016,paint["steel"])
        block(port,"Luminaire",(x,y-.035,.881),(.104,.13,.043),paint["steel"],.007)
        block(port,"Lens",(x,y-.035,.859),(.093,.10,.017),paint["window"],.004)

def freight(parent,loc,paint,color,heading=0,scale=1):
    unit = group(parent,"Container",loc,(0,0,heading))
    unit.scale = (scale,)*3
    m = paint[color]
    block(unit,"Cargo shell",(0,0,.128),(.535,.286,.252),m,.011)
    for i in range(9):
        x = -.22+i*.055
        block(unit,"Corrugation",(x,0,.132),(.019,.297,.232),m)
    for side in (-1,1):
        for y in (-.10,.10):
            block(unit,"Container bolt",(side*.271,y,.132),(.009,.009,.224),paint["steel"])
    for y in (-.12,.12):
        block(unit,"Reinforced edge",(0,y,.251),(.54,.03,.016),m)

def buildings(port,paint):
    metal,wall,black = paint["steel"],paint["wall"],paint["rubber"]
    def warehouse(x,y,w,d,h,windows):
        zone = group(port,"Transit shed",(x,y,.22))
        block(zone,"Warehouse",(0,0,h/2),(w,d,h),wall,.016)
        for j in range(1,12):
            px=(j/12-.5)*w
            block(zone,"Standing seam",(px,-d/2-.004,h*.474),(.007,.008,h*.949),metal)
        for j in range(1,9):
            py=(j/9-.5)*d
            block(zone,"Wall panel",(w/2+.003,py,h*.49),(.009,.006,h*.977),metal)
        block(zone,"Roof parapet",(0,0,h+.016),(w+.051,d+.051,.06),metal,.012)
        block(zone,"Insulation",(0,0,h+.043),(w-.065,d-.065,.047),paint["concrete"],.004)
        for j in range(windows):
            px = (j-(windows-1)/2)*(w-.25)/windows
            pane = paint["window"] if j in (1,2,5) else paint["glass"]
            block(zone,"Clerestory",(px,-d/2-.006,h*.74),((w-.25)/windows-.031,.018,h*.179),pane,.002)
            block(zone,"Glazing bar",(px,-d/2-.016,h*.755),((w-.25)/windows-.03,.009,.013),metal)
        for j in range(6):
            block(zone,"Side glass",(w/2+.006,(j-2.5)*(d-.24)/6,h*.74),
                  (.017,(d-.24)/6-.019,h*.185),paint["glass"],.002)
        for j in range(4):
            py = (j-1.5)*d*.192
            block(zone,"Roof light curb",(0,py,h+.082),(w*.662,.103,.048),wall,.004)
            block(zone,"Roof glazing",(0,py,h+.109),(w*.622,.081,.018),paint["glass"])
        for j in (-1,1):
            block(zone,"Shutter",(w*.229*j,-d/2-.012,.238),(w*.334,.035,.474),metal,.008)
            for k in (-1,1):
                cylinder(zone,"Dock post",(j*w*.229+k*w*.176,-d/2-.073,.119),.019,.238,paint["tape"],.003,n=9)
            for k in range(7):
                block(zone,"Shutter slat",(w*.229*j,-d/2-.034,.041+k*.06),(w*.323,.012,.026),black)
            block(zone,"Apron light",(w*.229*j,-d/2-.032,.518),(.18,.031,.031),paint["window"])
    warehouse(-3.235,.414,1.775,1.50,.879,8)
    warehouse(-3.595,1.922,1.13,1.225,.823,5)
    for i in range(2):
        freight(port,(-1.542,2.466+i*.45,.220),paint,["muted","steel"][i])
    tower = group(port,"Harbor master",(-3.881,-.337,.227))
    tower.scale = (.66,)*3
    block(tower,"Control tower",(0,0,.945),(.553,.509,1.89),wall,.022)
    block(tower,"Gallery",(0,0,1.974),(.614,.576,.191),paint["glass"],.015)
    block(tower,"Gallery roof",(0,0,2.088),(.659,.605,.053),metal,.01)
    for x in (-.165,.182):
        cylinder(tower,"Antenna",(x,0,2.289),.024,.415,metal,n=12)
        cylinder(tower,"Masthead",(x,0,2.51),.022,.044,paint["lamp_warm"],n=12)
    for i in range(3):
        x,y = -3.95+.447*i,-.914
        cylinder(port,"Tank",(x,y,.526),.189,.607,paint["chalk"],.013,n=32)
        for z in (.381,.644,.812):
            ring(port,"Tank band",(x,y,z),.189,.008,metal,n=24)
        cylinder(port,"Breather",(x,y,.856),.061,.07,metal,.01,n=16)
    colors = ["tape","rust","chalk","muted","steel","rust"]
    for i in range(6):
        for j in range(3):
            freight(port,(-.664+i*.570,2.35+j*.35,.22),paint,colors[(i+j*2)%6])
            if (i+j)%4==1:
                freight(port,(-.664+i*.570,2.35+j*.35,.479),paint,colors[(i+j+2)%6])
    for i in range(3):
        for j in range(2):
            freight(port,(.663+j*.589,-.988+.35*i,.22),paint,colors[(i+j*2)%6],scale=.90)

def crane(port,paint,x,y):
    rig = group(port,"Ship to shore crane",(x,y,.221))
    orange,black,steel = paint["gantry"],paint["rubber"],paint["steel"]
    for a in (-1,1):
        for b in (-1,1):
            p = (.408*a,.372*b)
            block(rig,"Truck",(*p,.07),(.15,.375,.139),black,.016)
            block(rig,"Travel beam",(*p,.156),(.164,.408,.095),orange,.014)
            beam(rig,"Pier frame",(*p,.171),(.30*a,.193*b,1.321),.094,.094,orange,.009)
        block(rig,"Cross member",(.328*a,0,.994),(.102,.492,.095),orange,.004)
        for b in (-1,1):
            rod(rig,"Brace",(.33*a,.221*b,.947),(.323*a,-.201*b,1.331),.02,orange)
    for b in (-1,1):
        block(rig,"Box girder",(.488,b*.153,1.364),(3.106,.119,.149),orange,.009)
        block(rig,"Track",(.488,b*.153,1.445),(3.161,.097,.033),steel,.004)
        beam(rig,"Apex",(-.302,b*.165,1.436),(.319,b*.119,2.187),.075,.081,orange,.005)
        beam(rig,"Kingpost",(.319,b*.166,1.414),(.319,b*.119,2.187),.089,.079,orange,.005)
        for ex in (-1.017,1.153,1.977):
            rod(rig,"Stay",(.318,b*.116,2.173),(ex,b*.162,1.445),.012,steel,n=7)
    for j in range(6):
        x0 = -.98+j*.505
        rod(rig,"Gantry span",(x0,-.156,1.438),(x0,.156,1.438),.021,orange,n=7)
    for leg in (-1,1):
        for height in [1.493,1.592]:
            rod(rig,"Rail",(-1.02,.195*leg,height),(2.014,.195*leg,height),.009,steel,n=6)
        for i in range(12):
            x0 = -1.02+i*.276
            rod(rig,"Stanchion",(x0,.195*leg,1.437),(x0,.195*leg,1.592),.008,steel,n=6)
    for t in (-1,1):
        rod(rig,"Ladder stringer",(.508,-.382+.065*t,.215),(.388,-.181+.065*t,1.334),.011,steel,n=6)
    for i in range(13):
        x0,y0,z0=.508-.01*i,-.382+.0168*i,.223+i*.092
        rod(rig,"Ladder rung",(x0,y0-.064,z0),(x0,y0+.064,z0),.0085,steel,n=6)
    block(rig,"Crane cap",(.314,0,2.206),(.171,.376,.064),orange,.012)
    cylinder(rig,"Obstruction lamp",(.314,0,2.271),.04,.073,paint["lamp_warm"],n=12)
    block(rig,"Powerhouse",(-.781,0,1.553),(.451,.312,.228),orange,.018)
    block(rig,"Trolley",(1.614,0,1.286),(.252,.34,.091),black,.01)
    for a in (-1,1):
        for b in (-1,1):
            rod(rig,"Hoist wire",(1.614+.081*a,b*.119,1.289),(1.614+.06*a,b*.119,.82),.007,black,n=6)
    block(rig,"Spreader",(1.614,0,.811),(.235,.489,.073),paint["tape"],.017)
    block(rig,"Cab",(.549,0,1.162),(.228,.302,.266),paint["chalk"],.016)
    block(rig,"Cab glass",(.553,0,1.204),(.234,.309,.113),paint["glass"],.006)

def ship(port,paint):
    feeder = group(port,"Feeder",(3.465,-.714,0))
    outline = [(-.415,-2.161),(.415,-2.161),(.539,-1.943),(.539,1.201),(.451,1.563),(.29,1.814),
               (0,2.108),(-.29,1.814),(-.451,1.563),(-.539,1.201),(-.539,-1.943)]
    for z,w,z2,w2,color in [(-.037,.879,.068,.945,"rust"),(.069,.945,.279,1,"rubber"),
                            (.28,1,.313,.99,"steel")]:
        pts,fs = skin([[(x*m,y*m,h) for x,y in outline] for h,m in [(z,w),(z2,w2)]])
        mesh(feeder,"Hull",pts,fs,paint[color],.008)
    colors = ["chalk","rust","steel","tape","muted","rust"]
    for i in range(4):
        for j in range(3):
            p = ((j-1)*.312,-.854+i*.579)
            c = colors[(i+j*2)%len(colors)]
            freight(feeder,(*p,.312),paint,c,pi/2)
            if j<2 and i!=2:
                freight(feeder,(*p,.572),paint,colors[(i+j+2)%6],pi/2)
    block(feeder,"Superstructure",(0,-1.579,.515),(.863,.673,.415),paint["chalk"],.016)
    block(feeder,"Bridge",(0,-1.554,.814),(.669,.414,.254),paint["wall"],.019)
    block(feeder,"Windows",(0,-1.554,.857),(.682,.428,.088),paint["glass"],.008)
    block(feeder,"Sun visor",(0,-1.554,.956),(.769,.49,.047),paint["chalk"],.008)
    for j in range(5):
        block(feeder,"Window mullion",((j-2)*.149,-1.776,.857),(.018,.031,.088),paint["chalk"])
    for j in range(4):
        block(feeder,"Porthole",(.433,-1.354-.121*j,.596),(.019,.067,.073),paint["glass"])
    cylinder(feeder,"Funnel",(-.231,-1.834,.858),.109,.309,paint["rust"],.007,n=16)
    cylinder(feeder,"Funnel cap",(-.231,-1.834,1.021),.109,.06,paint["rubber"],n=16)
    rod(feeder,"Radar mast",(0,-1.48,.936),(0,-1.48,1.417),.023,paint["chalk"])
    rod(feeder,"Radar array",(-.167,-1.48,1.299),(.167,-1.48,1.299),.024,paint["chalk"])
    for sign in (-1,1):
        for j in range(16):
            y0=-1.92+j*.201
            rod(feeder,"Guardrail stanchion",(.507*sign,y0,.301),(.507*sign,y0,.424),.007,paint["wall"],n=6)
        for z in (.367,.424):
            rod(feeder,"Guardrail",(.507*sign,-1.92,z),(.507*sign,1.116,z),.007,paint["wall"],n=6)
        ring(feeder,"Life ring",(.445*sign,-1.592,.48),.069,.015,paint["gantry"],(0,pi/2,0),24)
    for y in (-1.782,-1.4):
        for j in range(5):
            block(feeder,"Engine vent",(.432,y,.418+j*.014),(.021,.133,.008),paint["steel"])
    for x in (-.224,.224):
        cylinder(feeder,"Winch",(x,1.609,.372),.079,.112,paint["steel"],.012,n=12)

def corridor():
    # The route rises through the inlet. One copper beacon sits outside the return arc.
    line = group(None,"Flight path")
    clear = material("Route light","bbfb0d",.29,.03,glow=.79)
    incident = material("Route deviation","ff8501",.284,.02,glow=.58)
    socket = material("Beacon rim","1d211e",.28,.47)
    segments = [
        ((-2.91,-.947,.262),(-2.305,-1.415,.31),(-2.001,-2.604,.461),(-1.343,-2.39,.477)),
        ((-1.343,-2.39,.477),(-.582,-2.142,.505),(-1.431,-.17,.839),(-.168,.177,1.123)),
        ((-.168,.177,1.123),(.378,.295,1.248),(.91,.385,1.324),(1.342,.77,2.157)),
        ((1.342,.77,2.157),(1.684,1.089,2.79),(1.965,1.441,2.798),(2.507,1.842,2.758)),
        ((2.507,1.842,2.758),(3.052,2.24,2.721),(3.59,2.565,2.465),(4.072,2.795,2.463)),
    ]
    path = []
    for seg in segments:
        path += bezier(*seg,30)[:-1]
    path.append(Vector(segments[-1][-1]))
    marks = [0]
    for a,b in zip(path,path[1:]):
        marks.append(marks[-1]+(b-a).length)
    def position(s):
        from bisect import bisect_right
        t = s*marks[-1]
        k = max(1,min(len(path)-1,bisect_right(marks,t)))
        point = path[k-1].lerp(path[k],(t-marks[k-1])/(marks[k]-marks[k-1]))
        a = min(max(0,(s-.245)/.249),1)
        lift = 2.95*a*a*(3-2*a)
        return point + Vector((0,-lift*cos(deg(21)),lift*sin(deg(21))))
    count = 59
    for i in range(count):
        m = incident if 42<=i<=51 else clear
        if i%5==4: continue
        points = [position((i+k*.25)/count) for k in range(5)]
        cord(line,"Light path",points,.023,m,2)
    for i in [*range(0,60,5),59]:
        m = incident if i==45 else clear
        p = position(i/count)
        size = .127 if i==45 else .076
        cylinder(line,"Route beacon",p,size,.052,m,.009,(deg(69),0,0),32)
        ring(line,"Beacon socket",p,size,.022,socket,(deg(69),0,0),24)
        if i==45:
            ring(line,"Amber perimeter",p,size+.055,.017,incident,(deg(69),0,0),32)
    return line

def landside(port,p):
    # Folded steel loading ramp and transfer gate.
    dock = group(port,"Service ramp",(3.37,2.996,.244))
    block(dock,"Raised platform",(.34,0,.097),(.631,.539,.191),p["steel"],.017)
    block(dock,"Ramp",(-.261,0,.099),(.66,.542,.054),p["slab"],.01,(0,-.264,0))
    for a in (-1,1):
        beam(dock,"Edge rail",(-.594,.251*a,.053),(.042,.251*a,.23),.028,.036,p["tape"])
        block(dock,"Safety strip",(.34,.252*a,.196),(.629,.027,.018),p["tape"])
    for i in range(5):
        block(dock,"Ramp cleat",(-.469+.099*i,0,.071+i*.027),(.02,.479,.014),p["road"])
    for x,y,heading in [(-1.972,.844,0),(1.029,1.235,pi/2)]:
        tractor = group(port,"Yard tractor",(x,y,.222),(0,0,heading))
        block(tractor,"Truck frame",(0,0,.104),(.271,.524,.128),p["rubber"],.024)
        block(tractor,"Tractor",(0,-.143,.247),(.292,.235,.21),p["tape"],.036)
        block(tractor,"Windscreen",(0,-.143,.269),(.296,.241,.09),p["glass"],.012)
        for a in (-1,1):
            for b in (-1,1):
                cylinder(tractor,"Wheel",(.138*a,.17*b,.076),.074,.062,p["rubber"],.008,(0,pi/2,0),16)
        block(tractor,"Trailer",(0,.133,.226),(.286,.267,.139),p["wall"],.008)

def build(interactive=False):
    paint = {
        "concrete":material("Concrete","787b78",.79,grain=57),
        "slab":material("Weathered deck","6d726f",.71,grain=45),
        "road":material("Tarmac","333b3f",.79,grain=40),
        "wall":material("Warehousing","888f8c",.61,.21,grain=77),
        "steel":material("Corten gray","535f67",.48,.59),
        "rubber":material("Hull","1b242b",.39,.32),
        "glass":material("Windows","334651",.163,.66),
        "ocean":material("Pacific","164650",.215,.37,coat=.49,grain=31,stretch=(.42,1,1)),
        "chalk":material("Salt","c2c5bc",.49,.27),
        "rust":material("Freight","a1452b",.48,.33),
        "muted":material("Marine blue","456f78",.42,.33),
        "tape":material("Safety paint","db972f",.49,.16),
        "gantry":material("Vermilion","cf511d",.38,.43,coat=.19),
        "lime":material("Landing zone","c5fb22",.39,.18,glow=.24),
        "lamps":material("LED lighting","caff32",.3,glow=4),
        "lamp_warm":material("Mast lighting","ff7804",.23,glow=4),
        "window":material("Warm glazing","ffc380",.29,.26,glow=.57),
    }
    port = group(None,"Port of departure",rot=(0,0,deg(-28)))
    basin(port,paint,interactive)
    quay(port,paint)
    buildings(port,paint)
    ship(port,paint)
    for x,y in [(1.864,-.623),(1.929,2.007)]:
        crane(port,paint,x,y)
    for x in (1.454,2.28):
        block(port,"Crane rail",(x,.571,.235),(.038,3.672,.046),paint["steel"],.004)
    landside(port,paint)
    route = corridor()
    route.parent = port
    route.rotation_euler.z = deg(28)
    softbox("High sun",(2.1,.33,10.0),1290,1.108,"fff0d3",(-2.0,-1.2,0))
    return port
