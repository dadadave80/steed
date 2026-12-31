#!/bin/sh
# Renders the Blender pictures in apps/web/public/ship. Needs blender, magick and cwebp.
# studio.py and harbor.py come from art/exhibits. Run it as: sh art/shipments/build.sh <output folder>
# The bay pictures come from the live terrain, not from Blender: see bay/capture.ts.
# trip-map.webp is bay-wide.webp cut and toned by hand. No command for it was kept.
set -e
SRC=$(cd "$(dirname "$0")" && pwd)
mkdir -p "${1:?output folder}"
D=$(cd "$1" && pwd)
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
cd "$W"
export PYTHONDONTWRITEBYTECODE=1 BLENDER_USER_RESOURCES="$W/blender"
shot() { blender --background --factory-startup --disable-autoexec --python-exit-code 1 --python "$SRC/shot.py" -- "$1" --w "$2" --samples "$3" --out "$W/$1.png"; }
shot lampscold 1400 110; shot lampswarm 1400 110; shot sealed 1400 110; shot broken 1400 110
shot closed 1000 96; shot open 1000 96; shot hero 2400 120
for n in closed open; do magick $n.png -resize 760x -crop 760x334+0+125 +repage s.png; cwebp -quiet -q 86 -alpha_q 92 s.png -o "$D/drone-$n.webp"; done
# Fade the shadow out before the edge of the picture, so no rectangle shows on the dark page.
feather() { # in, crop, size, box to keep, blur, out
  magick "$1" -crop "$2" +repage t.png; magick t.png -alpha extract a.png
  magick -size "$3" xc:black -fill white -draw "rectangle $4" -blur "0x$5" m.png
  magick a.png m.png -compose multiply -composite k.png; magick t.png k.png -alpha off -compose copy_opacity -composite "$6"
}
boxed() { feather "$1.png" 1160x840+140+140 1160x840 "70,70 1090,770" 28 b.png; cwebp -quiet -q 86 -alpha_q 92 b.png -o "$D/$2.webp"; }
boxed lampscold box; boxed sealed box-sealed; boxed broken box-seal-broken
feather hero.png 2400x1380+0+500 2400x1380 "150,-200 2600,1270" 45 h.png; cwebp -quiet -q 84 -alpha_q 92 h.png -o "$D/hero.webp"
magick h.png -resize 1200x h2.png; cwebp -quiet -q 84 -alpha_q 90 h2.png -o "$D/hero-small.webp"
# The orange lamps, cut from the warm render at the spot where the page lays them over box.webp.
magick lampswarm.png -crop 130x220+958+534 +repage l.png; cwebp -quiet -q 90 l.png -o "$D/box-lamps.webp"
# The box for a refused trip: the last row of orange lamps laid over box.webp.
magick l.png -crop 130x55+0+165 +repage row.png
magick "$D/box.webp" row.png -geometry +818+559 -composite four.png
cwebp -quiet -q 86 -alpha_q 92 four.png -o "$D/box-four-warm.webp"
