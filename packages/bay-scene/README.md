# San Francisco Bay scene

`BayScene` is a controlled React view for an operator inspecting a simulated delivery. It consumes the same immutable observation log as `missionWitness`. Its only outbound interaction is a request to seek playback. A camera change or a scrub cannot edit an observation, sign evidence, dispatch a vehicle or move funds.

Serve the two files in `assets/` from `/bay/` at the app origin. Provide a parent with a definite height. The map reserves 125 px at the bottom on desktop and up to 290 px below 760 px wide. Use `compact` for an illustration that fills its frame. The compact illustration omits inspection controls, so keep the source credits available on the surrounding site.

```tsx
import { BayScene } from "@steed/bay-scene";

<BayScene
  progress={timeSeconds / 450}
  deviation={true}
  camera="overview"
  zoom={1}
  onSeek={setProgress}
/>;
```

The camera accepts `overview`, `follow` or `exception`. Zoom is a multiplier from 1 to 4. Playback position is normalized from 0 to 1. The flight and the rotor animation stop whenever the caller pauses. Either `reducedMotion` or the system preference disables blade animation.

**Map data** opens an accessible dialog with a keyboard-operable table of the 16 measurements, a flat projection switch, an archived airspace overlay and attribution. Selecting a row seeks to that sample when `onSeek` is supplied. A missing WebGL 2 context falls back to a georeferenced photo and a heading arrow. The projected line connects observations for playback. Only the distance from each scheduled reference point counts toward the 50 m test.

## Geographic data and credits

All source snapshots were retrieved on December 23, 2026. The common coverage is west −122.51°, south 37.805°, east −122.41°, north 37.895°. Both rasters use EPSG:4326. The local display grid is the [same fixed projection as the telemetry adapter](../telemetry/README.md). The two depots, aircraft, lighting, water and route are illustrative. The relief view applies 2.25× vertical exaggeration. It cannot establish flight clearance.

- **USGS and USDA, The National Map, Orthoimagery.** The [NAIP natural-color service](https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer) is dated January 9, 2025. `ortho.jpg` is its unmodified [3,200 × 2,880 pixel export](https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage?bbox=-122.51,37.805,-122.41,37.895&bboxSR=4326&imageSR=4326&adjustAspectRatio=false&size=3200,2880&bandIds=0,1,2&format=jpg&compressionQuality=80&f=image), sampled at approximately 2.75 m east and 3.47 m north. The service date identifies the mosaic. Individual image acquisition dates were unavailable for this extract.
- **USGS, The National Map, 3D Elevation Program.** [3DEP bare earth](https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer) service dated November 24, 2026. The [1,200 × 1,080 floating-point grid](https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage?bbox=-122.51,37.805,-122.41,37.895&bboxSR=4326&imageSR=4326&adjustAspectRatio=false&size=1200,1080&format=tiff&pixelType=F32&interpolation=RSP_BilinearInterpolation&f=image) has approximately 7.33 m east and 9.25 m north spacing. The [USGS terms for National Map services](https://www.usgs.gov/faqs/what-are-terms-uselicensing-map-services-and-data-national-map) identify these map data as public domain.
- **Federal Aviation Administration, Air Traffic Organization, Mission Support Services, Aeronautical Information Services.** The [FAA Class Airspace public dataset](https://www.arcgis.com/home/item.html?id=c6a62360338e408cb1512366ad61559e) carried an effective interval of October 29 through December 24, 2026, both at 09:01 UTC. This scene shows only shared edges of the San Francisco Class B sectors G, I and J from the [source features](https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services/Class_Airspace/FeatureServer/0/query?where=OBJECTID%20IN%20%28300%2C302%2C303%29&outFields=*&outSR=4326&f=geojson). Sector floor labels use feet above mean sea level. This is a historical excerpt. Other restrictions, airspace classes and temporary changes are omitted.
- **NOAA National Weather Service, Aviation Weather Center.** The [METAR API](https://aviationweather.gov/data/api/) gave the KSFO observation at 04:56 UTC on December 23, 2026. The [source values and report](src/context.ts) are preserved. KSFO is outside the route. See the [NWS public-use notice](https://www.weather.gov/disclaimer). No live conditions or agency endorsements are implied.

## Checking the assets

Run `bun test packages/mission packages/telemetry packages/bay-scene`. Tests check the two shipped file hashes and compare GPU camera math with the independent SVG and CSS projections for every sample. They also check the constrained proof outputs and the round-trip from synthetic MAVLink records.

`relief.png` encodes a square-root height in the grayscale channel, with coastal visibility in the alpha channel. Heights below 0.65 m and empty ocean tiles become water. To inspect conversion, place the exact source GeoTIFF under `packages/bay-scene/artifacts/local/relief.tif` and run `bun packages/bay-scene/scripts/relief.ts`. The converter verifies the original SHA-256 first. National Map services can update over time. The checked-in assets allow this version to run offline.
