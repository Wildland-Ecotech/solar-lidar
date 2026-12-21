/* Terrain shadow calculation, run in a background worker so the page stays responsive.

   Browsers refuse to start a worker from a separate file when the page is opened
   from disk. The worker code is therefore one self-contained function; map-layers.js
   turns its source text into a worker at runtime. Nothing outside the function is
   visible inside it.

   Method: for one sun position, lines of cells are visited one after another,
   starting at the grid edge nearest the sun and moving away from it. Each line
   carries a "shadow height": the height below which a point is in shadow. Moving
   one line away from the sun, the shadow height drops by the sun's slope, and it
   is raised again wherever the ground is higher. One pass over the grid gives the
   shadow of every cell, however far away the ridge casting it. */
(function (app) {
  "use strict";

  app.shadowWorkerSource = function shadowWorkerMain() {
    const DEG_TO_RAD = Math.PI / 180;
    const NO_SHADOW = -1e9; // shadow height where nothing blocks the sun

    let pyramid = [];                 // the grid at full resolution, then repeatedly halved
    let surround = null;              // coarse wider grid, or null
    let surroundShadowHeights = null; // shadow height of every surround cell, for the current sun
    let observerHeight = 2;           // meters above ground where light is tested
    let cancelledMapId = 0;           // maps with this id or lower stop early

    /**
     * One shadow pass over a grid for one sun position.
     *
     * @param {object} grid elevations, columns, rows, cellWidthM, cellHeightM
     * @param {number} sunElevationDeg
     * @param {number} sunAzimuthDeg clockwise from north
     * @param {object} outputs any of:
     *   shadowHeights (Float32Array): receives the incoming shadow height per cell
     *   litMask (Uint8Array): receives 0 (shadow) to 255 (sun), soft over one meter
     *   accumulator (Float32Array) with weight: weight is added to every sunlit cell
     *   boundary (function(column, row)): shadow height entering at the grid edge
     */
    function sweep(grid, sunElevationDeg, sunAzimuthDeg, outputs) {
      const elevations = grid.elevations;
      const columns = grid.columns;
      const rows = grid.rows;
      const sunSlope = Math.tan(sunElevationDeg * DEG_TO_RAD);

      // Direction toward the sun in cells. Columns run east, rows run south.
      const towardSunColumns = Math.sin(sunAzimuthDeg * DEG_TO_RAD) / grid.cellWidthM;
      const towardSunRows = -Math.cos(sunAzimuthDeg * DEG_TO_RAD) / grid.cellHeightM;

      // Lines are grid columns when the sun is more east-west, grid rows otherwise.
      const linesAreColumns = Math.abs(towardSunColumns) >= Math.abs(towardSunRows);
      const lineCount = linesAreColumns ? columns : rows;
      const cellsPerLine = linesAreColumns ? rows : columns;
      const sunAtHighIndex = (linesAreColumns ? towardSunColumns : towardSunRows) > 0;
      const strideAlongLine = linesAreColumns ? columns : 1; // array step between neighbors on a line

      // A ray toward the sun crosses the previous line this many cells to the side.
      const sideShift = linesAreColumns
        ? towardSunRows / Math.abs(towardSunColumns)
        : towardSunColumns / Math.abs(towardSunRows);
      // Ground distance between two lines along the ray, times the sun's slope.
      const heightDropPerLine = (linesAreColumns
        ? Math.hypot(grid.cellWidthM, sideShift * grid.cellHeightM)
        : Math.hypot(grid.cellHeightM, sideShift * grid.cellWidthM)) * sunSlope;

      // The side shift is fractional, so the previous line is read by interpolation.
      const shiftWhole = Math.floor(sideShift);
      const shiftFraction = sideShift - shiftWhole;
      const shiftRemainder = 1 - shiftFraction;
      // Cells whose ray stays inside the grid; the rest take their shadow from the boundary.
      const firstInside = Math.max(0, -shiftWhole);
      const lastInside = Math.min(cellsPerLine - 1, cellsPerLine - 1 - shiftWhole - (shiftFraction > 0 ? 1 : 0));

      const shadowHeights = outputs.shadowHeights || null;
      const litMask = outputs.litMask || null;
      const accumulator = outputs.accumulator || null;
      const weight = outputs.weight || 0;
      const boundary = outputs.boundary || null;

      // Shadow height along the previous and the current line (max of ground and shadow).
      let previousLine = new Float32Array(cellsPerLine + 1);
      let currentLine = new Float32Array(cellsPerLine + 1);

      for (let step = 0; step < lineCount; step++) {
        const line = sunAtHighIndex ? lineCount - 1 - step : step;
        const lineStart = linesAreColumns ? line : line * columns;

        // A cell whose ray leaves the grid: its shadow comes from the surround, if any.
        const edgeCell = function (cell) {
          const index = lineStart + cell * strideAlongLine;
          const ground = elevations[index];
          const shadow = boundary
            ? boundary(linesAreColumns ? line : cell, linesAreColumns ? cell : line)
            : NO_SHADOW;
          const clearance = ground + observerHeight - shadow;
          if (shadowHeights) {
            shadowHeights[index] = shadow;
          }
          if (litMask) {
            litMask[index] = clearance <= 0 ? 0 : clearance >= 1 ? 255 : clearance * 255;
          }
          if (accumulator && clearance > 0) {
            accumulator[index] += weight;
          }
          currentLine[cell] = ground > shadow ? ground : shadow;
        };

        if (step === 0) {
          for (let cell = 0; cell < cellsPerLine; cell++) {
            edgeCell(cell);
          }
        } else {
          for (let cell = 0; cell < firstInside; cell++) {
            edgeCell(cell);
          }
          for (let cell = Math.max(firstInside, lastInside + 1); cell < cellsPerLine; cell++) {
            edgeCell(cell);
          }
          // Inside cells: three copies of the same loop, one per output, to keep the hot path short.
          if (accumulator) {
            for (let cell = firstInside, index = lineStart + firstInside * strideAlongLine; cell <= lastInside; cell++, index += strideAlongLine) {
              const ground = elevations[index];
              const shadow = previousLine[cell + shiftWhole] * shiftRemainder + previousLine[cell + shiftWhole + 1] * shiftFraction - heightDropPerLine;
              if (ground + observerHeight > shadow) {
                accumulator[index] += weight;
              }
              currentLine[cell] = ground > shadow ? ground : shadow;
            }
          } else if (litMask) {
            for (let cell = firstInside, index = lineStart + firstInside * strideAlongLine; cell <= lastInside; cell++, index += strideAlongLine) {
              const ground = elevations[index];
              const shadow = previousLine[cell + shiftWhole] * shiftRemainder + previousLine[cell + shiftWhole + 1] * shiftFraction - heightDropPerLine;
              const clearance = ground + observerHeight - shadow;
              litMask[index] = clearance <= 0 ? 0 : clearance >= 1 ? 255 : clearance * 255;
              currentLine[cell] = ground > shadow ? ground : shadow;
            }
          } else {
            for (let cell = firstInside, index = lineStart + firstInside * strideAlongLine; cell <= lastInside; cell++, index += strideAlongLine) {
              const ground = elevations[index];
              const shadow = previousLine[cell + shiftWhole] * shiftRemainder + previousLine[cell + shiftWhole + 1] * shiftFraction - heightDropPerLine;
              shadowHeights[index] = shadow;
              currentLine[cell] = ground > shadow ? ground : shadow;
            }
          }
        }

        // One spare entry at the end keeps the interpolation in bounds.
        currentLine[cellsPerLine] = currentLine[cellsPerLine - 1];
        const swap = previousLine;
        previousLine = currentLine;
        currentLine = swap;
      }
    }

    /**
     * Boundary function for a detailed grid: the shadow height arriving from the
     * coarse surround, interpolated at the position of a detailed cell.
     */
    function boundaryFromSurround(grid) {
      if (!surround) {
        return null;
      }
      const surroundColumns = surround.columns;
      const surroundRows = surround.rows;
      return function (column, row) {
        // Both grids share a center; convert the detailed cell to surround cell coordinates.
        const x = (column + 0.5 - grid.columns / 2) * grid.cellWidthM / surround.cellWidthM + surroundColumns / 2 - 0.5;
        const y = (row + 0.5 - grid.rows / 2) * grid.cellHeightM / surround.cellHeightM + surroundRows / 2 - 0.5;
        if (x < 0 || y < 0 || x > surroundColumns - 1 || y > surroundRows - 1) {
          return NO_SHADOW;
        }
        const x0 = x | 0;
        const y0 = y | 0;
        const x1 = x0 < surroundColumns - 1 ? x0 + 1 : x0;
        const y1 = y0 < surroundRows - 1 ? y0 + 1 : y0;
        const fractionX = x - x0;
        const fractionY = y - y0;
        const topLeft = surroundShadowHeights[y0 * surroundColumns + x0];
        const topRight = surroundShadowHeights[y0 * surroundColumns + x1];
        const bottomLeft = surroundShadowHeights[y1 * surroundColumns + x0];
        const bottomRight = surroundShadowHeights[y1 * surroundColumns + x1];
        return (topLeft + (topRight - topLeft) * fractionX) * (1 - fractionY) +
          (bottomLeft + (bottomRight - bottomLeft) * fractionX) * fractionY;
      };
    }

    /** Shadow pass over the surround first, then over the detailed grid fed by it. */
    function shade(grid, sunElevationDeg, sunAzimuthDeg, outputs) {
      if (surround) {
        sweep(surround, sunElevationDeg, sunAzimuthDeg, { shadowHeights: surroundShadowHeights });
      }
      outputs.boundary = boundaryFromSurround(grid);
      sweep(grid, sunElevationDeg, sunAzimuthDeg, outputs);
    }

    /**
     * Add up many sun positions into one map, reporting progress and pausing
     * regularly so a cancel message can arrive.
     * sunSamples holds [elevation, azimuth, weight] triples.
     */
    async function runMap(message) {
      const grid = pyramid[message.level];
      const accumulator = new Float32Array(grid.columns * grid.rows);
      const sunSamples = message.sunSamples;
      let lastPause = Date.now();
      for (let offset = 0; offset < sunSamples.length; offset += 3) {
        shade(grid, sunSamples[offset], sunSamples[offset + 1], { accumulator: accumulator, weight: sunSamples[offset + 2] });
        if (Date.now() - lastPause > 60) {
          postMessage({ type: "mapProgress", fraction: (offset + 3) / sunSamples.length, id: message.id });
          await new Promise(function (resolve) { setTimeout(resolve, 0); });
          if (cancelledMapId >= message.id) {
            return;
          }
          lastPause = Date.now();
        }
      }
      postMessage({ type: "map", values: accumulator, id: message.id, columns: grid.columns, rows: grid.rows, level: message.level }, [accumulator.buffer]);
    }

    /** Half-resolution copy of a grid: each cell is the mean of a 2 x 2 block. */
    function halve(grid) {
      const columns = grid.columns >> 1;
      const rows = grid.rows >> 1;
      const elevations = new Float32Array(columns * rows);
      const source = grid.elevations;
      const sourceColumns = grid.columns;
      for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
          const index = 2 * row * sourceColumns + 2 * column;
          elevations[row * columns + column] = (source[index] + source[index + 1] + source[index + sourceColumns] + source[index + sourceColumns + 1]) * 0.25;
        }
      }
      return {
        elevations: elevations,
        columns: columns,
        rows: rows,
        cellWidthM: grid.cellWidthM * grid.columns / columns,
        cellHeightM: grid.cellHeightM * grid.rows / rows
      };
    }

    /* Messages from the page:
         init   - terrain grids; answered with "ready"
         live   - one sun position; answered with "live" and a lit mask
         map    - many sun positions; answered with "mapProgress" and then "map"
         cancel - stop maps up to the given id */
    onmessage = function (event) {
      const message = event.data;
      if (message.type === "init") {
        observerHeight = message.observerHeightM;
        let grid = message.grid;
        pyramid = [grid];
        while (Math.max(grid.columns, grid.rows) > 256) {
          grid = halve(grid);
          pyramid.push(grid);
        }
        surround = message.surround || null;
        surroundShadowHeights = surround ? new Float32Array(surround.columns * surround.rows) : null;
        postMessage({ type: "ready" });
      } else if (message.type === "live") {
        const grid = pyramid[message.level];
        const litMask = new Uint8Array(grid.columns * grid.rows);
        shade(grid, message.sunElevation, message.sunAzimuth, { litMask: litMask });
        postMessage({ type: "live", litMask: litMask, id: message.id, columns: grid.columns, rows: grid.rows, level: message.level }, [litMask.buffer]);
      } else if (message.type === "map") {
        runMap(message);
      } else if (message.type === "cancel") {
        cancelledMapId = message.id;
      }
    };
  };
})(window.SolarLidar = window.SolarLidar || {});
