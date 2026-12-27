/* Aerial imagery layer: USGS NAIP photos draped on the terrain.
   Tiles are requested on the same Web Mercator square as the elevation grid, so
   image and terrain line up. Every tile is saved in IndexedDB and reused. */
(function (app) {
  "use strict";

  const byId = app.byId;
  const state = app.state;
  const DEG_TO_RAD = app.DEG_TO_RAD;
  const FEET_PER_METER = 3.28084;
  const IMAGERY_SERVICE = "https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage";
  const NATIVE_RESOLUTION_M = 0.6; // ground size of one NAIP pixel
  // Side of one request. The service accepts up to 4,000 pixels; 2,048 keeps each
  // reply a few megabytes and covers the largest image in four requests.
  const TILE_PIXELS = 2048;
  const EARTH_RADIUS_M = 6378137;  // Web Mercator sphere

  /** The imagery download in progress, or null. */
  let activeJob = null;
  /** The terrain the loaded imagery belongs to, or null. */
  let imageryTerrain = null;

  /* ---------- request plan ---------- */

  /**
   * Image size and tiling for a square area.
   * @param {number} extentM width of the area, meters
   * @returns {{pixelsPerSide, tilesPerSide, tilePixels, pixelSizeM}}
   */
  function planImage(extentM) {
    let pixelsPerSide = Math.max(2, Math.round(extentM / NATIVE_RESOLUTION_M));
    if (pixelsPerSide <= TILE_PIXELS) {
      return { pixelsPerSide: pixelsPerSide, tilesPerSide: 1, tilePixels: pixelsPerSide, pixelSizeM: extentM / pixelsPerSide };
    }
    // Larger areas use whole tiles, capped at the largest texture the graphics card accepts.
    const largestSide = Math.max(TILE_PIXELS, Math.floor(state.maxGridSize / TILE_PIXELS) * TILE_PIXELS);
    pixelsPerSide = Math.min(largestSide, Math.ceil(pixelsPerSide / TILE_PIXELS) * TILE_PIXELS);
    return { pixelsPerSide: pixelsPerSide, tilesPerSide: pixelsPerSide / TILE_PIXELS, tilePixels: TILE_PIXELS, pixelSizeM: extentM / pixelsPerSide };
  }

  /**
   * The tiles covering a terrain, north row first.
   * @returns {Array<{tileColumn, tileRow, boundingBox, key}>} boundingBox is
   *   [west, south, east, north] in Web Mercator meters
   */
  function listTiles(terrain, plan) {
    // Same square as the elevation download: centered on the terrain, widened by the Mercator scale.
    const centerX = EARTH_RADIUS_M * terrain.longitude * DEG_TO_RAD;
    const centerY = EARTH_RADIUS_M * Math.log(Math.tan(Math.PI / 4 + terrain.latitude * DEG_TO_RAD / 2));
    const halfWidth = terrain.columns * terrain.cellWidthM / 2 / Math.cos(terrain.latitude * DEG_TO_RAD);
    const tileSpan = 2 * halfWidth / plan.tilesPerSide;
    const tiles = [];
    for (let tileRow = 0; tileRow < plan.tilesPerSide; tileRow++) {
      for (let tileColumn = 0; tileColumn < plan.tilesPerSide; tileColumn++) {
        const boundingBox = [
          centerX - halfWidth + tileColumn * tileSpan,
          centerY + halfWidth - (tileRow + 1) * tileSpan,
          centerX - halfWidth + (tileColumn + 1) * tileSpan,
          centerY + halfWidth - tileRow * tileSpan
        ];
        tiles.push({
          tileColumn: tileColumn,
          tileRow: tileRow,
          boundingBox: boundingBox,
          key: boundingBox.map(function (value) { return value.toFixed(2); }).join(",") + "|" + plan.tilePixels
        });
      }
    }
    return tiles;
  }

  /* ---------- tiles ---------- */

  /** Turn JPEG bytes into something a canvas can draw. Rejects when the bytes are not a picture. */
  async function decodeJpeg(jpegBytes) {
    const blob = new Blob([jpegBytes], { type: "image/jpeg" });
    if (window.createImageBitmap) {
      return await createImageBitmap(blob);
    }
    return await new Promise(function (resolve, reject) {
      const url = URL.createObjectURL(blob);
      const image = new Image();
      image.onload = function () {
        URL.revokeObjectURL(url);
        resolve(image);
      };
      image.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error("not a picture"));
      };
      image.src = url;
    });
  }

  /**
   * One imagery tile as a drawable picture, from saved tiles or from USGS.
   * Returns null when job.savedOnly is set and the tile is not saved.
   */
  async function fetchTilePicture(tile, tilePixels, job) {
    const saved = job.forceDownload ? null : await app.storage.loadImageryTile(tile.key);
    if (saved) {
      try {
        const picture = await decodeJpeg(saved);
        job.tilesReused++;
        return picture;
      } catch (error) {
        // Unreadable saved tile: download it again.
      }
    }
    if (job.savedOnly) {
      return null;
    }
    const url = IMAGERY_SERVICE + "?bbox=" + tile.boundingBox.join(",") +
      "&bboxSR=3857&imageSR=3857&size=" + tilePixels + "," + tilePixels +
      "&format=jpg&interpolation=RSP_BilinearInterpolation&f=image";
    const jpegBytes = await app.usgs.fetchBuffer(url, job);
    let picture;
    try {
      picture = await decodeJpeg(jpegBytes);
    } catch (error) {
      const unreadable = new Error("USGS sent an imagery tile that could not be read as a picture");
      unreadable.fatal = true;
      throw unreadable;
    }
    if (await app.storage.saveImageryTile(tile.key, jpegBytes)) {
      job.tilesStored++;
    }
    return picture;
  }

  /* ---------- display ---------- */

  /** Show a message under the imagery buttons; warn marks problems. */
  function setStatus(message, warn) {
    const element = byId("imageryStatus");
    element.textContent = message;
    element.className = "status" + (warn ? " warn" : "");
  }

  /** Apply the show checkbox and the fade slider to the terrain view. */
  function applyDisplay() {
    const visible = imageryTerrain !== null && imageryTerrain === state.terrain && byId("imageryVisible").checked;
    app.scene.setImageryDisplay(visible, (+byId("imageryFade").value || 0) / 100);
    byId("imageryFadeLabel").textContent = byId("imageryFade").value + "%";
  }

  // The bar is never empty while a download runs, so a slow first tile still shows activity.
  const SMALLEST_PROGRESS_PERCENT = 4;

  /**
   * Show download progress in the imagery section and along the top of the terrain view.
   * @param {number} tilesDone
   * @param {number} tileCount
   */
  function setProgress(tilesDone, tileCount) {
    const percent = Math.max(SMALLEST_PROGRESS_PERCENT, tilesDone / tileCount * 100);
    byId("imageryProgress").hidden = false;
    byId("imageryProgress").setAttribute("aria-valuenow", Math.round(percent));
    byId("imageryProgressFill").style.width = percent + "%";
    byId("progressBar").style.width = percent + "%";
  }

  function setBusy(busy) {
    byId("imageryLoadButton").textContent = busy ? "Cancel imagery download" : "Load USGS NAIP aerial imagery";
    if (!busy) {
      byId("imageryProgress").hidden = true;
      byId("imageryProgressFill").style.width = "0";
      byId("progressBar").style.width = "0";
    }
  }

  /** True for terrain downloaded from USGS, the only kind whose exact ground square is known. */
  function supportsImagery(terrain) {
    return !!(terrain && terrain.tileCount);
  }

  /** Show the image the current terrain would get, e.g. "4,096² · 4 tiles · 0.49 m". */
  function updatePlanSummary(terrain) {
    if (!supportsImagery(terrain)) {
      byId("imageryPlan").textContent = "–";
      return;
    }
    const plan = planImage(terrain.columns * terrain.cellWidthM);
    const tileCount = plan.tilesPerSide * plan.tilesPerSide;
    byId("imageryPlan").textContent = plan.pixelsPerSide.toLocaleString() + "² · " + tileCount + " tile" + (tileCount > 1 ? "s" : "") + " · " + plan.pixelSizeM.toFixed(2) + " m";
  }

  /* ---------- loading ---------- */

  /**
   * Load imagery for the current terrain and drape it on the 3D view.
   * @param {object} [options]
   *   savedOnly: use saved tiles only and make no requests
   *   forceDownload: skip saved tiles and download everything again
   * @returns {Promise<boolean>} true when imagery is shown
   */
  async function load(options) {
    options = options || {};
    const terrain = state.terrain;
    if (activeJob) {
      return false;
    }
    if (!supportsImagery(terrain)) {
      setStatus("Aerial imagery needs terrain loaded from USGS, so both cover the same ground.");
      return false;
    }
    if (!options.savedOnly && state.downloadingTerrain) {
      setStatus("Wait for the terrain download to finish, then load imagery.", true);
      return false;
    }
    const plan = planImage(terrain.columns * terrain.cellWidthM);
    const tiles = listTiles(terrain, plan);

    if (options.savedOnly) {
      const allSaved = await app.storage.hasImageryTiles(tiles.map(function (tile) { return tile.key; }));
      if (state.terrain !== terrain || activeJob) {
        return false;
      }
      if (!allSaved) {
        setStatus("No saved imagery for this area yet. " + tiles.length + " tile" + (tiles.length > 1 ? "s" : "") + " to download.");
        return false;
      }
    }

    // Bookkeeping shared by every request of this download.
    const job = {
      abortController: new AbortController(),
      tilesDone: 0,
      tilesReused: 0,   // taken from tiles saved earlier
      tilesStored: 0,   // downloaded and saved now
      forceDownload: !!options.forceDownload,
      savedOnly: !!options.savedOnly,
      silent: false,    // set when a change of terrain stops the job
      onWait: function (seconds, nextTry, maxTries, reason) {
        setStatus(reason + ". Pausing " + seconds + " s, then try " + nextTry + " of " + maxTries + " for this tile. " +
          this.tilesDone + " of " + tiles.length + " imagery tiles are done and saved.", true);
      }
    };
    activeJob = job;
    setBusy(true);
    app.storage.lastFailure = "";
    if (!options.savedOnly) {
      app.usgs.applyPace(+byId("requestPace").value);
    }

    // The tiles are drawn side by side into one canvas, which becomes the terrain texture.
    const stitched = document.createElement("canvas");
    stitched.width = stitched.height = plan.pixelsPerSide;
    const context = stitched.getContext("2d");
    try {
      for (const tile of tiles) {
        setStatus(options.savedOnly
          ? "Opening saved imagery…"
          : "Downloading USGS NAIP imagery tile " + (job.tilesDone + 1) + " of " + tiles.length + "…");
        setProgress(job.tilesDone, tiles.length);
        const picture = await fetchTilePicture(tile, plan.tilePixels, job);
        if (job.abortController.signal.aborted) {
          throw app.abortError();
        }
        if (!picture) {
          setStatus("Saved imagery for this area is incomplete. Press Load to download the rest.");
          return false;
        }
        context.drawImage(picture, tile.tileColumn * plan.tilePixels, tile.tileRow * plan.tilePixels, plan.tilePixels, plan.tilePixels);
        if (picture.close) {
          picture.close();
        }
        job.tilesDone++;
        setProgress(job.tilesDone, tiles.length);
      }
      if (state.terrain !== terrain) {
        return false;
      }
      app.scene.setImagery(stitched);
      imageryTerrain = terrain;
      applyDisplay();
      app.storage.pruneImageryTiles();
      byId("imageryReloadButton").hidden = false;

      const source = job.tilesReused === tiles.length
        ? ", all from tiles saved in this browser."
        : ", " + job.tilesStored + " tile" + (job.tilesStored === 1 ? "" : "s") + " downloaded and saved" + (job.tilesReused ? ", " + job.tilesReused + " reused." : ".");
      const notSaved = job.tilesReused + job.tilesStored < tiles.length && app.storage.lastFailure
        ? " This browser refused to save some tiles (" + app.storage.lastFailure + ")."
        : "";
      setStatus("Imagery shown: " + plan.pixelsPerSide.toLocaleString() + " × " + plan.pixelsPerSide.toLocaleString() + " pixels of " +
        plan.pixelSizeM.toFixed(2) + " m (" + (plan.pixelSizeM * FEET_PER_METER).toFixed(1) + " ft)" + source + notSaved);
      return true;
    } catch (error) {
      if (job.silent) {
        return false;
      }
      const tilesKept = job.tilesReused + job.tilesStored;
      const progressNote = tilesKept
        ? " " + tilesKept + " of " + tiles.length + " imagery tiles are saved in this browser, so Load continues from there."
        : "";
      if (error.name === "AbortError") {
        setStatus("Imagery download cancelled." + progressNote, true);
      } else if (error.unreachable) {
        setStatus("This page could not reach the USGS imagery server. Check the connection, or open a downloaded copy of the page if a hosted preview blocks outside requests.", true);
      } else if (error.fatal) {
        setStatus("USGS rejected the imagery request: " + error.message + ".", true);
      } else {
        setStatus("Imagery download stopped: " + error.message + "." + progressNote + " Wait a few minutes before pressing Load again, or pick a slower request pace.", true);
      }
      return false;
    } finally {
      if (activeJob === job) {
        activeJob = null;
        setBusy(false);
      }
    }
  }

  /** Stop a running imagery download without a message. Used when the terrain changes. */
  function cancel() {
    if (activeJob) {
      activeJob.silent = true;
      activeJob.abortController.abort();
      activeJob = null;
      setBusy(false);
    }
  }

  /** A new terrain is shown: drop the old imagery and reopen saved imagery for the new area, if complete. */
  function onTerrain(terrain) {
    cancel();
    app.scene.clearImagery();
    imageryTerrain = null;
    applyDisplay();
    updatePlanSummary(terrain);
    byId("imageryReloadButton").hidden = true;
    byId("imageryLoadButton").disabled = !supportsImagery(terrain);
    if (!supportsImagery(terrain)) {
      setStatus("Aerial imagery needs terrain loaded from USGS, so both cover the same ground.");
      return;
    }
    setStatus("No imagery loaded for this area.");
    if (byId("imageryVisible").checked) {
      load({ savedOnly: true });
    }
  }

  /* ---------- controls ---------- */

  // The load button doubles as the cancel button while a download runs.
  byId("imageryLoadButton").onclick = function () {
    if (activeJob) {
      activeJob.abortController.abort();
    } else {
      load();
    }
  };
  byId("imageryReloadButton").onclick = function () {
    if (!activeJob) {
      load({ forceDownload: true });
    }
  };
  byId("imageryVisible").onchange = function () {
    applyDisplay();
    app.storage.saveSettings();
    // Imagery hidden at page load is not opened; open it when first shown.
    if (byId("imageryVisible").checked && imageryTerrain !== state.terrain && supportsImagery(state.terrain)) {
      load({ savedOnly: true });
    }
  };
  byId("imageryFade").oninput = function () {
    applyDisplay();
    app.storage.saveSettings();
  };

  app.imagery = {
    planImage: planImage,
    load: load,
    cancel: cancel,
    onTerrain: onTerrain,
    applyDisplay: applyDisplay
  };
})(window.SolarLidar = window.SolarLidar || {});
