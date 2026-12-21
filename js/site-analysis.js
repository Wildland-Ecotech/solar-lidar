/* Analysis of the selected site: terrain horizon, hours of direct sun, panel
   yield through the year, and the tilt and facing that give the most energy. */
(function (app) {
  "use strict";

  const byId = app.byId;
  const state = app.state;
  const solar = app.solar;
  const DEG_TO_RAD = app.DEG_TO_RAD;
  const RAD_TO_DEG = app.RAD_TO_DEG;
  const FEET_PER_METER = 3.28084;
  const METERS_PER_DEGREE_LATITUDE = 110574;
  const METERS_PER_DEGREE_LONGITUDE_AT_EQUATOR = 111320;
  const DIFFUSE_FRACTION = 0.1;      // share of the direct beam added as light from the whole sky
  const SAMPLE_STEP_MINUTES = 10;
  const VALUES_PER_SAMPLE = 6;       // layout of one entry in siteSamples.samples, see selectSite

  /** Elevation of a grid at a fractional cell position, by bilinear interpolation. */
  function interpolateElevation(grid, x, y) {
    const columns = grid.columns;
    const rows = grid.rows;
    const x0 = x | 0;
    const y0 = y | 0;
    const x1 = x0 < columns - 1 ? x0 + 1 : x0;
    const y1 = y0 < rows - 1 ? y0 + 1 : y0;
    const fractionX = x - x0;
    const fractionY = y - y0;
    const elevations = grid.elevations;
    const topLeft = elevations[y0 * columns + x0];
    const topRight = elevations[y0 * columns + x1];
    const bottomLeft = elevations[y1 * columns + x0];
    const bottomRight = elevations[y1 * columns + x1];
    return (topLeft + (topRight - topLeft) * fractionX) * (1 - fractionY) + (bottomLeft + (bottomRight - bottomLeft) * fractionX) * fractionY;
  }

  /**
   * Height of the terrain horizon seen from a cell, in each of 360 compass directions.
   * Walks outward one cell at a time across the detailed grid, then continues
   * across the coarse surround, keeping the steepest upward angle found.
   * @returns {Float32Array} 360 angles in degrees; index = azimuth
   */
  function computeHorizon(column, row) {
    const terrain = state.terrain;
    const surround = terrain.surround;
    const eyeHeight = terrain.elevations[row * terrain.columns + column] + app.OBSERVER_HEIGHT_M;
    const horizon = new Float32Array(360);
    const stepM = Math.min(terrain.cellWidthM, terrain.cellHeightM);
    // Site position in meters from the grid center, used to enter the surround grid.
    const eastM = (column + 0.5 - terrain.columns / 2) * terrain.cellWidthM;
    const southM = (row + 0.5 - terrain.rows / 2) * terrain.cellHeightM;

    for (let azimuth = 0; azimuth < 360; azimuth++) {
      const stepEast = Math.sin(azimuth * DEG_TO_RAD);
      const stepSouth = -Math.cos(azimuth * DEG_TO_RAD);
      let steepestRise = 0; // rise over distance; 0 means a flat horizon
      let distance = stepM;
      for (; ; distance += stepM) {
        const x = column + stepEast * distance / terrain.cellWidthM;
        const y = row + stepSouth * distance / terrain.cellHeightM;
        if (x < 0 || y < 0 || x > terrain.columns - 1 || y > terrain.rows - 1) {
          break;
        }
        const rise = (interpolateElevation(terrain, x, y) - eyeHeight) / distance;
        if (rise > steepestRise) {
          steepestRise = rise;
        }
      }
      if (surround) {
        for (distance = Math.max(distance, surround.cellWidthM); ; distance += surround.cellWidthM) {
          const x = (eastM + stepEast * distance) / surround.cellWidthM + surround.columns / 2 - 0.5;
          const y = (southM + stepSouth * distance) / surround.cellHeightM + surround.rows / 2 - 0.5;
          if (x < 0 || y < 0 || x > surround.columns - 1 || y > surround.rows - 1) {
            break;
          }
          const rise = (interpolateElevation(surround, x, y) - eyeHeight) / distance;
          if (rise > steepestRise) {
            steepestRise = rise;
          }
        }
      }
      horizon[azimuth] = Math.atan(steepestRise) * RAD_TO_DEG;
    }
    return horizon;
  }

  /** Horizon angle of the selected site at any azimuth, interpolated between whole degrees. */
  function horizonAt(azimuthDeg) {
    const horizon = state.site.horizon;
    const wrapped = ((azimuthDeg % 360) + 360) % 360;
    const lower = Math.floor(wrapped) % 360;
    const upper = (lower + 1) % 360;
    const fraction = wrapped - Math.floor(wrapped);
    return horizon[lower] * (1 - fraction) + horizon[upper] * fraction;
  }

  /** Text such as "5.2 of 9.4 h": hours of direct sun out of hours above a flat horizon. */
  function sunHoursText(dayOfYear) {
    const terrain = state.terrain;
    let litSteps = 0;
    let daylightSteps = 0;
    for (let minute = 2.5; minute < 1440; minute += 5) {
      const sun = solar.sunPosition(dayOfYear, minute, terrain.latitude, terrain.longitude, state.utcOffsetHours);
      if (sun.elevation > 0) {
        daylightSteps++;
        if (sun.elevation > horizonAt(sun.azimuth)) {
          litSteps++;
        }
      }
    }
    return (litSteps / 12).toFixed(1) + " of " + (daylightSteps / 12).toFixed(1) + " h"; // 12 five-minute steps per hour
  }

  /**
   * Yearly clear-sky energy on a panel at the selected site.
   *
   * @param {number} tiltDeg
   * @param {number} azimuthDeg
   * @param {boolean} winterOnly count November to February only
   * @param {boolean} withShade apply the terrain horizon
   * @param {boolean} wantMonths also return the daily average for each month
   * @returns {{energy: number, months: Float64Array|null}} kWh/m2 per year (or
   *   over the winter months), and kWh/m2 per day by month
   */
  function panelYield(tiltDeg, azimuthDeg, winterOnly, withShade, wantMonths) {
    const samples = state.siteSamples.samples;
    const normal = solar.panelNormal(tiltDeg, azimuthDeg);
    const diffuseShare = DIFFUSE_FRACTION * (1 + normal[2]) / 2; // sky light by the share of sky the panel faces
    const months = wantMonths ? new Float64Array(12) : null;
    let total = 0;
    for (let offset = 0; offset < samples.length; offset += VALUES_PER_SAMPLE) {
      const month = samples[offset + 5];
      if (winterOnly && month > 1 && month < 10) {
        continue;
      }
      // Cosine of the angle between the sun and the panel normal.
      const facing = normal[0] * samples[offset] + normal[1] * samples[offset + 1] + normal[2] * samples[offset + 2];
      const beamShare = facing > 0 && (!withShade || samples[offset + 4]) ? facing : 0;
      const power = samples[offset + 3] * (beamShare + diffuseShare);
      total += power;
      if (months) {
        months[month] += power;
      }
    }
    const toKwh = (SAMPLE_STEP_MINUTES / 60) / 1000; // W per sample to kWh
    if (months) {
      for (let month = 0; month < 12; month++) {
        months[month] = months[month] * toKwh / state.siteSamples.daysPerMonth[month];
      }
    }
    return { energy: total * toKwh * 365 / state.siteSamples.dayCount, months: months };
  }

  /** Tilt and facing with the highest shaded yield, searched in 2-degree steps from east to west. */
  function findBestAngles(winterOnly) {
    let best = { energy: -1 };
    for (let tilt = 0; tilt <= 90; tilt += 2) {
      for (let azimuth = 90; azimuth <= 270; azimuth += 2) {
        const energy = panelYield(tilt, azimuth, winterOnly, true, false).energy;
        if (energy > best.energy) {
          best = { energy: energy, tilt: tilt, azimuth: azimuth };
        }
      }
    }
    return best;
  }

  /** Refresh the yield tiles and monthly values for the current tilt and facing. */
  function updateYield() {
    if (!state.siteSamples) {
      return;
    }
    const shaded = panelYield(state.panelTilt, state.panelAzimuth, false, true, true);
    const unobstructed = panelYield(state.panelTilt, state.panelAzimuth, false, false, true);
    state.monthlyYield = { shaded: shaded.months, unobstructed: unobstructed.months };
    byId("yieldCurrent").textContent = Math.round(shaded.energy).toLocaleString();
    byId("yieldCurrentNote").textContent = "kWh/m² per year at " + state.panelTilt + "°, " + state.panelAzimuth + "° " + app.compassPoint(state.panelAzimuth);
    byId("shadeLoss").textContent = (100 * (1 - shaded.energy / unobstructed.energy)).toFixed(1) + "%";
  }

  /**
   * Select the site at a grid cell and fill the whole report for it.
   * Stores state.site (column, row, index, elevation, latitude, longitude,
   * slopeDeg, aspectDeg, horizon) and state.siteSamples.
   */
  function selectSite(column, row) {
    const terrain = state.terrain;
    column = Math.max(1, Math.min(terrain.columns - 2, column));
    row = Math.max(1, Math.min(terrain.rows - 2, row));
    const index = row * terrain.columns + column;
    const elevation = terrain.elevations[index];
    const latitude = terrain.latitude + (terrain.rows / 2 - row - 0.5) * terrain.cellHeightM / METERS_PER_DEGREE_LATITUDE;
    const longitude = terrain.longitude + (column + 0.5 - terrain.columns / 2) * terrain.cellWidthM / (METERS_PER_DEGREE_LONGITUDE_AT_EQUATOR * Math.cos(terrain.latitude * DEG_TO_RAD));

    // Ground slope measured over about 10 m, so 1 m lidar noise does not dominate.
    const reach = Math.max(1, Math.round(5 / terrain.cellWidthM));
    const columnWest = Math.max(0, column - reach);
    const columnEast = Math.min(terrain.columns - 1, column + reach);
    const rowNorth = Math.max(0, row - reach);
    const rowSouth = Math.min(terrain.rows - 1, row + reach);
    const slopeEast = (terrain.elevations[row * terrain.columns + columnEast] - terrain.elevations[row * terrain.columns + columnWest]) / ((columnEast - columnWest) * terrain.cellWidthM);
    const slopeNorth = (terrain.elevations[rowNorth * terrain.columns + column] - terrain.elevations[rowSouth * terrain.columns + column]) / ((rowSouth - rowNorth) * terrain.cellHeightM);
    const slopeDeg = Math.atan(Math.hypot(slopeEast, slopeNorth)) * RAD_TO_DEG;
    const aspectDeg = (Math.atan2(-slopeEast, -slopeNorth) * RAD_TO_DEG + 360) % 360; // downhill direction

    state.site = {
      column: column,
      row: row,
      index: index,
      elevation: elevation,
      latitude: latitude,
      longitude: longitude,
      slopeDeg: slopeDeg,
      aspectDeg: aspectDeg,
      horizon: computeHorizon(column, row)
    };

    // Sun samples for the yield sums: every 5th day, every 10 minutes of daylight.
    // Each sample: sun direction [east, north, up], beam strength in W/m2,
    // 1 when the sun clears the terrain horizon, and the month index.
    const samples = [];
    const altitudeKm = elevation / 1000;
    const daysPerMonth = new Array(12).fill(0);
    let dayCount = 0;
    for (let day = 3; day <= 365; day += 5) {
      dayCount++;
      const month = solar.monthOfDay(day);
      daysPerMonth[month]++;
      for (let minute = 5; minute < 1440; minute += SAMPLE_STEP_MINUTES) {
        const sun = solar.sunPosition(day, minute, terrain.latitude, terrain.longitude, state.utcOffsetHours);
        if (sun.elevation <= 0) {
          continue;
        }
        const sunElevation = sun.elevation * DEG_TO_RAD;
        const sunAzimuth = sun.azimuth * DEG_TO_RAD;
        samples.push(
          Math.cos(sunElevation) * Math.sin(sunAzimuth),
          Math.cos(sunElevation) * Math.cos(sunAzimuth),
          Math.sin(sunElevation),
          solar.directNormalIrradiance(sun.elevation, altitudeKm),
          sun.elevation > horizonAt(sun.azimuth) ? 1 : 0,
          month);
      }
    }
    state.siteSamples = { samples: new Float32Array(samples), dayCount: dayCount, daysPerMonth: daysPerMonth };

    byId("sitePosition").textContent = latitude.toFixed(5) + ", " + longitude.toFixed(5);
    byId("siteElevation").textContent = Math.round(elevation).toLocaleString() + " m (" + Math.round(elevation * FEET_PER_METER).toLocaleString() + " ft)";
    byId("siteSlope").textContent = slopeDeg.toFixed(0) + "°, " + (slopeDeg < 1 ? "flat" : app.compassPoint(aspectDeg));
    byId("sunHoursDec").textContent = sunHoursText(355);
    byId("sunHoursMar").textContent = sunHoursText(80);
    byId("sunHoursJun").textContent = sunHoursText(172);

    const bestYear = findBestAngles(false);
    const bestWinter = findBestAngles(true);
    state.bestAngles = { year: bestYear, winter: bestWinter };
    byId("bestYear").textContent = bestYear.tilt + "° · " + bestYear.azimuth + "° " + app.compassPoint(bestYear.azimuth);
    byId("bestYearNote").textContent = Math.round(bestYear.energy) + " kWh/m² per year";
    byId("bestWinter").textContent = bestWinter.tilt + "° · " + bestWinter.azimuth + "° " + app.compassPoint(bestWinter.azimuth);
    byId("bestWinterNote").textContent = Math.round(bestWinter.energy) + " kWh/m² over Nov to Feb";

    app.scene.placeSitePin();
    updateYield();
    app.charts.draw();
  }

  app.site = {
    selectSite: selectSite,
    horizonAt: horizonAt,
    updateYield: updateYield
  };
})(window.SolarLidar = window.SolarLidar || {});
