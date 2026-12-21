/* Browser storage: saved settings in localStorage, terrain and elevation tiles in IndexedDB.
   Everything here stays in this browser only. */
(function (app) {
  "use strict";

  const SETTINGS_KEY = "terrain-solar-study:v1";
  const DATABASE_NAME = "terrain-solar-study";
  const DATABASE_VERSION = 3;
  // "terrain" and "tiles" hold the data; "meta" and "tmeta" hold the save time of each entry.
  const STORE_NAMES = ["terrain", "meta", "tiles", "tmeta"];
  const MAX_SAVED_AREAS = 6;
  const MAX_SAVED_TILES = 200;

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

  /** Save the place, area and request-pace controls. */
  storage.saveSettings = function () {
    const byId = app.byId;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        preset: +byId("preset").value,
        lat: byId("lat").value,
        lon: byId("lon").value,
        ext: byId("areaWidth").value,
        cell: byId("cellSize").value,
        pace: byId("requestPace").value
      }));
    } catch (error) {
      // Storage refused (private window, quota): the page works without saved settings.
    }
  };

  /* ---------- IndexedDB helpers ---------- */

  /** Open the database, creating any missing stores. */
  function openDatabase() {
    return new Promise(function (resolve, reject) {
      let request;
      try {
        request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      } catch (error) {
        return reject(error);
      }
      request.onupgradeneeded = function () {
        for (const name of STORE_NAMES) {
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
      const database = await openDatabase();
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
      const database = await openDatabase();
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

  /* ---------- saved elevation tiles ----------
     Every downloaded tile is saved at once, so an interrupted download resumes
     from the tiles already received. */

  /** Saved elevation tile (Float32Array), or null. */
  storage.loadTile = async function (key) {
    try {
      const database = await openDatabase();
      const tile = await requestResult(database.transaction("tiles").objectStore("tiles").get(key));
      database.close();
      return tile || null;
    } catch (error) {
      storage.lastFailure = error.message || String(error);
      return null;
    }
  };

  /** Save one elevation tile. Returns true when saved. */
  storage.saveTile = async function (key, elevations) {
    try {
      const database = await openDatabase();
      const transaction = database.transaction(["tiles", "tmeta"], "readwrite");
      transaction.objectStore("tiles").put(elevations, key);
      transaction.objectStore("tmeta").put(Date.now(), key);
      await transactionDone(transaction);
      database.close();
      return true;
    } catch (error) {
      storage.lastFailure = error.message || String(error);
      return false;
    }
  };

  /** Drop the oldest tiles beyond the limit. */
  storage.pruneTiles = async function () {
    try {
      const database = await openDatabase();
      await deleteOldest(database, "tiles", "tmeta", MAX_SAVED_TILES);
      database.close();
    } catch (error) {
      // Pruning is best effort.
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
