/* Browser storage: saved settings in localStorage; terrain, elevation tiles and imagery tiles in IndexedDB.
   Everything here stays in this browser only. */
(function (app) {
  "use strict";

  const SETTINGS_KEY = "terrain-solar-study:v1";
  const VIEW_KEY = "terrain-solar-study:view:v1";
  // Elevation: "terrain" holds stitched areas and "tiles" holds downloaded tiles;
  // "meta" and "tmeta" hold the save time of each entry.
  const ELEVATION_DATABASE = { name: "terrain-solar-study", version: 3, stores: ["terrain", "meta", "tiles", "tmeta"] };
  // Imagery lives in its own database, so the elevation database keeps its version
  // and stays readable by older copies of the page. "itiles" holds USGS imagery
  // tiles, "imeta" their save times, and "overlay" the user's overlay picture.
  const IMAGERY_DATABASE = { name: "terrain-solar-study-imagery", version: 2, stores: ["itiles", "imeta", "overlay"] };
  const OVERLAY_KEY = "current"; // one overlay at a time
  const MAX_SAVED_AREAS = 6;
  const MAX_SAVED_TILES = 200;
  const MAX_SAVED_IMAGERY_TILES = 200;

  const storage = {
    /** Message from the most recent tile read or write that failed, or "". */
    lastFailure: ""
  };

  /* ---------- settings ---------- */

  /** Last saved settings, or null. */
  storage.loadSettings = function () {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || null;
    } catch (error) {
      return null;
    }
  };

  /** Save the place, area, request-pace and imagery controls. */
  storage.saveSettings = function () {
    const byId = app.byId;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        preset: +byId("preset").value,
        lat: byId("lat").value,
        lon: byId("lon").value,
        ext: byId("areaWidth").value,
        cell: byId("cellSize").value,
        pace: byId("requestPace").value,
        imgOn: byId("imageryVisible").checked,
        imgFade: byId("imageryFade").value,
        overlayOn: byId("overlayVisible").checked,
        overlayOpacity: byId("overlayOpacity").value
      }));
    } catch (error) {
      // Storage refused (private window, quota): the page works without saved settings.
    }
  };

  /* ---------- last 3D view ---------- */

  /**
   * The saved 3D camera view, or null: { latitude, longitude, targetHeightM, offsetM }.
   * The point looked at is kept as latitude and longitude, see scene.getOrbitView for the rest.
   */
  storage.loadView = function () {
    try {
      const view = JSON.parse(localStorage.getItem(VIEW_KEY));
      const valid = view && isFinite(view.latitude) && isFinite(view.longitude) && isFinite(view.targetHeightM) &&
        Array.isArray(view.offsetM) && view.offsetM.length === 3 && view.offsetM.every(isFinite);
      return valid ? view : null;
    } catch (error) {
      return null;
    }
  };

  /** Save the 3D camera view. */
  storage.saveView = function (view) {
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify(view));
    } catch (error) {
      // Without storage the page opens at its starting view.
    }
  };

  /* ---------- IndexedDB helpers ---------- */

  /** Open one of the two databases, creating any missing stores. */
  function openDatabase(config) {
    return new Promise(function (resolve, reject) {
      let request;
      try {
        request = indexedDB.open(config.name, config.version);
      } catch (error) {
        return reject(error);
      }
      request.onupgradeneeded = function () {
        for (const name of config.stores) {
          if (!request.result.objectStoreNames.contains(name)) {
            request.result.createObjectStore(name);
          }
        }
      };
      request.onsuccess = function () {
        request.result.onversionchange = function () {
          request.result.close();
        };
        resolve(request.result);
      };
      request.onerror = function () {
        reject(request.error);
      };
      request.onblocked = function () {
        reject(new Error("storage is held by another open tab of this page"));
      };
    });
  }

  /** Promise that settles when a transaction completes or fails. */
  function transactionDone(transaction) {
    return new Promise(function (resolve, reject) {
      transaction.oncomplete = function () {
        resolve();
      };
      transaction.onerror = transaction.onabort = function () {
        reject(transaction.error);
      };
    });
  }

  /** Promise for the result of one IndexedDB request. */
  function requestResult(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () {
        resolve(request.result);
      };
      request.onerror = function () {
        reject(request.error);
      };
    });
  }

  /** Delete all but the newest entries of a data store, using its save-time store. */
  async function deleteOldest(database, dataStore, timeStore, keepCount) {
    let transaction = database.transaction(timeStore);
    const keys = await requestResult(transaction.objectStore(timeStore).getAllKeys());
    const times = await requestResult(transaction.objectStore(timeStore).getAll());
    const expired = keys
      .map(function (key, index) { return [key, times[index]]; })
      .sort(function (a, b) { return b[1] - a[1]; })
      .slice(keepCount);
    if (expired.length) {
      transaction = database.transaction([dataStore, timeStore], "readwrite");
      for (const [key] of expired) {
        transaction.objectStore(dataStore).delete(key);
        transaction.objectStore(timeStore).delete(key);
      }
      await transactionDone(transaction);
    }
  }

  /* ---------- saved terrain ----------
     Saved records keep the short field names of earlier versions, so terrain
     saved before the refactor still opens. */

  function terrainToRecord(terrain, savedAt) {
    const surround = terrain.surround;
    return {
      z: terrain.elevations,
      W: terrain.columns,
      H: terrain.rows,
      dx: terrain.cellWidthM,
      dy: terrain.cellHeightM,
      lat: terrain.latitude,
      lon: terrain.longitude,
      zmin: terrain.minElevation,
      zmax: terrain.maxElevation,
      name: terrain.name,
      sample: terrain.isSample,
      tiles: terrain.tileCount,
      note: terrain.note,
      ctx: surround ? {
        z: surround.elevations,
        W: surround.columns,
        H: surround.rows,
        dx: surround.cellWidthM,
        dy: surround.cellHeightM,
        ext: surround.extentM
      } : null,
      savedAt: savedAt
    };
  }

  function terrainFromRecord(record) {
    const surround = record.ctx;
    return {
      elevations: record.z,
      columns: record.W,
      rows: record.H,
      cellWidthM: record.dx,
      cellHeightM: record.dy,
      latitude: record.lat,
      longitude: record.lon,
      minElevation: record.zmin,
      maxElevation: record.zmax,
      name: record.name,
      isSample: !!record.sample,
      tileCount: record.tiles,
      note: record.note,
      surround: surround ? {
        elevations: surround.z,
        columns: surround.W,
        rows: surround.H,
        cellWidthM: surround.dx,
        cellHeightM: surround.dy,
        extentM: surround.ext
      } : null,
      savedAt: record.savedAt
    };
  }

  /** Saved terrain for an area key, or null. */
  storage.loadTerrain = async function (key) {
    try {
      const database = await openDatabase(ELEVATION_DATABASE);
      const record = await requestResult(database.transaction("terrain").objectStore("terrain").get(key));
      database.close();
      return record && record.z && record.W ? terrainFromRecord(record) : null;
    } catch (error) {
      return null;
    }
  };

  /** Save a stitched terrain and keep only the newest areas. Returns true when saved. */
  storage.saveTerrain = async function (key, terrain) {
    try {
      const database = await openDatabase(ELEVATION_DATABASE);
      const now = Date.now();
      const transaction = database.transaction(["terrain", "meta"], "readwrite");
      transaction.objectStore("terrain").put(terrainToRecord(terrain, now), key);
      transaction.objectStore("meta").put(now, key);
      await transactionDone(transaction);
      await deleteOldest(database, "terrain", "meta", MAX_SAVED_AREAS);
      database.close();
      return true;
    } catch (error) {
      return false;
    }
  };

  /* ---------- saved tiles ----------
     Every downloaded tile is saved at once, so an interrupted download resumes
     from the tiles already received. Elevation and imagery tiles share the
     three helpers below and differ only in their database and store names. */

  /** One saved entry of a data store, or null. */
  async function loadEntry(config, dataStore, key) {
    try {
      const database = await openDatabase(config);
      const entry = await requestResult(database.transaction(dataStore).objectStore(dataStore).get(key));
      database.close();
      return entry || null;
    } catch (error) {
      storage.lastFailure = error.message || String(error);
      return null;
    }
  }

  /** Save one entry with its save time. Returns true when saved. */
  async function saveEntry(config, dataStore, timeStore, key, value) {
    try {
      const database = await openDatabase(config);
      const transaction = database.transaction([dataStore, timeStore], "readwrite");
      transaction.objectStore(dataStore).put(value, key);
      transaction.objectStore(timeStore).put(Date.now(), key);
      await transactionDone(transaction);
      database.close();
      return true;
    } catch (error) {
      storage.lastFailure = error.message || String(error);
      return false;
    }
  }

  /** Drop the oldest entries of a data store beyond a limit. */
  async function pruneEntries(config, dataStore, timeStore, keepCount) {
    try {
      const database = await openDatabase(config);
      await deleteOldest(database, dataStore, timeStore, keepCount);
      database.close();
    } catch (error) {
      // Pruning is best effort.
    }
  }

  /** Saved elevation tile (Float32Array), or null. */
  storage.loadTile = function (key) {
    return loadEntry(ELEVATION_DATABASE, "tiles", key);
  };

  /** Save one elevation tile. Returns true when saved. */
  storage.saveTile = function (key, elevations) {
    return saveEntry(ELEVATION_DATABASE, "tiles", "tmeta", key, elevations);
  };

  /** Drop the oldest elevation tiles beyond the limit. */
  storage.pruneTiles = function () {
    return pruneEntries(ELEVATION_DATABASE, "tiles", "tmeta", MAX_SAVED_TILES);
  };

  /** Saved imagery tile (ArrayBuffer of JPEG bytes), or null. */
  storage.loadImageryTile = function (key) {
    return loadEntry(IMAGERY_DATABASE, "itiles", key);
  };

  /** Save one imagery tile. Returns true when saved. */
  storage.saveImageryTile = function (key, jpegBytes) {
    return saveEntry(IMAGERY_DATABASE, "itiles", "imeta", key, jpegBytes);
  };

  /** Drop the oldest imagery tiles beyond the limit. */
  storage.pruneImageryTiles = function () {
    return pruneEntries(IMAGERY_DATABASE, "itiles", "imeta", MAX_SAVED_IMAGERY_TILES);
  };

  /** True when every one of the given imagery tiles is saved. */
  storage.hasImageryTiles = async function (keys) {
    try {
      const database = await openDatabase(IMAGERY_DATABASE);
      const store = database.transaction("itiles").objectStore("itiles");
      const counts = await Promise.all(keys.map(function (key) { return requestResult(store.count(key)); }));
      database.close();
      return counts.every(function (count) { return count > 0; });
    } catch (error) {
      return false;
    }
  };

  /* ---------- saved overlay picture ---------- */

  /**
   * The saved overlay, or null. Fields: name, type and bytes of the picture file,
   * and points: two landmarks as { imageX, imageY, latitude, longitude }, or null
   * before the picture is aligned.
   */
  storage.loadOverlay = function () {
    return loadEntry(IMAGERY_DATABASE, "overlay", OVERLAY_KEY);
  };

  /** Save or replace the overlay. Returns true when saved. */
  storage.saveOverlay = async function (overlay) {
    try {
      const database = await openDatabase(IMAGERY_DATABASE);
      const transaction = database.transaction("overlay", "readwrite");
      transaction.objectStore("overlay").put(overlay, OVERLAY_KEY);
      await transactionDone(transaction);
      database.close();
      return true;
    } catch (error) {
      storage.lastFailure = error.message || String(error);
      return false;
    }
  };

  /** Delete the saved overlay. */
  storage.deleteOverlay = async function () {
    try {
      const database = await openDatabase(IMAGERY_DATABASE);
      const transaction = database.transaction("overlay", "readwrite");
      transaction.objectStore("overlay").delete(OVERLAY_KEY);
      await transactionDone(transaction);
      database.close();
    } catch (error) {
      // Nothing saved, or storage unavailable: nothing to delete.
    }
  };

  // Ask the browser not to evict the saved tiles under storage pressure.
  try {
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(function () {});
    }
  } catch (error) {
    // Not supported: nothing to do.
  }

  app.storage = storage;
})(window.SolarLidar = window.SolarLidar || {});
