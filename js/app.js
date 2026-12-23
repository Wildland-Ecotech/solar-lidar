/* Page controls, the terrain loading flow, the animation loop and startup. Loaded last. */
(function (app) {
  "use strict";

  const byId = app.byId;
  const state = app.state;
  const solar = app.solar;
  const storage = app.storage;
  const usgsQueue = app.usgs.queue;

  /** Places offered in the Place menu: [name, latitude, longitude]. The last entry stands for typed coordinates. */
  const PRESETS = [
    ["Ouray, CO", 38.0228, -107.6714],
    ["Telluride, CO", 37.9375, -107.8123],
    ["Crested Butte, CO", 38.8697, -106.9878],
    ["Breckenridge, CO", 39.4817, -106.0384],
    ["Big Sky, MT", 45.2847, -111.4010],
    ["Jackson Hole (Teton Village), WY", 43.5875, -110.8279],
    ["Alta, UT", 40.5884, -111.6386],
    ["Central Park, New York, NY", 40.7812, -73.9665],
    ["Custom coordinates", null, null]
  ];

  /** The download in progress, or null. */
  let activeDownload = null;

  /** Show a message under the terrain buttons; warn marks problems. */
  function setStatus(message, warn) {
    const element = byId("status");
    element.textContent = message;
    element.className = "status" + (warn ? " warn" : "");
  }

  /* ---------- showing a terrain ---------- */

  /** Make a terrain the current one: rebuild the 3D view, restart the shadow worker, select the center as the site. */
  async function useTerrain(terrain) {
    state.ready = false;
    state.terrain = terrain;
    state.site = null;
    state.siteSamples = null;
    state.monthlyYield = null;
    state.utcOffsetHours = Math.round(terrain.longitude / 15); // standard time zone from the longitude
    byId("timeZoneLabel").textContent = "(UTC" + (state.utcOffsetHours < 0 ? "−" : "+") + Math.abs(state.utcOffsetHours) + ", standard)";
    byId("terrainTag").textContent = terrain.name +
      " · " + (terrain.columns * terrain.cellWidthM / 1000).toFixed(1) + " × " + (terrain.rows * terrain.cellHeightM / 1000).toFixed(1) + " km" +
      " · " + terrain.columns.toLocaleString() + " × " + terrain.rows.toLocaleString() + " cells of " + app.formatCellSize(terrain.cellWidthM) +
      " · " + Math.round(terrain.minElevation).toLocaleString() + "–" + Math.round(terrain.maxElevation).toLocaleString() + " m";
    byId("terrainTag").classList.toggle("sample", terrain.isSample);

    app.scene.buildTerrain();
    app.imagery.onTerrain(terrain);
    app.overlay.onTerrain(terrain);
    restoreView(terrain); // before the plan hook, which may reopen plan view on top of it
    app.plan.onTerrain(terrain);
    app.layers.updateSunPath();
    app.scene.resize();
    await app.layers.startWorker(terrain);
    state.ready = true;

    app.site.selectSite(Math.round(terrain.columns / 2), Math.round(terrain.rows / 2));
    app.layers.updateSun();
    if (state.mode !== "live") {
      app.layers.computeMap();
    }
  }

  /* ---------- remembering the 3D view ---------- */

  /** The view last written to storage, as text, to skip writes when nothing moved. */
  let savedViewText = "";
  /** The saved view is restored once, with the first terrain after the page opens. */
  let viewRestored = false;

  /**
   * Look at the same ground, from the same angle and distance, as when the page
   * was last closed. Later terrain changes in the same visit leave the camera alone.
   */
  function restoreView(terrain) {
    if (viewRestored) {
      return;
    }
    viewRestored = true;
    const saved = storage.loadView();
    if (!saved) {
      return;
    }
    const target = app.ground.uvFromLatLon(terrain, saved.latitude, saved.longitude);
    if (target.u < 0 || target.u > 1 || target.v < 0 || target.v > 1) {
      return; // the saved view belongs to ground outside this terrain
    }
    app.scene.setOrbitView({ u: target.u, v: target.v, targetHeightM: saved.targetHeightM, offsetM: saved.offsetM });
  }

  /** Save the 3D camera view if it changed. Called about once a second and when the page closes. */
  function saveView() {
    const view = app.scene.getOrbitView();
    if (!view || !state.ready) {
      return;
    }
    const target = app.ground.latLonFromUv(state.terrain, view.u, view.v);
    const text = JSON.stringify({ latitude: target.latitude, longitude: target.longitude, targetHeightM: view.targetHeightM, offsetM: view.offsetM });
    if (text !== savedViewText) {
      savedViewText = text;
      storage.saveView(JSON.parse(text));
    }
  }
  window.addEventListener("pagehide", saveView);

  /* ---------- loading from USGS ---------- */

  /**
   * Load the area typed in the controls: from this browser's saved copy when
   * there is one, otherwise from USGS.
   * @param {boolean} forceDownload skip saved copies and download everything again
   * @returns {Promise<boolean>} true when a terrain was shown
   */
  async function loadFromUsgs(forceDownload) {
    if (activeDownload) {
      return false;
    }
    const latitude = +byId("lat").value;
    const longitude = +byId("lon").value;
    const extentM = +byId("areaWidth").value;
    const cellSizeM = +byId("cellSize").value;
    if (!(latitude > -15 && latitude < 72 && longitude > -180 && longitude < 180)) {
      setStatus("Enter a latitude and longitude inside the US.", true);
      return false;
    }
    storage.saveSettings();
    byId("reloadButton").hidden = true;

    const areaKey = [latitude.toFixed(5), longitude.toFixed(5), extentM, cellSizeM].join("|");
    const paceMs = +byId("requestPace").value;
    // Bookkeeping shared by every request of this download.
    const job = {
      abortController: new AbortController(),
      tileCount: 0,
      tilesDone: 0,
      tilesReused: 0,   // taken from tiles saved earlier
      tilesStored: 0,   // downloaded and saved now
      forceDownload: forceDownload === true,
      loadingSurround: false,
      onProgress: function () {
        byId("progressBar").style.width = (this.tileCount ? this.tilesDone / this.tileCount * 100 : 0) + "%";
        setStatus(this.loadingSurround
          ? "Downloading the wider surround…"
          : "Downloading USGS 3DEP tile " + Math.min(this.tilesDone + 1, this.tileCount) + " of " + this.tileCount + "…");
      },
      onWait: function (seconds, nextTry, maxTries, reason) {
        setStatus(reason + ". Pausing " + seconds + " s, then try " + nextTry + " of " + maxTries + " for this tile, with requests now " +
          Math.round(usgsQueue.gapMs / 1000) + " s apart. " + this.tilesDone + " of " + this.tileCount + " tiles are done and saved.", true);
      }
    };
    activeDownload = job;
    state.downloadingTerrain = true;
    app.imagery.cancel(); // elevation and imagery share the request queue
    byId("loadButton").textContent = "Cancel download";
    app.usgs.applyPace(paceMs);
    storage.lastFailure = "";

    try {
      if (forceDownload !== true) {
        const saved = await storage.loadTerrain(areaKey);
        if (saved) {
          setStatus("Opening saved terrain…");
          await app.sleep(30); // let the message paint before the heavy work
          await useTerrain(saved);
          setStatus("Opened from this browser's saved copy, downloaded " + new Date(saved.savedAt).toLocaleDateString() + ": " +
            saved.columns.toLocaleString() + " × " + saved.rows.toLocaleString() + " cells of " + app.formatCellSize(saved.cellWidthM) + "." +
            (saved.surround ? " Surround: " + (saved.surround.extentM / 1000) + " km." : " No surround."));
          byId("reloadButton").hidden = false;
          return true;
        }
      }
      const terrain = await app.terrainSources.downloadUsgsTerrain(latitude, longitude, extentM, cellSizeM, job);
      byId("progressBar").style.width = "0";
      setStatus("Building terrain…");
      await app.sleep(30);
      await useTerrain(terrain);
      // A terrain without its surround is not saved, so the next load fetches the missing part.
      const kept = terrain.note ? false : await storage.saveTerrain(areaKey, terrain);
      storage.pruneTiles();
      setStatus("Loaded " + terrain.tileCount + " tile" + (terrain.tileCount > 1 ? "s" : "") + " from USGS 3DEP" +
        (job.tilesReused ? " (" + job.tilesReused + " reused from tiles saved earlier)" : "") +
        ", stitched to " + terrain.columns.toLocaleString() + " × " + terrain.rows.toLocaleString() + " cells of " + app.formatCellSize(terrain.cellWidthM) + "." +
        (terrain.surround ? " Surround: " + (terrain.surround.extentM / 1000) + " km at " + app.formatCellSize(terrain.surround.cellWidthM) + "." : "") +
        (terrain.note || "") +
        (kept ? " Saved in this browser for next time." : ""), !!terrain.note);
      return true;
    } catch (error) {
      byId("progressBar").style.width = "0";
      const tilesKept = job.tilesReused + job.tilesStored;
      const progressNote = tilesKept
        ? " " + tilesKept + " of " + job.tileCount + " tiles are saved in this browser and survive a refresh, so Load continues from there."
        : (job.tilesDone && storage.lastFailure
          ? " This browser refused to save tiles (" + storage.lastFailure + "), so nothing was kept; a private window or blocked site storage causes this."
          : "");
      if (error.name === "AbortError") {
        setStatus("Download cancelled." + progressNote, true);
      } else if (error.unreachable) {
        setStatus("This page could not reach the USGS server. Hosted previews block outside requests: download this page and open the file in your browser, or open a GeoTIFF DEM above. If you are already running the downloaded file, check your connection.", true);
      } else if (error.fatal) {
        setStatus("USGS rejected the request: " + error.message + ".", true);
      } else {
        setStatus("Download stopped: " + error.message + ", and it did not recover after several pauses." + progressNote + " Wait a few minutes before pressing Load again, or pick a slower request pace.", true);
      }
      return false;
    } finally {
      activeDownload = null;
      state.downloadingTerrain = false;
      byId("loadButton").textContent = "Load USGS 3DEP elevation";
    }
  }

  /* ---------- terrain controls ---------- */

  PRESETS.forEach(function (preset, index) {
    const option = document.createElement("option");
    option.value = index;
    option.textContent = preset[0];
    byId("preset").appendChild(option);
  });

  /** Show the grid the current area and detail settings would produce. */
  function updateGridSummary() {
    const grid = app.terrainSources.planGrid(+byId("areaWidth").value, +byId("cellSize").value);
    const tileCount = grid.tilesPerSide * grid.tilesPerSide;
    byId("gridSummary").textContent = grid.cellsPerSide.toLocaleString() + "² · " + tileCount + " tile" + (tileCount > 1 ? "s" : "") + " · " + app.formatCellSize(grid.cellSizeM);
  }

  byId("preset").onchange = function () {
    const preset = PRESETS[+byId("preset").value];
    if (preset[1] !== null) {
      byId("lat").value = preset[1];
      byId("lon").value = preset[2];
    }
    storage.saveSettings();
  };
  // Typing coordinates switches the menu to "Custom coordinates".
  byId("lat").oninput = byId("lon").oninput = function () {
    byId("preset").value = PRESETS.length - 1;
    storage.saveSettings();
  };
  byId("areaWidth").onchange = byId("cellSize").onchange = function () {
    updateGridSummary();
    storage.saveSettings();
  };
  byId("requestPace").onchange = storage.saveSettings;

  /** Restore the last place, including typed coordinates, from saved settings. */
  function restoreSettings() {
    const saved = storage.loadSettings();
    if (!saved) {
      return;
    }
    const hasOption = function (select, value) {
      return [...select.options].some(function (option) { return option.value === value; });
    };
    if (saved.preset >= 0 && saved.preset < PRESETS.length) {
      byId("preset").value = saved.preset;
    }
    if (isFinite(parseFloat(saved.lat)) && isFinite(parseFloat(saved.lon))) {
      byId("lat").value = saved.lat;
      byId("lon").value = saved.lon;
    }
    if (hasOption(byId("areaWidth"), saved.ext)) {
      byId("areaWidth").value = saved.ext;
    }
    if (hasOption(byId("cellSize"), saved.cell)) {
      byId("cellSize").value = saved.cell;
    }
    if (hasOption(byId("requestPace"), saved.pace)) {
      byId("requestPace").value = saved.pace;
    }
    if (typeof saved.imgOn === "boolean") {
      byId("imageryVisible").checked = saved.imgOn;
    }
    if (isFinite(parseFloat(saved.imgFade))) {
      byId("imageryFade").value = saved.imgFade;
    }
    if (typeof saved.overlayOn === "boolean") {
      byId("overlayVisible").checked = saved.overlayOn;
    }
    if (isFinite(parseFloat(saved.overlayOpacity))) {
      byId("overlayOpacity").value = saved.overlayOpacity;
    }
    // Coordinates that differ from the saved menu entry were typed by hand.
    const preset = PRESETS[+byId("preset").value];
    if (preset[1] !== null && (+byId("lat").value !== preset[1] || +byId("lon").value !== preset[2])) {
      byId("preset").value = PRESETS.length - 1;
    }
  }
  restoreSettings();
  updateGridSummary();
  app.imagery.applyDisplay();
  app.overlay.applyDisplay();

  // The load button doubles as the cancel button while a download runs.
  byId("loadButton").onclick = function () {
    if (activeDownload) {
      activeDownload.abortController.abort();
    } else {
      loadFromUsgs();
    }
  };
  byId("reloadButton").onclick = function () {
    loadFromUsgs(true);
  };
  byId("sampleButton").onclick = async function () {
    await useTerrain(app.terrainSources.makeSyntheticTerrain(1024));
    setStatus("Showing synthetic sample terrain, not real elevation.");
  };
  byId("terrainFile").onchange = async function (event) {
    const file = event.target.files[0];
    if (!file) {
      return;
    }
    setStatus("Reading " + file.name + "…");
    try {
      const terrain = await app.terrainSources.loadGeoTiff(file);
      await useTerrain(terrain);
      setStatus("Loaded " + file.name + " at " + terrain.columns.toLocaleString() + " × " + terrain.rows.toLocaleString() + " cells of " + app.formatCellSize(terrain.cellWidthM) + "." + (terrain.note || ""), !!terrain.note);
    } catch (error) {
      setStatus("Could not read that file as a GeoTIFF elevation model: " + error.message, true);
    }
  };

  /* ---------- sun controls ---------- */

  function setDayOfYear(dayOfYear) {
    state.dayOfYear = dayOfYear;
    byId("dayOfYear").value = dayOfYear;
    byId("dateLabel").textContent = solar.formatDay(dayOfYear);
    app.layers.updateSunPath();
    app.layers.updateSun();
    if (state.mode === "day") {
      app.layers.queueMap();
    }
  }
  byId("dayOfYear").oninput = function (event) {
    setDayOfYear(+event.target.value);
  };
  document.querySelectorAll("[data-doy]").forEach(function (button) {
    button.onclick = function () {
      setDayOfYear(+button.dataset.doy);
    };
  });

  function setMinuteOfDay(minute) {
    state.minuteOfDay = minute;
    byId("minuteOfDay").value = minute;
    byId("timeLabel").textContent = solar.formatClock(minute);
    app.layers.updateSun();
  }
  byId("minuteOfDay").oninput = function (event) {
    setMinuteOfDay(+event.target.value);
  };

  function stopPlaying() {
    if (!state.playing) {
      return;
    }
    state.playing = false;
    byId("playButton").textContent = "Play day";
  }
  byId("playButton").onclick = function () {
    if (state.playing) {
      stopPlaying();
      app.layers.updateSun(); // refine the shadow at the moment the animation stopped
      return;
    }
    state.playing = true;
    byId("playButton").textContent = "Pause";
    if (state.mode !== "live") {
      setMode("live");
    }
  };

  /* ---------- map controls ---------- */

  /** Switch between the live shadow and the three heat maps. */
  function setMode(mode) {
    state.mode = mode;
    document.querySelectorAll("#mapModes .btn").forEach(function (button) {
      button.setAttribute("aria-pressed", button.dataset.mode === mode);
    });
    app.scene.setMapMode(mode === "live" ? 0 : 1);
    if (mode === "live") {
      app.layers.cancelMap();
      app.layers.updateSun();
    } else {
      stopPlaying();
      app.layers.cancelFullDetail();
      app.layers.computeMap();
    }
  }
  document.querySelectorAll("#mapModes .btn").forEach(function (button) {
    button.onclick = function () {
      setMode(button.dataset.mode);
    };
  });

  byId("exaggeration").oninput = function (event) {
    state.verticalExaggeration = +event.target.value;
    byId("exaggerationLabel").textContent = state.verticalExaggeration.toFixed(1) + "×";
    app.scene.setExaggeration(state.verticalExaggeration);
  };

  /* ---------- panel controls ---------- */

  function setPanel(tiltDeg, azimuthDeg) {
    state.panelTilt = tiltDeg;
    state.panelAzimuth = azimuthDeg;
    byId("tilt").value = tiltDeg;
    byId("azimuth").value = azimuthDeg;
    byId("tiltLabel").textContent = tiltDeg + "°";
    byId("azimuthLabel").textContent = azimuthDeg + "° " + app.compassPoint(azimuthDeg);
    app.scene.placeSitePin();
    app.site.updateYield();
    app.charts.draw();
    if (state.mode === "energy") {
      app.layers.queueMap();
    }
  }
  byId("tilt").oninput = function (event) {
    setPanel(+event.target.value, state.panelAzimuth);
  };
  byId("azimuth").oninput = function (event) {
    setPanel(state.panelTilt, +event.target.value);
  };
  byId("applyBestYear").onclick = function () {
    if (state.bestAngles) {
      setPanel(state.bestAngles.year.tilt, state.bestAngles.year.azimuth);
    }
  };
  byId("applyBestWinter").onclick = function () {
    if (state.bestAngles) {
      setPanel(state.bestAngles.winter.tilt, state.bestAngles.winter.azimuth);
    }
  };

  byId("resetViewButton").onclick = app.scene.resetView;

  /* ---------- picking a site on the terrain ---------- */

  // A click selects a site; a drag orbits the camera. Movement under 5 pixels counts as a click.
  let pointerDownAt = null;
  app.scene.canvas.addEventListener("pointerdown", function (event) {
    pointerDownAt = [event.clientX, event.clientY];
  });
  app.scene.canvas.addEventListener("pointerup", function (event) {
    if (!pointerDownAt || !state.ready || Math.hypot(event.clientX - pointerDownAt[0], event.clientY - pointerDownAt[1]) > 5) {
      return;
    }
    if (state.aligningOverlay || state.planViewActive) {
      return; // the click marks a landmark or belongs to a plan tool, see overlay.js and plan.js
    }
    const cell = app.scene.pickCell(event.clientX, event.clientY);
    if (cell) {
      app.site.selectSite(cell.column, cell.row);
    }
  });

  /* ---------- page events ---------- */

  new ResizeObserver(app.scene.resize).observe(byId("stage"));
  window.addEventListener("resize", app.charts.draw);
  // Follow the theme, whether it comes from the system or from a data-theme attribute.
  matchMedia("(prefers-color-scheme:dark)").addEventListener("change", app.scene.applyTheme);
  new MutationObserver(app.scene.applyTheme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  /* ---------- animation loop ---------- */

  let lastPlayStep = 0;
  let lastViewSave = 0;
  function frame(timestamp) {
    requestAnimationFrame(frame);
    if (timestamp - lastViewSave > 1000) {
      lastViewSave = timestamp;
      saveView();
    }
    // "Play day": advance five minutes about 25 times a second, once the previous shadow is done.
    if (state.playing && state.ready && timestamp - lastPlayStep > 40 && !app.layers.isLiveBusy()) {
      lastPlayStep = timestamp;
      const terrain = state.terrain;
      const sunAt = function (minute) {
        return solar.sunPosition(state.dayOfYear, minute, terrain.latitude, terrain.longitude, state.utcOffsetHours);
      };
      let minute = state.minuteOfDay + 5;
      // After dusk, jump to shortly before the next dawn instead of playing through the night.
      if (minute >= 1435 || (sunAt(minute).elevation < -3 && minute > 720)) {
        minute = 0;
        while (minute < 720 && sunAt(minute).elevation < -3) {
          minute += 5;
        }
      }
      setMinuteOfDay(minute);
    }
    app.scene.render();
    app.plan.draw();
  }

  /* ---------- startup ---------- */

  app.scene.applyTheme();
  app.scene.resize();
  setPanel(38, 180);
  byId("dateLabel").textContent = solar.formatDay(state.dayOfYear);
  byId("timeLabel").textContent = solar.formatClock(state.minuteOfDay);
  requestAnimationFrame(frame);

  // Load the last area; when USGS cannot be reached, fall back to the synthetic sample.
  (async function () {
    const loaded = await loadFromUsgs();
    if (!loaded) {
      const reason = byId("status").textContent;
      await useTerrain(app.terrainSources.makeSyntheticTerrain(1024));
      setStatus(reason + " Showing synthetic sample terrain until then.", true);
    }
  })();

  // Handle for inspecting the page from the browser console.
  window.__solar = { S: state, sun: solar.sunPosition };
})(window.SolarLidar = window.SolarLidar || {});
