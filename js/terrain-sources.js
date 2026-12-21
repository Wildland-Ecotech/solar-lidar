/* Where terrain comes from: USGS 3DEP downloads, GeoTIFF files, and a synthetic sample.
   Every source returns the terrain object described in core.js. */
(function (app) {
  "use strict";

  const DEG_TO_RAD = app.DEG_TO_RAD;
  const RAD_TO_DEG = app.RAD_TO_DEG;
  const TILE_PIXELS = 512; // side of one USGS request
  const ELEVATION_SERVICE = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage";
  const EARTH_RADIUS_M = 6378137; // Web Mercator sphere

  /** True for a plausible elevation in meters; false for no-data markers and NaN. */
  function isValidElevation(value) {
    return value > -500 && value < 9000;
  }

  /**
   * Replace missing values with the lowest valid elevation, in place.
   * @returns {number[]} [minimum, maximum] of the valid values
   */
  function fillMissingElevations(elevations) {
    let minimum = Infinity;
    let maximum = -Infinity;
    let missing = 0;
    for (let index = 0; index < elevations.length; index++) {
      const value = elevations[index];
      if (!isValidElevation(value)) {
        missing++;
        continue;
      }
      if (value < minimum) {
        minimum = value;
      }
      if (value > maximum) {
        maximum = value;
      }
    }
    if (missing === elevations.length) {
      throw new Error("No elevation values in this area. 3DEP covers the US and territories.");
    }
    if (missing) {
      for (let index = 0; index < elevations.length; index++) {
        if (!isValidElevation(elevations[index])) {
          elevations[index] = minimum;
        }
      }
    }
    return [minimum, maximum];
  }

  /** Build a terrain object from a cleaned elevation grid. */
  function makeTerrain(elevations, columns, rows, cellWidthM, cellHeightM, latitude, longitude, name, isSample) {
    const [minElevation, maxElevation] = fillMissingElevations(elevations);
    return {
      elevations: elevations,
      columns: columns,
      rows: rows,
      cellWidthM: cellWidthM,
      cellHeightM: cellHeightM,
      latitude: latitude,
      longitude: longitude,
      minElevation: minElevation,
      maxElevation: maxElevation,
      name: name,
      isSample: !!isSample,
      surround: null
    };
  }

  /**
   * Grid size and tiling for a square area.
   * @param {number} extentM width of the area, meters
   * @param {number} requestedCellM wanted cell size, meters
   * @returns {{cellsPerSide, tilesPerSide, tilePixels, cellSizeM}}
   */
  function planGrid(extentM, requestedCellM) {
    let cellsPerSide = Math.round(extentM / requestedCellM);
    if (cellsPerSide <= TILE_PIXELS) {
      return { cellsPerSide: cellsPerSide, tilesPerSide: 1, tilePixels: cellsPerSide, cellSizeM: extentM / cellsPerSide };
    }
    // Larger areas use whole tiles, capped at the largest grid the graphics card accepts.
    cellsPerSide = Math.min(app.state.maxGridSize, Math.ceil(cellsPerSide / TILE_PIXELS) * TILE_PIXELS);
    return { cellsPerSide: cellsPerSide, tilesPerSide: cellsPerSide / TILE_PIXELS, tilePixels: TILE_PIXELS, cellSizeM: extentM / cellsPerSide };
  }

  /**
   * One square elevation tile, from the browser's saved tiles or from USGS.
   * @param {number[]} boundingBox [west, south, east, north] in Web Mercator meters
   * @param {number} pixels side of the tile
   * @param {object} job download bookkeeping, see app.js
   * @returns {Promise<Float32Array>} elevations in meters, row 0 = north
   */
  async function fetchTile(boundingBox, pixels, job) {
    const key = boundingBox.map(function (value) { return value.toFixed(2); }).join(",") + "|" + pixels;
    const saved = job.forceDownload ? null : await app.storage.loadTile(key);
    if (saved && saved.length === pixels * pixels) {
      job.tilesReused++;
      return saved;
    }
    const url = ELEVATION_SERVICE + "?bbox=" + boundingBox.join(",") +
      "&bboxSR=3857&imageSR=3857&size=" + pixels + "," + pixels +
      "&format=tiff&pixelType=F32&noDataInterpretation=esriNoDataMatchAny&interpolation=RSP_BilinearInterpolation&f=image";
    // An unreadable reply is downloaded once more before giving up.
    for (let unreadableReplies = 0; ; unreadableReplies++) {
      const buffer = await app.usgs.fetchBuffer(url, job);
      try {
        const tiff = await GeoTIFF.fromArrayBuffer(buffer);
        const image = await tiff.getImage();
        if (image.getWidth() !== pixels || image.getHeight() !== pixels) {
          const error = new Error("USGS returned a " + image.getWidth() + " × " + image.getHeight() + " tile where " + pixels + " × " + pixels + " was requested");
          error.fatal = true;
          throw error;
        }
        const elevations = Float32Array.from(await image.readRasters({ interleave: true }));
        if (await app.storage.saveTile(key, elevations)) {
          job.tilesStored++;
        }
        return elevations;
      } catch (error) {
        if (error.fatal || unreadableReplies >= 1) {
          throw error.fatal ? error : new Error("USGS sent a tile that could not be read as a TIFF (" + error.message + ")");
        }
      }
    }
  }

  /**
   * Download a square of USGS 3DEP elevation centered on a point.
   * Also fetches a coarse wider surround so distant ridges cast shadow into the area.
   *
   * @param {number} latitude
   * @param {number} longitude
   * @param {number} extentM width of the area, meters on the ground
   * @param {number} requestedCellM
   * @param {object} job download bookkeeping, see app.js
   */
  async function downloadUsgsTerrain(latitude, longitude, extentM, requestedCellM, job) {
    // Web Mercator stretches distances by 1/cos(latitude); requests are sized to match the ground.
    const centerX = EARTH_RADIUS_M * longitude * DEG_TO_RAD;
    const centerY = EARTH_RADIUS_M * Math.log(Math.tan(Math.PI / 4 + latitude * DEG_TO_RAD / 2));
    const mercatorScale = 1 / Math.cos(latitude * DEG_TO_RAD);
    const halfWidth = extentM / 2 * mercatorScale;

    const grid = planGrid(extentM, requestedCellM);
    const cellsPerSide = grid.cellsPerSide;
    const tilesPerSide = grid.tilesPerSide;
    const tilePixels = grid.tilePixels;
    const elevations = new Float32Array(cellsPerSide * cellsPerSide);
    const tileSpan = 2 * halfWidth / tilesPerSide;

    const pendingTiles = [];
    for (let tileRow = 0; tileRow < tilesPerSide; tileRow++) {
      for (let tileColumn = 0; tileColumn < tilesPerSide; tileColumn++) {
        pendingTiles.push([tileColumn, tileRow]);
      }
    }
    job.tileCount = tilesPerSide * tilesPerSide;
    job.tilesDone = 0;
    job.onProgress();

    // Each runner takes tiles from the shared list until it is empty. The extra
    // runners of the fast pace stop as soon as USGS refuses a request.
    const runTiles = async function (runnerIndex) {
      while (pendingTiles.length) {
        if (runnerIndex > 0 && app.usgs.queue.slowedDown) {
          return;
        }
        const [tileColumn, tileRow] = pendingTiles.shift();
        const tile = await fetchTile([
          centerX - halfWidth + tileColumn * tileSpan,
          centerY + halfWidth - (tileRow + 1) * tileSpan,
          centerX - halfWidth + (tileColumn + 1) * tileSpan,
          centerY + halfWidth - tileRow * tileSpan
        ], tilePixels, job);
        // Copy the tile into its place in the stitched grid, row by row.
        for (let row = 0; row < tilePixels; row++) {
          elevations.set(tile.subarray(row * tilePixels, (row + 1) * tilePixels), (tileRow * tilePixels + row) * cellsPerSide + tileColumn * tilePixels);
        }
        job.tilesDone++;
        job.onProgress();
      }
    };
    try {
      await Promise.all([0, 1, 2].slice(0, Math.min(app.usgs.queue.concurrency, pendingTiles.length)).map(runTiles));
    } catch (error) {
      job.abortController.abort(); // stop the other requests of this download
      throw error;
    }

    const terrain = makeTerrain(elevations, cellsPerSide, cellsPerSide, grid.cellSizeM, grid.cellSizeM, latitude, longitude,
      "USGS 3DEP · " + latitude.toFixed(4) + ", " + longitude.toFixed(4));
    terrain.tileCount = tilesPerSide * tilesPerSide;

    if (extentM < 16000) {
      const surroundExtentM = Math.min(32000, Math.max(20000, extentM * 4));
      const surroundHalfWidth = surroundExtentM / 2 * mercatorScale;
      job.loadingSurround = true;
      job.onProgress();
      try {
        const surroundElevations = (await fetchTile([
          centerX - surroundHalfWidth,
          centerY - surroundHalfWidth,
          centerX + surroundHalfWidth,
          centerY + surroundHalfWidth
        ], TILE_PIXELS, job)).slice();
        fillMissingElevations(surroundElevations);
        terrain.surround = {
          elevations: surroundElevations,
          columns: TILE_PIXELS,
          rows: TILE_PIXELS,
          cellWidthM: surroundExtentM / TILE_PIXELS,
          cellHeightM: surroundExtentM / TILE_PIXELS,
          extentM: surroundExtentM
        };
      } catch (error) {
        if (error.name === "AbortError") {
          throw error;
        }
        terrain.note = " The wider surround did not load (" + error.message + "), so ridges outside this area cast no shadow. Press Load again in a few minutes to add it; the tiles are kept.";
      }
    }
    return terrain;
  }

  /**
   * UTM coordinates to latitude and longitude (WGS84 / NAD83), standard series expansion.
   * @param {number} easting meters
   * @param {number} northing meters, northern hemisphere
   * @param {number} zone UTM zone number
   * @returns {number[]} [latitude, longitude] in degrees
   */
  function utmToLatLon(easting, northing, zone) {
    const semiMajorAxis = 6378137;
    const eccentricitySquared = 0.00669438;        // e^2
    const scaleFactor = 0.9996;                    // k0
    const secondEccentricitySquared = eccentricitySquared / (1 - eccentricitySquared); // e'^2
    const x = easting - 500000;
    const meridianArc = northing / scaleFactor;    // M
    const mu = meridianArc / (semiMajorAxis * (1 - eccentricitySquared / 4 - 3 * eccentricitySquared * eccentricitySquared / 64 - 5 * eccentricitySquared * eccentricitySquared * eccentricitySquared / 256));
    const e1 = (1 - Math.sqrt(1 - eccentricitySquared)) / (1 + Math.sqrt(1 - eccentricitySquared));
    const footprintLatitude = mu +                 // phi1
      (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) +
      (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu) +
      (151 * e1 ** 3 / 96) * Math.sin(6 * mu);
    const primeVerticalRadius = semiMajorAxis / Math.sqrt(1 - eccentricitySquared * Math.sin(footprintLatitude) ** 2); // N1
    const tanSquared = Math.tan(footprintLatitude) ** 2;                    // T1
    const cosTerm = secondEccentricitySquared * Math.cos(footprintLatitude) ** 2; // C1
    const meridianRadius = semiMajorAxis * (1 - eccentricitySquared) / Math.pow(1 - eccentricitySquared * Math.sin(footprintLatitude) ** 2, 1.5); // R1
    const d = x / (primeVerticalRadius * scaleFactor);                       // D
    const latitude = footprintLatitude - (primeVerticalRadius * Math.tan(footprintLatitude) / meridianRadius) * (
      d * d / 2 -
      (5 + 3 * tanSquared + 10 * cosTerm - 4 * cosTerm * cosTerm - 9 * secondEccentricitySquared) * d ** 4 / 24 +
      (61 + 90 * tanSquared + 298 * cosTerm + 45 * tanSquared * tanSquared - 252 * secondEccentricitySquared - 3 * cosTerm * cosTerm) * d ** 6 / 720);
    const longitudeOffset = (
      d -
      (1 + 2 * tanSquared + cosTerm) * d ** 3 / 6 +
      (5 - 2 * cosTerm + 28 * tanSquared - 3 * cosTerm * cosTerm + 8 * secondEccentricitySquared + 24 * tanSquared * tanSquared) * d ** 5 / 120) / Math.cos(footprintLatitude);
    return [latitude * RAD_TO_DEG, (zone - 1) * 6 - 177 + longitudeOffset * RAD_TO_DEG];
  }

  /**
   * Read a GeoTIFF elevation file chosen by the user.
   * Handles geographic (degree) grids and UTM grids; other projections fall back
   * to the typed latitude and longitude for the sun position.
   */
  async function loadGeoTiff(file) {
    const tiff = await GeoTIFF.fromBlob(file);
    const fullImage = await tiff.getImage(0);
    const bounds = fullImage.getBoundingBox(); // [west, south, east, north]
    const geoKeys = fullImage.getGeoKeys() || {};
    const fullColumns = fullImage.getWidth();
    const fullRows = fullImage.getHeight();
    // Shrink files larger than the graphics card's texture limit.
    const shrink = Math.min(1, app.state.maxGridSize / Math.max(fullColumns, fullRows));
    const columns = Math.max(2, Math.round(fullColumns * shrink));
    const rows = Math.max(2, Math.round(fullRows * shrink));

    // Prefer the smallest built-in overview that is still large enough.
    let image = fullImage;
    try {
      const imageCount = await tiff.getImageCount();
      for (let index = 1; index < imageCount; index++) {
        const overview = await tiff.getImage(index);
        if (overview.getWidth() >= columns && overview.getWidth() < image.getWidth() &&
            Math.abs(overview.getWidth() / overview.getHeight() - fullColumns / fullRows) < 0.05) {
          image = overview;
        }
      }
    } catch (error) {
      // No readable overviews: use the full image.
    }
    const rasters = await image.readRasters(shrink < 1 || image !== fullImage
      ? { interleave: true, width: columns, height: rows, resampleMethod: "bilinear" }
      : { interleave: true });

    let latitude;
    let longitude;
    let cellWidthM;
    let cellHeightM;
    let note = "";
    const boundsLookLikeDegrees = Math.abs(bounds[0]) <= 180 && Math.abs(bounds[2]) <= 180 && Math.abs(bounds[1]) <= 90 && Math.abs(bounds[3]) <= 90;
    if (geoKeys.GTModelTypeGeoKey === 2 || boundsLookLikeDegrees) {
      // Geographic grid: convert degrees to meters at the center latitude.
      longitude = (bounds[0] + bounds[2]) / 2;
      latitude = (bounds[1] + bounds[3]) / 2;
      cellWidthM = (bounds[2] - bounds[0]) * 111320 * Math.cos(latitude * DEG_TO_RAD) / columns;
      cellHeightM = (bounds[3] - bounds[1]) * 110574 / rows;
    } else {
      // Projected grid: EPSG codes for NAD83 UTM, WGS84 UTM north and NAD83(2011) UTM.
      const epsg = geoKeys.ProjectedCSTypeGeoKey || 0;
      const metersPerUnit = (geoKeys.ProjLinearUnitsGeoKey === 9002 || geoKeys.ProjLinearUnitsGeoKey === 9003) ? 0.3048 : 1;
      const zone = epsg > 26900 && epsg < 26924 ? epsg - 26900
        : epsg > 32600 && epsg < 32661 ? epsg - 32600
        : epsg >= 6330 && epsg <= 6348 ? epsg - 6329
        : 0;
      cellWidthM = (bounds[2] - bounds[0]) * metersPerUnit / columns;
      cellHeightM = (bounds[3] - bounds[1]) * metersPerUnit / rows;
      if (zone) {
        [latitude, longitude] = utmToLatLon((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2, zone);
      } else {
        latitude = +app.byId("lat").value;
        longitude = +app.byId("lon").value;
        note = " Projection not recognized: using the latitude and longitude typed above for the sun.";
      }
    }
    const terrain = makeTerrain(Float32Array.from(rasters), columns, rows, cellWidthM, cellHeightM, latitude, longitude, file.name);
    terrain.note = note;
    return terrain;
  }

  /**
   * Invented mountain terrain for trying the page without a download:
   * ridged noise with a winding valley, 6 km wide.
   * @param {number} cellsPerSide
   */
  function makeSyntheticTerrain(cellsPerSide) {
    const elevations = new Float32Array(cellsPerSide * cellsPerSide);
    // Small repeatable random number generator, so the terrain is the same every time.
    let seed = 7;
    const random = function () {
      return (seed = (seed * 16807) % 2147483647) / 2147483647;
    };
    const lattice = new Float32Array(65 * 65).map(random);
    // Smoothly interpolated value noise on the 65 x 65 lattice.
    const noise = function (x, y) {
      const x0 = Math.floor(x) & 63;
      const y0 = Math.floor(y) & 63;
      const fractionX = x - Math.floor(x);
      const fractionY = y - Math.floor(y);
      const smoothX = fractionX * fractionX * (3 - 2 * fractionX);
      const smoothY = fractionY * fractionY * (3 - 2 * fractionY);
      const topLeft = lattice[y0 * 65 + x0];
      const topRight = lattice[y0 * 65 + x0 + 1];
      const bottomLeft = lattice[(y0 + 1) * 65 + x0];
      const bottomRight = lattice[(y0 + 1) * 65 + x0 + 1];
      return (topLeft + (topRight - topLeft) * smoothX) * (1 - smoothY) + (bottomLeft + (bottomRight - bottomLeft) * smoothX) * smoothY;
    };
    for (let row = 0; row < cellsPerSide; row++) {
      for (let column = 0; column < cellsPerSide; column++) {
        const u = column / cellsPerSide;
        const v = row / cellsPerSide;
        // Seven octaves of ridged noise: each finer and half as strong.
        let ridges = 0;
        let amplitude = 1;
        let frequency = 3;
        let amplitudeSum = 0;
        for (let octave = 0; octave < 7; octave++) {
          ridges += amplitude * (1 - Math.abs(2 * noise(u * frequency + octave * 9.1, v * frequency + octave * 3.7) - 1));
          amplitudeSum += amplitude;
          amplitude *= 0.5;
          frequency *= 2.05;
        }
        const distanceFromValley = Math.abs((u - 0.5) + 0.18 * Math.sin(v * 5.2));
        elevations[row * cellsPerSide + column] = 2350 +
          1500 * Math.pow(ridges / amplitudeSum, 1.6) * Math.min(1, 0.15 + distanceFromValley * 3.2) +
          420 * distanceFromValley;
      }
    }
    return makeTerrain(elevations, cellsPerSide, cellsPerSide, 6000 / cellsPerSide, 6000 / cellsPerSide, 38.02, -107.67, "Synthetic sample terrain", true);
  }

  app.terrainSources = {
    planGrid: planGrid,
    downloadUsgsTerrain: downloadUsgsTerrain,
    loadGeoTiff: loadGeoTiff,
    makeSyntheticTerrain: makeSyntheticTerrain
  };
})(window.SolarLidar = window.SolarLidar || {});
