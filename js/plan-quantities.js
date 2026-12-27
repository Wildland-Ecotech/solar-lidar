/* Quantities for a planned line: ground length over the terrain, trench, conduit
   and cable to buy, poles and guy wires, property lines crossed, and voltage drop.
   Pure calculation on the terrain grid and the plan; no page access. */
(function (app) {
  "use strict";

  const ground = app.ground;
  const FEET_PER_METER = ground.FEET_PER_METER;
  const SAMPLE_STEP_M = 2;            // spacing of elevation samples along a line; finer steps add lidar noise to the length
  const GRADE_WINDOW_SAMPLES = 5;     // grade is measured over this many samples (10 m), not cell to cell
  const CORNER_THRESHOLD_DEG = 5;     // a pole where the line turns more than this needs guy wires
  const GUYS_PER_CORNER = 2;

  /**
   * Conductors offered for voltage drop. Resistance is the DC value at 75 °C in
   * ohms per 1,000 ft, from NEC Chapter 9, Table 8. A planning figure only.
   */
  const CONDUCTORS = [
    { id: "al-2", name: "#2 aluminum", ohmsPerKft: 0.319 },
    { id: "al-1/0", name: "1/0 aluminum", ohmsPerKft: 0.201 },
    { id: "al-2/0", name: "2/0 aluminum", ohmsPerKft: 0.159 },
    { id: "al-4/0", name: "4/0 aluminum", ohmsPerKft: 0.100 },
    { id: "al-250", name: "250 kcmil aluminum", ohmsPerKft: 0.0847 },
    { id: "al-350", name: "350 kcmil aluminum", ohmsPerKft: 0.0605 },
    { id: "al-500", name: "500 kcmil aluminum", ohmsPerKft: 0.0424 },
    { id: "cu-10", name: "#10 copper", ohmsPerKft: 1.24 },
    { id: "cu-8", name: "#8 copper", ohmsPerKft: 0.778 },
    { id: "cu-6", name: "#6 copper", ohmsPerKft: 0.491 },
    { id: "cu-4", name: "#4 copper", ohmsPerKft: 0.308 },
    { id: "cu-2", name: "#2 copper", ohmsPerKft: 0.194 }
  ];

  function findConductor(id) {
    return CONDUCTORS.find(function (conductor) { return conductor.id === id; }) || CONDUCTORS[3];
  }

  /**
   * Length of a line over the ground, following every rise and dip of the terrain.
   * A map shows horizontal distance; trench, conduit and cable follow the slope and are longer.
   *
   * @param {object} terrain
   * @param {object[]} linePoints { eastM, southM } points
   * @returns {{mapM: number, groundM: number, steepestGradePercent: number}}
   */
  function measureGroundLength(terrain, linePoints) {
    let mapM = 0;
    let groundM = 0;
    const distances = [0];  // map distance of every sample from the start
    const elevations = [ground.elevationAt(terrain, linePoints[0].eastM, linePoints[0].southM)];
    for (let index = 0; index < linePoints.length - 1; index++) {
      const start = linePoints[index];
      const end = linePoints[index + 1];
      const segmentM = Math.hypot(end.eastM - start.eastM, end.southM - start.southM);
      const steps = Math.max(1, Math.ceil(segmentM / SAMPLE_STEP_M));
      for (let step = 1; step <= steps; step++) {
        const fraction = step / steps;
        const elevation = ground.elevationAt(terrain, start.eastM + (end.eastM - start.eastM) * fraction, start.southM + (end.southM - start.southM) * fraction);
        const stepM = segmentM / steps;
        const rise = elevation - elevations[elevations.length - 1];
        groundM += Math.hypot(stepM, rise);
        mapM += stepM;
        distances.push(mapM);
        elevations.push(elevation);
      }
    }
    let steepestGrade = 0;
    for (let index = GRADE_WINDOW_SAMPLES; index < elevations.length; index++) {
      const run = distances[index] - distances[index - GRADE_WINDOW_SAMPLES];
      if (run > 0) {
        steepestGrade = Math.max(steepestGrade, Math.abs(elevations[index] - elevations[index - GRADE_WINDOW_SAMPLES]) / run);
      }
    }
    return { mapM: mapM, groundM: groundM, steepestGradePercent: steepestGrade * 100 };
  }

  /**
   * Poles for an overhead line. The first point is taken as the existing line or
   * pole; every later corner gets a pole, with more between corners wherever a
   * span would exceed the longest allowed.
   *
   * @param {object[]} linePoints { eastM, southM } points
   * @param {number} maxSpanFt
   * @returns {{count: number, corners: number, spots: object[]}} spots are { eastM, southM }
   */
  function placePoles(linePoints, maxSpanFt) {
    const spots = [];
    let corners = 0;
    for (let index = 0; index < linePoints.length - 1; index++) {
      const start = linePoints[index];
      const end = linePoints[index + 1];
      const segmentFt = Math.hypot(end.eastM - start.eastM, end.southM - start.southM) * FEET_PER_METER;
      const spans = Math.max(1, Math.ceil(segmentFt / maxSpanFt - 1e-9));
      for (let span = 1; span <= spans; span++) {
        spots.push({
          eastM: start.eastM + (end.eastM - start.eastM) * span / spans,
          southM: start.southM + (end.southM - start.southM) * span / spans
        });
      }
      if (index > 0) {
        const before = linePoints[index - 1];
        let turn = Math.abs(Math.atan2(end.southM - start.southM, end.eastM - start.eastM) - Math.atan2(start.southM - before.southM, start.eastM - before.eastM));
        if (turn > Math.PI) {
          turn = 2 * Math.PI - turn;
        }
        if (turn * app.RAD_TO_DEG > CORNER_THRESHOLD_DEG) {
          corners++;
        }
      }
    }
    return { count: spots.length, corners: corners, spots: spots };
  }

  /** True when segment a1-a2 crosses segment b1-b2. All points are { eastM, southM }. */
  function segmentsCross(a1, a2, b1, b2) {
    const side = function (p, q, r) {
      return (q.eastM - p.eastM) * (r.southM - p.southM) - (q.southM - p.southM) * (r.eastM - p.eastM);
    };
    const d1 = side(b1, b2, a1);
    const d2 = side(b1, b2, a2);
    const d3 = side(a1, a2, b1);
    const d4 = side(a1, a2, b2);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  }

  /** How many times a line crosses any of the property lines. Each argument holds { eastM, southM } points. */
  function countCrossings(linePoints, propertyLines) {
    let crossings = 0;
    for (const propertyLine of propertyLines) {
      for (let i = 0; i < linePoints.length - 1; i++) {
        for (let j = 0; j < propertyLine.length - 1; j++) {
          if (segmentsCross(linePoints[i], linePoints[i + 1], propertyLine[j], propertyLine[j + 1])) {
            crossings++;
          }
        }
      }
    }
    return crossings;
  }

  /**
   * Voltage drop of a two-wire run at full load.
   * drop = 2 x one-way length x resistance per foot x current; the 2 covers the way out and back.
   *
   * @returns {{dropVolts: number, dropPercent: number}}
   */
  function voltageDrop(oneWayFt, volts, amps, ohmsPerKft) {
    const dropVolts = 2 * oneWayFt / 1000 * ohmsPerKft * amps;
    return { dropVolts: dropVolts, dropPercent: volts > 0 ? dropVolts / volts * 100 : 0 };
  }

  /**
   * Everything to know about one planned line.
   *
   * @param {object} terrain
   * @param {object} line { type, isBuried, isOverhead, points: [{ eastM, southM }], electrical }
   * @param {object[]} propertyLines other lines of type boundary, as { eastM, southM } arrays
   * @param {object} settings plan settings, see plan.js
   * @returns {object} lengths in feet:
   *   mapFt, groundFt, steepestGradePercent,
   *   trenchFt, conduitFt, cableFt (purchase lengths, with end allowances and waste),
   *   circuitFt (one-way electrical length, no waste),
   *   poles { count, corners, spots } and guys for overhead lines,
   *   crossings, and voltage { dropVolts, dropPercent, conductor } when the line has electrical values
   */
  function measureLine(terrain, line, propertyLines, settings) {
    const length = measureGroundLength(terrain, line.points);
    const groundFt = length.groundM * FEET_PER_METER;
    const waste = 1 + settings.wastePercent / 100;
    const result = {
      mapFt: length.mapM * FEET_PER_METER,
      groundFt: groundFt,
      steepestGradePercent: length.steepestGradePercent,
      trenchFt: 0,
      conduitFt: 0,
      cableFt: 0,
      circuitFt: groundFt,
      poles: null,
      guys: 0,
      crossings: countCrossings(line.points, propertyLines),
      voltage: null
    };
    if (line.isBuried) {
      // Conduit runs past the trench at both ends for sweeps and risers; cable runs further, to the terminations.
      const conduitRunFt = groundFt + 2 * settings.conduitEndAllowanceFt;
      result.trenchFt = groundFt;
      result.conduitFt = conduitRunFt * waste;
      result.circuitFt = conduitRunFt + 2 * settings.cableEndAllowanceFt;
      result.cableFt = result.circuitFt * waste;
    } else if (line.isOverhead) {
      result.poles = placePoles(line.points, settings.maxPoleSpanFt);
      result.guys = result.poles.corners * GUYS_PER_CORNER;
      // Overhead wire runs straight from pole to pole, not along the ground between them.
      let wireM = 0;
      let from = line.points[0];
      for (const spot of result.poles.spots) {
        wireM += Math.hypot(
          Math.hypot(spot.eastM - from.eastM, spot.southM - from.southM),
          ground.elevationAt(terrain, spot.eastM, spot.southM) - ground.elevationAt(terrain, from.eastM, from.southM));
        from = spot;
      }
      result.circuitFt = wireM * FEET_PER_METER;
      result.cableFt = result.circuitFt * waste;
    }
    if (line.electrical) {
      const conductor = findConductor(line.electrical.conductorId);
      result.voltage = voltageDrop(result.circuitFt, line.electrical.volts, line.electrical.amps, conductor.ohmsPerKft);
      result.voltage.conductor = conductor;
    }
    return result;
  }

  app.planQuantities = {
    CONDUCTORS: CONDUCTORS,
    findConductor: findConductor,
    measureGroundLength: measureGroundLength,
    placePoles: placePoles,
    countCrossings: countCrossings,
    voltageDrop: voltageDrop,
    measureLine: measureLine
  };
})(window.SolarLidar = window.SolarLidar || {});
