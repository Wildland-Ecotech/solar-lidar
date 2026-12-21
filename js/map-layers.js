/* What colors the terrain: the live shadow for one moment, or a heat map added
   up over many sun positions. Owns the shadow worker and the legend. */
(function (app) {
  "use strict";

  const byId = app.byId;
  const state = app.state;
  const solar = app.solar;
  const DEG_TO_RAD = app.DEG_TO_RAD;
  const DIFFUSE_FRACTION = 0.1; // share of the direct beam added as light from the whole sky

  let worker = null;
  let workerUrl = null;
  let liveBusy = false;        // the worker is computing a live shadow
  let pendingLive = null;      // newest live request made while the worker was busy
  let liveRequestId = 0;
  let liveShownId = 0;         // id of the newest live shadow on screen
  let mapRequestId = 0;
  let fullDetailTimer = 0;     // delay before refining a fast live shadow
  let mapTimer = 0;            // delay before recomputing a map while a slider moves
  let mapSettings = null;      // how to scale and label the map being computed

  /* ---------- legend ---------- */

  /**
   * Fill the legend card.
   * minLabel and maxLabel are the ends of the color ramp; null hides the ramp.
   */
  function setLegend(title, minLabel, maxLabel, note) {
    byId("legendTitle").textContent = title;
    const showRamp = minLabel !== null;
    byId("legendRamp").hidden = !showRamp;
    byId("legendRange").hidden = !showRamp;
    if (showRamp) {
      byId("legMin").textContent = minLabel;
      byId("legMax").textContent = maxLabel;
    }
    byId("legendNote").textContent = note;
  }

  function liveTitle() {
    return "Live shadow · " + solar.formatDay(state.dayOfYear) + ", " + solar.formatClock(state.minuteOfDay);
  }

  /** Legend for a live shadow: the share of the area in direct sun, from a sample of cells. */
  function describeLiveShadow(litMask, level) {
    let lit = 0;
    let sampled = 0;
    const sampleStep = Math.max(1, Math.floor(litMask.length / 40000));
    for (let index = 0; index < litMask.length; index += sampleStep) {
      sampled++;
      if (litMask[index] > 127) {
        lit++;
      }
    }
    setLegend(liveTitle(), null, null,
      Math.round(lit / sampled * 100) + "% of the area in direct sun · shadows at " + app.formatCellSize(app.scene.cellSizeAtLevel(level)) + " cells");
  }

  /* ---------- shadow worker ---------- */

  /** Send a live request now, or keep only the newest one while the worker is busy. */
  function requestLive(request) {
    if (liveBusy) {
      pendingLive = request;
      return;
    }
    liveBusy = true;
    worker.postMessage(request);
  }

  function handleWorkerMessage(message) {
    if (message.type === "live") {
      liveBusy = false;
      if (state.mode === "live" && message.id >= liveShownId) {
        liveShownId = message.id;
        app.scene.setMask(message.litMask, message.columns, message.rows);
        describeLiveShadow(message.litMask, message.level);
      }
      if (pendingLive) {
        const request = pendingLive;
        pendingLive = null;
        requestLive(request);
      }
    } else if (message.type === "mapProgress") {
      if (message.id === mapRequestId) {
        byId("progressBar").style.width = (message.fraction * 100) + "%";
      }
    } else if (message.type === "map") {
      if (message.id === mapRequestId && state.mode !== "live") {
        showMap(message);
      }
    }
  }

  /**
   * Start a fresh worker for a terrain. Resolves once the worker has built its
   * copies of the grid. The worker receives its own copy of the elevations.
   */
  function startWorker(terrain) {
    if (worker) {
      worker.terminate();
    }
    if (!workerUrl) {
      workerUrl = URL.createObjectURL(new Blob(["(" + app.shadowWorkerSource.toString() + ")()"], { type: "text/javascript" }));
    }
    worker = new Worker(workerUrl);
    liveBusy = false;
    pendingLive = null;
    return new Promise(function (resolve, reject) {
      worker.onerror = function (event) {
        reject(new Error(event.message || "shadow worker failed"));
      };
      worker.onmessage = function (event) {
        if (event.data.type === "ready") {
          resolve();
        } else {
          handleWorkerMessage(event.data);
        }
      };
      const surround = terrain.surround;
      const message = {
        type: "init",
        observerHeightM: app.OBSERVER_HEIGHT_M,
        grid: {
          elevations: terrain.elevations.slice(),
          columns: terrain.columns,
          rows: terrain.rows,
          cellWidthM: terrain.cellWidthM,
          cellHeightM: terrain.cellHeightM
        },
        surround: surround ? {
          elevations: surround.elevations.slice(),
          columns: surround.columns,
          rows: surround.rows,
          cellWidthM: surround.cellWidthM,
          cellHeightM: surround.cellHeightM
        } : null
      };
      // Transfer the copies instead of cloning them a second time.
      const transfers = [message.grid.elevations.buffer];
      if (message.surround) {
        transfers.push(message.surround.elevations.buffer);
      }
      worker.postMessage(message, transfers);
    });
  }

  /* ---------- live shadow ---------- */

  /** Update everything that follows the sun: marker, lighting, live shadow, charts. */
  function updateSun() {
    const terrain = state.terrain;
    if (!terrain || !state.ready) {
      return;
    }
    const sun = solar.sunPosition(state.dayOfYear, state.minuteOfDay, terrain.latitude, terrain.longitude, state.utcOffsetHours);
    byId("sunLabel").textContent = sun.elevation > 0
      ? sun.elevation.toFixed(1) + "° up, " + sun.azimuth.toFixed(0) + "° " + app.compassPoint(sun.azimuth)
      : "below horizon";
    app.scene.setSun(sun.elevation, sun.azimuth);

    if (state.mode === "live") {
      clearTimeout(fullDetailTimer);
      if (sun.elevation <= 0.05) {
        // Night: everything dark, and any shadow still being computed is ignored.
        liveShownId = ++liveRequestId;
        pendingLive = null;
        app.scene.setMask(new Uint8Array([0]), 1, 1);
        setLegend(liveTitle(), null, null, "The sun is below the horizon");
      } else {
        // A fast coarse shadow first, then full detail once the controls rest.
        requestLive({ type: "live", id: ++liveRequestId, sunElevation: sun.elevation, sunAzimuth: sun.azimuth, level: state.fastLevel });
        if (state.fastLevel > 0 && !state.playing) {
          fullDetailTimer = setTimeout(function () {
            requestLive({ type: "live", id: ++liveRequestId, sunElevation: sun.elevation, sunAzimuth: sun.azimuth, level: 0 });
          }, 220);
        }
      }
    }
    app.charts.draw();
  }

  /** Redraw the sun's path across the sky for the selected day. */
  function updateSunPath() {
    const terrain = state.terrain;
    if (!terrain) {
      return;
    }
    const positions = [];
    for (let minute = 0; minute < 1440; minute += 10) {
      const sun = solar.sunPosition(state.dayOfYear, minute, terrain.latitude, terrain.longitude, state.utcOffsetHours);
      if (sun.elevation > -0.5) {
        positions.push(sun);
      }
    }
    app.scene.setSunPath(positions);
  }

  /* ---------- heat maps ---------- */

  /**
   * Ask the worker for the map of the current mode.
   *   day:    hours of direct sun on the selected day, sampled every 10 minutes
   *   year:   average hours per day, from every 14th day at 30-minute steps
   *   energy: clear-sky kWh/m2 per year on the current panel, same sampling
   * Each sun sample carries a weight: hours for the sun-hour maps, Wh/m2 for energy.
   */
  function computeMap() {
    const terrain = state.terrain;
    if (!terrain || !state.ready || state.mode === "live") {
      return;
    }
    const sunSamples = [];
    let diffuseTotal = 0; // sky light, the same for every cell
    let scale = 1;        // turns the summed weights into the displayed unit

    if (state.mode === "day") {
      for (let minute = 5; minute < 1440; minute += 10) {
        const sun = solar.sunPosition(state.dayOfYear, minute, terrain.latitude, terrain.longitude, state.utcOffsetHours);
        if (sun.elevation > 0.05) {
          sunSamples.push(sun.elevation, sun.azimuth, 10 / 60);
        }
      }
    } else {
      const sampleDays = [];
      for (let day = 7; day <= 365; day += 14) {
        sampleDays.push(day);
      }
      const stepMinutes = 30;
      const altitudeKm = (terrain.minElevation + terrain.maxElevation) / 2000;
      const normal = solar.panelNormal(state.panelTilt, state.panelAzimuth);
      const isEnergy = state.mode === "energy";
      for (const day of sampleDays) {
        for (let minute = stepMinutes / 2; minute < 1440; minute += stepMinutes) {
          const sun = solar.sunPosition(day, minute, terrain.latitude, terrain.longitude, state.utcOffsetHours);
          if (sun.elevation <= 0.05) {
            continue;
          }
          if (!isEnergy) {
            sunSamples.push(sun.elevation, sun.azimuth, stepMinutes / 60);
            continue;
          }
          const beam = solar.directNormalIrradiance(sun.elevation, altitudeKm);
          const elevation = sun.elevation * DEG_TO_RAD;
          const azimuth = sun.azimuth * DEG_TO_RAD;
          // Sky light reaches a tilted panel in proportion to the sky it faces.
          diffuseTotal += DIFFUSE_FRACTION * beam * (1 + normal[2]) / 2 * stepMinutes / 60;
          // Beam on the panel: strength times the cosine of the angle between sun and panel normal.
          const beamOnPanel = beam * Math.max(0,
            normal[0] * Math.cos(elevation) * Math.sin(azimuth) +
            normal[1] * Math.cos(elevation) * Math.cos(azimuth) +
            normal[2] * Math.sin(elevation)) * stepMinutes / 60;
          if (beamOnPanel > 0) {
            sunSamples.push(sun.elevation, sun.azimuth, beamOnPanel);
          }
        }
      }
      // Energy: sampled days to a full year, Wh to kWh. Sun hours: average per sampled day.
      scale = isEnergy ? 365 / sampleDays.length / 1000 : 1 / sampleDays.length;
      diffuseTotal *= scale;
      if (!isEnergy) {
        diffuseTotal = 0;
      }
    }

    const level = state.mode === "day" ? state.dayLevel : state.fastLevel;
    worker.postMessage({ type: "cancel", id: mapRequestId });
    mapSettings = {
      mode: state.mode,
      scale: scale,
      offset: diffuseTotal,
      dayOfYear: state.dayOfYear,
      panelTilt: state.panelTilt,
      panelAzimuth: state.panelAzimuth
    };
    setLegend("Computing " + (sunSamples.length / 3) + " sun positions…", null, null, "At " + app.formatCellSize(app.scene.cellSizeAtLevel(level)) + " cells");
    worker.postMessage({ type: "map", id: ++mapRequestId, level: level, sunSamples: new Float32Array(sunSamples) });
  }

  /** Scale a finished map to its unit, stretch it over the color ramp and label the legend. */
  function showMap(message) {
    byId("progressBar").style.width = "0";
    const values = message.values;
    const settings = mapSettings;
    const cellCount = values.length;
    const bytes = new Uint8Array(cellCount);
    let minimum = Infinity;
    let maximum = -Infinity;
    for (let index = 0; index < cellCount; index++) {
      const value = values[index] * settings.scale + settings.offset;
      values[index] = value;
      if (value < minimum) {
        minimum = value;
      }
      if (value > maximum) {
        maximum = value;
      }
    }
    if (settings.mode === "day") {
      minimum = 0;
    }
    const range = (maximum - minimum) || 1;
    for (let index = 0; index < cellCount; index++) {
      bytes[index] = (values[index] - minimum) / range * 255;
    }
    app.scene.setMask(bytes, message.columns, message.rows);

    const detail = " · computed at " + app.formatCellSize(app.scene.cellSizeAtLevel(message.level)) + " cells";
    if (settings.mode === "day") {
      setLegend("Hours of direct sun · " + solar.formatDay(settings.dayOfYear), "0 h", maximum.toFixed(1) + " h", "Clear sky, terrain shadow only" + detail);
    } else if (settings.mode === "energy") {
      setLegend("Clear-sky energy on a " + settings.panelTilt + "° panel facing " + settings.panelAzimuth + "° " + app.compassPoint(settings.panelAzimuth),
        Math.round(minimum) + "", Math.round(maximum) + " kWh/m²/yr", "Same panel placed at every point" + detail);
    } else {
      setLegend("Average hours of direct sun per day, full year", minimum.toFixed(1) + " h", maximum.toFixed(1) + " h", "Clear sky, terrain shadow only" + detail);
    }
  }

  /** Recompute the map shortly after the last change, so a moving slider does not flood the worker. */
  function queueMap() {
    clearTimeout(mapTimer);
    mapTimer = setTimeout(computeMap, 200);
  }

  /** Stop the map being computed and clear its progress bar. Used when returning to live view. */
  function cancelMap() {
    if (worker) {
      worker.postMessage({ type: "cancel", id: mapRequestId });
    }
    mapRequestId++;
    byId("progressBar").style.width = "0";
  }

  /** Stop the pending full-detail refinement of the live shadow. */
  function cancelFullDetail() {
    clearTimeout(fullDetailTimer);
  }

  app.layers = {
    startWorker: startWorker,
    updateSun: updateSun,
    updateSunPath: updateSunPath,
    computeMap: computeMap,
    queueMap: queueMap,
    cancelMap: cancelMap,
    cancelFullDetail: cancelFullDetail,
    isLiveBusy: function () { return liveBusy; }
  };
})(window.SolarLidar = window.SolarLidar || {});
