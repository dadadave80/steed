import localFont from "next/font/local";

// Mona Sans, from this site. One file holds every weight and width. The second has the letters of more languages and is
// fetched only when a name needs one.
const mona = localFont({
  src: "./mona-sans.woff2",
  variable: "--mona",
  weight: "200 900",
  display: "swap",
  fallback: ["Helvetica Neue", "Arial"],
  declarations: [
    { prop: "font-stretch", value: "75% 125%" },
    {
      prop: "unicode-range",
      value:
        "U+20-7E, U+A0-AC, U+AE-B4, U+B6-FF, U+131, U+152-153, U+2C6, U+2DA, U+2DC, U+300-304, U+308-309, U+323, U+1EA0-1EA1, U+1EA4-1EAD, U+1EB8-1EB9, U+1EBE-1EC7, U+1ECC-1ECD, U+1ED0-1ED9, U+2013-2014, U+2018-201A, U+201C-201E, U+2022, U+2026, U+2039-203A, U+2044, U+20AC, U+2122, U+2191, U+2193, U+2212",
    },
  ],
});
const more = localFont({
  src: "./mona-sans-ext.woff2",
  variable: "--mona-more",
  weight: "200 900",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-stretch", value: "75% 125%" },
    {
      prop: "unicode-range",
      value:
        "U+100-130, U+132-137, U+139-148, U+14A-14D, U+150-151, U+154-17E, U+192, U+1E6-1E7, U+218-21B, U+237, U+2C7, U+2DD, U+1E80-1E85, U+1E9E, U+1EF2-1EF9, U+20A9-20AA, U+20B8-20BA, U+20BF, U+2113",
    },
  ],
});

/** The class that makes both fonts known to the shipments' styles. */
export const shipFonts = `${mona.variable} ${more.variable}`;
