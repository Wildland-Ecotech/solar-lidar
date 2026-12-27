/* Simple tests for the parts of the tool that are pure calculation.
   No dependencies and no browser: run with `node tests/run-tests.js` from the repo root.

   The page scripts are classic browser scripts, so each one is loaded into a
   small sandbox that stands in for the browser window. */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const REPO_FOLDER = path.join(__dirname, "..");
const SCRIPT_FOLDER = path.join(REPO_FOLDER, "js");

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

/* ---------- route plan: ground geometry ---------- */

const planApp = loadScripts(["core.js", "ground-geometry.js", "plan-quantities.js", "plan-costs.js"]);
const ground = planApp.ground;
const quantities = planApp.planQuantities;
const costs = planApp.planCosts;
const FEET = ground.FEET_PER_METER;

/**
 * Square terrain of 1 m cells whose ground rises steadily toward the east.
 * @param {number} risePerMeter 0.2 is a 20% slope
 */
function makeSlope(risePerMeter) {
  const size = 500;
  const elevations = new Float32Array(size * size);
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      elevations[row * size + column] = 1000 + column * risePerMeter;
    }
  }
  return { elevations: elevations, columns: size, rows: size, cellWidthM: 1, cellHeightM: 1, latitude: 40, longitude: -105 };
}

/** A line starting at (startEastM, 0) and running the given feet east. */
function lineEast(startEastM, lengthFt) {
  return [{ eastM: startEastM, southM: 0 }, { eastM: startEastM + lengthFt / FEET, southM: 0 }];
}

const PLAN_SETTINGS = { maxPoleSpanFt: 290, conduitEndAllowanceFt: 5, cableEndAllowanceFt: 10, wastePercent: 5 };

test("latitude and longitude convert to ground meters and back", function () {
  const terrain = makeSlope(0);
  const center = ground.metersFromLatLon(terrain, 40, -105);
  assertClose(center.eastM, 0, 1e-9, "center east");
  assertClose(center.southM, 0, 1e-9, "center south");
  const north = ground.metersFromLatLon(terrain, 40.001, -105);
  assertClose(north.southM, -110.574, 1e-6, "one thousandth of a degree north");
  const back = ground.latLonFromMeters(terrain, 120, -75);
  const again = ground.metersFromLatLon(terrain, back.latitude, back.longitude);
  assertClose(again.eastM, 120, 1e-6, "round trip east");
  assertClose(again.southM, -75, 1e-6, "round trip south");
  const corner = ground.uvFromLatLon(terrain, back.latitude, back.longitude);
  assertClose(corner.u, 0.5 + 120 / 500, 1e-9, "texture coordinate u");
  assertClose(corner.v, 0.5 - 75 / 500, 1e-9, "texture coordinate v");
});

test("elevation is interpolated between cells and held at the edges", function () {
  const terrain = makeSlope(0.2);
  // Cell centers sit at half-cell offsets: column 250 is centered 0.5 m east of the middle.
  assertClose(ground.elevationAt(terrain, 0.5, 0), 1050, 1e-3, "at a cell center");
  assertClose(ground.elevationAt(terrain, 1, 0), 1050.1, 1e-3, "halfway between two cells");
  assertClose(ground.elevationAt(terrain, 5000, 0), 1000 + 499 * 0.2, 1e-3, "east of the terrain");
});

test("closest point on a line and line length", function () {
  const corner = [{ eastM: 0, southM: 0 }, { eastM: 100, southM: 0 }, { eastM: 100, southM: 50 }];
  assert.equal(ground.lineLength(corner), 150);
  const beside = ground.closestOnLine({ eastM: 40, southM: 30 }, corner);
  assertClose(beside.distanceM, 30, 1e-9, "beside the first leg");
  assertClose(beside.eastM, 40, 1e-9, "foot of the perpendicular");
  const past = ground.closestOnLine({ eastM: 130, southM: 90 }, corner);
  assertClose(past.distanceM, 50, 1e-9, "past the end: distance to the end point");
});

/* ---------- route plan: lengths, materials, poles, voltage ---------- */

test("ground length follows the slope", function () {
  const uphill = quantities.measureGroundLength(makeSlope(0.2), lineEast(-200, 1000));
  assertClose(uphill.mapM * FEET, 1000, 0.01, "map length");
  assertClose(uphill.groundM * FEET, 1019.8, 0.1, "1,000 ft up a 20% slope");
  assertClose(uphill.steepestGradePercent, 20, 0.1, "grade");
  const level = quantities.measureGroundLength(makeSlope(0), lineEast(-200, 1000));
  assertClose(level.groundM * FEET, 1000, 0.01, "level ground");
  assertClose(level.steepestGradePercent, 0, 1e-6, "level grade");
});

test("a buried line adds end allowances and waste, and reports voltage drop", function () {
  const line = { type: "secondary", isBuried: true, points: lineEast(-200, 1000), electrical: { volts: 240, amps: 48, conductorId: "al-4/0" } };
  const measured = quantities.measureLine(makeSlope(0), line, [], PLAN_SETTINGS);
  assertClose(measured.trenchFt, 1000, 0.01, "trench");
  assertClose(measured.conduitFt, (1000 + 2 * 5) * 1.05, 0.02, "conduit: ground plus two ends, plus waste");
  assertClose(measured.circuitFt, 1000 + 2 * 5 + 2 * 10, 0.02, "electrical length");
  assertClose(measured.cableFt, 1030 * 1.05, 0.02, "cable to buy");
  const ohmsPerKft = quantities.findConductor("al-4/0").ohmsPerKft;
  assertClose(measured.voltage.dropVolts, 2 * 1.03 * ohmsPerKft * 48, 0.01, "drop in volts");
  assertClose(measured.voltage.dropPercent, measured.voltage.dropVolts / 240 * 100, 1e-9, "drop in percent");
});

test("voltage drop counts the way out and back", function () {
  const drop = quantities.voltageDrop(1000, 240, 48, 0.1);
  assertClose(drop.dropVolts, 9.6, 1e-9, "2 x 1 kft x 0.1 ohm x 48 A");
  assertClose(drop.dropPercent, 4, 1e-9, "of 240 V");
});

test("poles are spaced within the longest span and corners are counted", function () {
  const straight = quantities.placePoles(lineEast(0, 1000), 290);
  assert.equal(straight.count, 4, "1,000 ft at 290 ft spans");
  assert.equal(straight.corners, 0);
  const bent = quantities.placePoles([{ eastM: 0, southM: 0 }, { eastM: 500 / FEET, southM: 0 }, { eastM: 500 / FEET, southM: 200 / FEET }], 290);
  assert.equal(bent.count, 3, "two spans, then one");
  assert.equal(bent.corners, 1);
});

test("an overhead line measures wire from pole to pole and adds guys at corners", function () {
  const line = { type: "overhead", isOverhead: true, points: [{ eastM: -100, southM: 0 }, { eastM: -100 + 500 / FEET, southM: 0 }, { eastM: -100 + 500 / FEET, southM: 200 / FEET }] };
  const measured = quantities.measureLine(makeSlope(0), line, [], PLAN_SETTINGS);
  assert.equal(measured.poles.count, 3);
  assert.equal(measured.guys, 2, "two guys for the one corner");
  assert.equal(measured.trenchFt, 0);
  assertClose(measured.cableFt, 700 * 1.05, 0.05, "wire on level ground, plus waste");
});

test("property line crossings are counted", function () {
  const fence = [{ eastM: 50, southM: -100 }, { eastM: 50, southM: 100 }];
  const farFence = [{ eastM: 900, southM: -100 }, { eastM: 900, southM: 100 }];
  assert.equal(quantities.countCrossings(lineEast(0, 1000), [fence, farFence]), 1);
});

/* ---------- route plan: totals and costs ---------- */

test("scenario totals and costs add up, with the transformer priced by line type", function () {
  const buriedLine = { type: "trench", isBuried: true, points: lineEast(-200, 1000) };
  const overheadLine = { type: "overhead", isOverhead: true, points: lineEast(-200, 1000) };
  const terrain = makeSlope(0);
  const rates = costs.DEFAULT_RATES;

  const buried = costs.totalsOf([{ type: "trench", measured: quantities.measureLine(terrain, buriedLine, [], PLAN_SETTINGS), clearance: null }], 1);
  assertClose(buried.utilityCableFt, 1030 * 1.05, 0.02, "utility cable");
  assert.equal(buried.poles, 0);
  const buriedPrice = costs.priceOf(buried, rates);
  const expected = buried.trenchFt * rates.trenchingPerFt + buried.conduitFt * rates.conduitPerFt + buried.utilityCableFt * rates.utilityCablePerFt + rates.padTransformer;
  assertClose(buriedPrice.total, expected, 0.01, "buried total with a pad-mount transformer");
  assert.equal(buriedPrice.items.some(function (item) { return item.label === "New poles"; }), false, "nothing listed that is not bought");

  const overhead = costs.totalsOf([{ type: "overhead", measured: quantities.measureLine(terrain, overheadLine, [], PLAN_SETTINGS), clearance: null }], 1);
  assert.equal(overhead.poles, 4);
  assertClose(costs.priceOf(overhead, rates).total, 4 * rates.polePerEach + rates.poleTransformer, 0.01, "overhead total with a pole-mount transformer");
  assert.equal(costs.formatDollars(36070.4), "$36,070");
});

test("trees too close are counted once across lines, and property lines carry no materials", function () {
  const tree = { id: "tree-1" };
  const measured = quantities.measureLine(makeSlope(0), { type: "boundary", points: lineEast(0, 500) }, [], PLAN_SETTINGS);
  const near = { conflicts: [{ tree: tree }], nearest: { canopyFt: 4 } };
  const alsoNear = { conflicts: [{ tree: tree }], nearest: { canopyFt: 7 } };
  const totals = costs.totalsOf([
    { type: "trench", measured: quantities.measureLine(makeSlope(0), { type: "trench", isBuried: true, points: lineEast(0, 500) }, [], PLAN_SETTINGS), clearance: near },
    { type: "secondary", measured: quantities.measureLine(makeSlope(0), { type: "secondary", isBuried: true, points: lineEast(0, 300) }, [], PLAN_SETTINGS), clearance: alsoNear },
    { type: "boundary", measured: measured, clearance: null }
  ], 0);
  assert.equal(totals.treesTooClose, 1);
  assert.equal(totals.closestCanopyFt, 4);
  assertClose(totals.trenchFt, 800, 0.02, "the property line adds no trench");
});

/* ---------- sample plan ---------- */

test("the sample plan is a complete plan near its place", function () {
  const windowObject = {};
  const sandbox = { window: windowObject };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(REPO_FOLDER, "samples", "central-park.js"), "utf8"), sandbox, { filename: "central-park.js" });
  const sample = windowObject.SolarLidar.samplePlan;
  const points = sample.trees.slice();
  assert.ok(sample.trees.length > 0, "has trees");
  assert.ok(sample.trees.every(function (tree) { return tree.id && tree.canopyDiameterFt > 0; }), "every tree has a canopy size");
  assert.ok(sample.scenarios.some(function (scenario) { return scenario.id === sample.activeScenarioId; }), "the active scenario exists");
  for (const scenario of sample.scenarios) {
    for (const feature of scenario.features) {
      assert.ok(["trench", "secondary", "overhead", "boundary", "transformer", "marker"].includes(feature.type), "known line or point type");
      points.push(...feature.points);
    }
  }
  // Everything lies within the 2 km area of the "Central Park, New York, NY" place.
  const place = { latitude: 40.7812, longitude: -73.9665 };
  for (const point of points) {
    const offset = ground.metersFromLatLon(place, point.latitude, point.longitude);
    assert.ok(Math.abs(offset.eastM) < 1000 && Math.abs(offset.southM) < 1000, "point inside the area");
  }
  for (const key of Object.keys(costs.DEFAULT_RATES)) {
    assert.ok(isFinite(sample.rates[key]), "rate " + key);
  }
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
