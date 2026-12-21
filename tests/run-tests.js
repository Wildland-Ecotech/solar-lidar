/* Simple tests for the parts of the tool that are pure calculation.
   No dependencies and no browser: run with `node tests/run-tests.js` from the repo root.

   The page scripts are classic browser scripts, so each one is loaded into a
   small sandbox that stands in for the browser window. */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SCRIPT_FOLDER = path.join(__dirname, "..", "js");

/** Load page scripts into one sandbox and return the SolarLidar object they build. */
function loadScripts(names) {
  const windowObject = {};
  const sandbox = {
    window: windowObject,
    document: { addEventListener: function () {}, getElementById: function () { return null; } },
    DOMException: Error,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout
  };
  vm.createContext(sandbox);
  for (const name of names) {
    vm.runInContext(fs.readFileSync(path.join(SCRIPT_FOLDER, name), "utf8"), sandbox, { filename: name });
  }
  return windowObject.SolarLidar;
}

/**
 * Run the shadow worker function in a sandbox.
 * @returns {{send: function(object), replies: object[]}}
 */
function startShadowWorker(app) {
  const replies = [];
  const sandbox = {
    postMessage: function (message) { replies.push(message); },
    setTimeout: setTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext("(" + app.shadowWorkerSource.toString() + ")()", sandbox);
  return {
    send: function (message) { sandbox.onmessage({ data: message }); },
    replies: replies
  };
}

function wait(milliseconds) {
  return new Promise(function (resolve) { setTimeout(resolve, milliseconds); });
}

function assertClose(actual, expected, tolerance, label) {
  assert.ok(Math.abs(actual - expected) <= tolerance, label + ": expected " + expected + " ± " + tolerance + ", got " + actual);
}

const app = loadScripts(["core.js", "solar-geometry.js", "shadow-worker.js", "terrain-sources.js"]);
const solar = app.solar;

// Ouray, Colorado: the default place of the page.
const LATITUDE = 38.0228;
const LONGITUDE = -107.6714;
const UTC_OFFSET = -7;
const AXIAL_TILT = 23.44;

/** Highest sun position of a day, scanned minute by minute. */
function solarNoon(dayOfYear) {
  let highest = { elevation: -90 };
  for (let minute = 0; minute < 1440; minute++) {
    const sun = solar.sunPosition(dayOfYear, minute, LATITUDE, LONGITUDE, UTC_OFFSET);
    if (sun.elevation > highest.elevation) {
      highest = { elevation: sun.elevation, azimuth: sun.azimuth, minute: minute };
    }
  }
  return highest;
}

/** Minutes of the day with the sun above the horizon. */
function daylightMinutes(dayOfYear) {
  let minutes = 0;
  for (let minute = 0; minute < 1440; minute++) {
    if (solar.sunPosition(dayOfYear, minute, LATITUDE, LONGITUDE, UTC_OFFSET).elevation > 0) {
      minutes++;
    }
  }
  return minutes;
}

const tests = [];
function test(name, body) {
  tests.push({ name: name, body: body });
}

/* ---------- sun position ---------- */

test("noon sun height matches latitude and season", function () {
  assertClose(solarNoon(172).elevation, 90 - LATITUDE + AXIAL_TILT, 0.3, "June solstice");
  assertClose(solarNoon(355).elevation, 90 - LATITUDE - AXIAL_TILT, 0.3, "December solstice");
  assertClose(solarNoon(80).elevation, 90 - LATITUDE, 1, "March equinox");
});

test("sun is due south at its highest point, near clock noon", function () {
  const noon = solarNoon(80);
  assertClose(noon.azimuth, 180, 2, "azimuth");
  assertClose(noon.minute, 12 * 60 + 18, 15, "minute of day"); // Ouray sits west of its time zone meridian
});

test("sun rises in the east, sets in the west, and is down at midnight", function () {
  const morning = solar.sunPosition(80, 8 * 60, LATITUDE, LONGITUDE, UTC_OFFSET);
  const evening = solar.sunPosition(80, 17 * 60, LATITUDE, LONGITUDE, UTC_OFFSET);
  const midnight = solar.sunPosition(80, 0, LATITUDE, LONGITUDE, UTC_OFFSET);
  assert.ok(morning.azimuth > 60 && morning.azimuth < 150, "morning azimuth " + morning.azimuth);
  assert.ok(evening.azimuth > 210 && evening.azimuth < 300, "evening azimuth " + evening.azimuth);
  assert.ok(midnight.elevation < -30, "midnight elevation " + midnight.elevation);
});

test("summer days are longer than winter days", function () {
  const june = daylightMinutes(172);
  const december = daylightMinutes(355);
  assertClose(june / 60, 14.8, 0.4, "June daylight hours");
  assertClose(december / 60, 9.5, 0.4, "December daylight hours");
});

/* ---------- irradiance and panel geometry ---------- */

test("direct beam is zero at night and grows with sun height and altitude", function () {
  assert.equal(solar.directNormalIrradiance(0, 2), 0);
  assert.equal(solar.directNormalIrradiance(-10, 2), 0);
  const overheadAtSeaLevel = solar.directNormalIrradiance(90, 0);
  assert.ok(overheadAtSeaLevel > 850 && overheadAtSeaLevel < 1050, "overhead beam " + overheadAtSeaLevel);
  assert.ok(solar.directNormalIrradiance(10, 0) < solar.directNormalIrradiance(40, 0));
  assert.ok(solar.directNormalIrradiance(40, 0) < solar.directNormalIrradiance(40, 3));
});

test("panel normal points up when flat and toward its facing when vertical", function () {
  const flat = solar.panelNormal(0, 180);
  assertClose(flat[0], 0, 1e-9, "flat east");
  assertClose(flat[1], 0, 1e-9, "flat north");
  assertClose(flat[2], 1, 1e-9, "flat up");
  const [east, north, up] = solar.panelNormal(90, 180); // vertical, facing south
  assertClose(east, 0, 1e-9, "east");
  assertClose(north, -1, 1e-9, "north");
  assertClose(up, 0, 1e-9, "up");
  const tilted = solar.panelNormal(38, 140);
  assertClose(Math.hypot(tilted[0], tilted[1], tilted[2]), 1, 1e-12, "unit length");
});

/* ---------- formatting ---------- */

test("dates, clock times, compass points and cell sizes format as shown on the page", function () {
  assert.equal(solar.formatDay(1), "Jan 1");
  assert.equal(solar.formatDay(172), "Jun 21");
  assert.equal(solar.formatDay(355), "Dec 21");
  assert.equal(solar.monthOfDay(32), 1);
  assert.equal(solar.formatClock(0), "00:00");
  assert.equal(solar.formatClock(630), "10:30");
  assert.equal(app.compassPoint(0), "N");
  assert.equal(app.compassPoint(180), "S");
  assert.equal(app.compassPoint(225), "SW");
  assert.equal(app.compassPoint(359), "N");
  assert.equal(app.formatCellSize(1), "1.00 m");
  assert.equal(app.formatCellSize(39.0625), "39.1 m");
});

/* ---------- terrain grids ---------- */

test("small areas use one request; larger areas use whole 512-pixel tiles", function () {
  const small = app.terrainSources.planGrid(500, 1);
  assert.deepEqual([small.cellsPerSide, small.tilesPerSide, small.tilePixels, small.cellSizeM], [500, 1, 500, 1]);
  const medium = app.terrainSources.planGrid(2000, 1);
  assert.deepEqual([medium.cellsPerSide, medium.tilesPerSide, medium.tilePixels], [2048, 4, 512]);
  assertClose(medium.cellSizeM, 2000 / 2048, 1e-12, "cell size");
});

test("grid size never exceeds the graphics card limit", function () {
  const previousLimit = app.state.maxGridSize;
  assert.equal(app.terrainSources.planGrid(16000, 1).cellsPerSide, 4096);
  app.state.maxGridSize = 2048;
  assert.equal(app.terrainSources.planGrid(16000, 1).cellsPerSide, 2048);
  app.state.maxGridSize = previousLimit;
});

test("synthetic terrain is repeatable and looks like mountains", function () {
  const first = app.terrainSources.makeSyntheticTerrain(128);
  const second = app.terrainSources.makeSyntheticTerrain(128);
  assert.equal(first.columns, 128);
  assert.equal(first.elevations.length, 128 * 128);
  assert.equal(first.isSample, true);
  assert.deepEqual(Array.from(first.elevations), Array.from(second.elevations));
  assert.ok(first.minElevation >= 2350 && first.maxElevation < 4500, "range " + first.minElevation + " to " + first.maxElevation);
  assert.ok(first.maxElevation - first.minElevation > 500, "relief");
  assertClose(first.cellWidthM * first.columns, 6000, 1e-9, "width in meters");
});

/* ---------- shadow worker ---------- */

const GRID_SIZE = 100;
const CELL_SIZE_M = 10;
const WALL_COLUMN = 50;
const WALL_HEIGHT_M = 100;

/** Flat ground, optionally with a north-south wall across the middle. */
function makeGrid(withWall) {
  const elevations = new Float32Array(GRID_SIZE * GRID_SIZE);
  if (withWall) {
    for (let row = 0; row < GRID_SIZE; row++) {
      elevations[row * GRID_SIZE + WALL_COLUMN] = WALL_HEIGHT_M;
    }
  }
  return { elevations: elevations, columns: GRID_SIZE, rows: GRID_SIZE, cellWidthM: CELL_SIZE_M, cellHeightM: CELL_SIZE_M };
}

/** Lit value (0 = shadow, 255 = sun) of the middle row at a column, for one sun position. */
function litAlongMiddleRow(withWall, sunElevation, sunAzimuth) {
  const worker = startShadowWorker(app);
  worker.send({ type: "init", observerHeightM: 2, grid: makeGrid(withWall), surround: null });
  worker.send({ type: "live", id: 1, sunElevation: sunElevation, sunAzimuth: sunAzimuth, level: 0 });
  const reply = worker.replies.find(function (message) { return message.type === "live"; });
  assert.ok(reply, "the worker answers a live request");
  return function (column) {
    return reply.litMask[(GRID_SIZE / 2) * GRID_SIZE + column];
  };
}

test("flat ground is fully lit", function () {
  const lit = litAlongMiddleRow(false, 30, 135);
  for (const column of [0, 25, 50, 75, 99]) {
    assert.equal(lit(column), 255, "column " + column);
  }
});

test("a wall shades the ground behind it for its height divided by the sun's slope", function () {
  // Sun in the east at 45 degrees: a 100 m wall shades about 100 m of ground to its west.
  const lit = litAlongMiddleRow(true, 45, 90);
  assert.equal(lit(WALL_COLUMN - 1), 0, "10 m behind the wall");
  assert.equal(lit(WALL_COLUMN - 5), 0, "50 m behind the wall");
  assert.equal(lit(WALL_COLUMN - 9), 0, "90 m behind the wall");
  assert.equal(lit(WALL_COLUMN - 11), 255, "110 m behind the wall");
  assert.equal(lit(WALL_COLUMN + 5), 255, "sunward side");
  assert.equal(lit(WALL_COLUMN), 255, "top of the wall");
});

test("a lower sun casts a longer shadow, and the shadow follows the sun's side", function () {
  // tan(26.565 degrees) = 0.5: the shadow is twice the wall height.
  const lowSun = litAlongMiddleRow(true, 26.565, 90);
  assert.equal(lowSun(WALL_COLUMN - 15), 0, "150 m behind the wall");
  assert.equal(lowSun(WALL_COLUMN - 21), 255, "210 m behind the wall");
  const westSun = litAlongMiddleRow(true, 45, 270);
  assert.equal(westSun(WALL_COLUMN + 5), 0, "east side in shadow when the sun is in the west");
  assert.equal(westSun(WALL_COLUMN - 5), 255, "west side in sun");
});

test("large grids are halved until at most 256 cells per side", function () {
  const worker = startShadowWorker(app);
  const size = 600;
  worker.send({
    type: "init",
    observerHeightM: 2,
    grid: { elevations: new Float32Array(size * size), columns: size, rows: size, cellWidthM: 1, cellHeightM: 1 },
    surround: null
  });
  assert.equal(worker.replies[0].type, "ready");
  worker.send({ type: "live", id: 1, sunElevation: 30, sunAzimuth: 180, level: 2 });
  const reply = worker.replies.find(function (message) { return message.type === "live"; });
  assert.deepEqual([reply.columns, reply.rows, reply.level], [150, 150, 2]);
});

test("a map adds the weight of every sun position that reaches a cell", async function () {
  const worker = startShadowWorker(app);
  worker.send({ type: "init", observerHeightM: 2, grid: makeGrid(true), surround: null });
  // Morning sun weighs 1.5, evening sun 2.5; [elevation, azimuth, weight] triples.
  worker.send({ type: "map", id: 1, level: 0, sunSamples: new Float32Array([45, 90, 1.5, 45, 270, 2.5]) });
  await wait(50);
  const reply = worker.replies.find(function (message) { return message.type === "map"; });
  assert.ok(reply, "the worker answers a map request");
  const valueAt = function (column) {
    return reply.values[(GRID_SIZE / 2) * GRID_SIZE + column];
  };
  assert.equal(valueAt(WALL_COLUMN - 5), 2.5, "west of the wall: evening sun only");
  assert.equal(valueAt(WALL_COLUMN + 5), 1.5, "east of the wall: morning sun only");
  assert.equal(valueAt(10), 4, "far from the wall: both");
});

/* ---------- runner ---------- */

(async function () {
  let failures = 0;
  for (const { name, body } of tests) {
    try {
      await body();
      console.log("ok    " + name);
    } catch (error) {
      failures++;
      console.log("FAIL  " + name + "\n      " + error.message);
    }
  }
  console.log("\n" + (tests.length - failures) + " of " + tests.length + " tests passed");
  process.exitCode = failures ? 1 : 0;
})();
