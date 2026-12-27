/* Shared constants, application state and small helpers.
   Loaded first; every other script adds its functions to the SolarLidar object. */
(function (app) {
  "use strict";

  app.DEG_TO_RAD = Math.PI / 180;
  app.RAD_TO_DEG = 180 / Math.PI;

  /** Height of the test panel above the ground, meters. Shadows are tested at this height. */
  app.OBSERVER_HEIGHT_M = 2;

  app.MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  /** Shorthand for document.getElementById. */
  app.byId = function (id) {
    return document.getElementById(id);
  };

  /**
   * Everything the page currently shows. One object, changed in place.
   *
   * terrain: the loaded elevation grid, or null. Fields:
   *   elevations (Float32Array, meters, row 0 = north), columns, rows,
   *   cellWidthM, cellHeightM, latitude, longitude (grid center, degrees),
   *   minElevation, maxElevation, name, isSample, tileCount, note,
   *   surround: coarse wider grid for distant ridges, or null
   *     (elevations, columns, rows, cellWidthM, cellHeightM, extentM)
   */
  app.state = {
    terrain: null,
    ready: false,              // true once the shadow worker holds the terrain
    downloadingTerrain: false, // a USGS elevation download is running
    aligningOverlay: false,    // overlay alignment is open: terrain clicks mark landmarks
    planViewActive: false,     // plan view is open: terrain clicks belong to the plan tools
    mode: "live",              // "live" | "day" | "year" | "energy"
    dayOfYear: 355,
    minuteOfDay: 630,          // local standard time
    panelTilt: 38,             // degrees from horizontal
    panelAzimuth: 180,         // degrees clockwise from north
    verticalExaggeration: 1,
    utcOffsetHours: -7,        // standard time zone taken from the longitude
    playing: false,            // "Play day" animation running
    site: null,                // selected site, see site-analysis.js
    siteSamples: null,         // sun samples for the selected site
    monthlyYield: null,        // { shaded, unobstructed }: 12 values each, kWh/m2 per day
    bestAngles: null,          // { year, winter }: optimized tilt and azimuth
    pyramidLevels: [],         // [columns, rows] of each half-resolution copy of the grid
    fastLevel: 0,              // pyramid level used while dragging sliders
    dayLevel: 0,               // pyramid level used for the one-day map
    maxGridSize: 4096          // largest grid side the graphics card accepts as a texture
  };

  /** Eight-point compass name for an azimuth in degrees. */
  app.compassPoint = function (azimuthDeg) {
    return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(azimuthDeg / 45) % 8];
  };

  /** Cell size as text, e.g. "1.00 m" or "12.5 m". */
  app.formatCellSize = function (meters) {
    return meters < 10 ? meters.toFixed(2) + " m" : meters.toFixed(1) + " m";
  };

  /** The error thrown when a download is cancelled. */
  app.abortError = function () {
    return new DOMException("Download cancelled", "AbortError");
  };

  /**
   * Wait for a number of milliseconds.
   * Rejects with an abort error when the optional AbortSignal fires first.
   */
  app.sleep = function (milliseconds, abortSignal) {
    return new Promise(function (resolve, reject) {
      if (abortSignal && abortSignal.aborted) {
        return reject(app.abortError());
      }
      const timer = setTimeout(resolve, milliseconds);
      if (abortSignal) {
        abortSignal.addEventListener("abort", function () {
          clearTimeout(timer);
          reject(app.abortError());
        }, { once: true });
      }
    });
  };
})(window.SolarLidar = window.SolarLidar || {});
