import { BAY_FRAME, type Horizontal } from "@steed/mission";

export const GEOGRAPHY = Object.freeze({
  west: -122.51,
  east: -122.41,
  north: 37.895,
  south: 37.805,
  spanX: BAY_FRAME.eastMetresPerDegree * 0.1,
  spanY: BAY_FRAME.northMetresPerDegree * 0.09,
  heightFactor: 2.25,
});

export const SOURCES = Object.freeze({
  retrieved: "2026-12-23",
  terrain: {
    publisher: "USGS 3DEP",
    date: "2026-11-24",
    url: "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer",
  },
  aerial: {
    publisher: "USDA NAIP via USGS",
    date: "2025-01-09",
    url: "https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer",
  },
  weather: {
    publisher: "NOAA Aviation Weather Center",
    url: "https://aviationweather.gov/data/metar/?id=KSFO",
    observed: "2026-12-23T04:56:00Z",
    station: "KSFO",
    temperatureC: 8.9,
    windDegrees: 220,
    windKnots: 3,
    raw: "METAR KSFO 230456Z 22003KT 10SM FEW200 09/01 A3029 RMK AO2 SLP256 T00890011",
  },
  airspace: {
    publisher: "FAA Class Airspace",
    url: "https://www.arcgis.com/home/item.html?id=c6a62360338e408cb1512366ad61559e",
    from: "2026-10-29T09:01:00Z",
    until: "2026-12-24T09:01:00Z",
  },
});

// Official Class B sectors G, I and J meet in this extract. These four
// geodetic vertices define the three straight common edges through the scene.
function geographic(longitude: number, latitude: number): Horizontal {
  return {
    x: (longitude - BAY_FRAME.originLongitudeE7 / 1e7) * BAY_FRAME.eastMetresPerDegree,
    y: (latitude - BAY_FRAME.originLatitudeE7 / 1e7) * BAY_FRAME.northMetresPerDegree,
  };
}
const hub = geographic(-122.492235, 37.859727);
export const SECTOR_LINES = [
  [hub, geographic(-122.340013, 37.850838)],
  [hub, geographic(-122.384458, 37.925283)],
  [hub, geographic(-122.611124, 37.786394)],
] as const;
export const SECTOR_LABELS = [
  { name: "G", floor: 3000, at: geographic(-122.47, 37.848) },
  { name: "I", floor: 4000, at: geographic(-122.453, 37.866) },
  { name: "J", floor: 5000, at: geographic(-122.483, 37.871) },
] as const;
