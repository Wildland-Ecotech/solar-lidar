/* Ground positions and plan distances. Pure math, no page access.

   Three ways of naming a point on the ground are used in the page:
     - latitude and longitude, for anything saved
     - meters east and south of the terrain center, for distances
     - terrain texture coordinates (u, v), each 0 to 1, u west to east and v north to south
   Distances here are horizontal ("plan") distances, as on a map. */
(function (app) {
  "use strict";

  const DEG_TO_RAD = app.DEG_TO_RAD;
  const METERS_PER_DEGREE_LATITUDE = 110574;
  const METERS_PER_DEGREE_LONGITUDE_AT_EQUATOR = 111320;

  /** Meters east and south of the terrain center for a latitude and longitude. */
  function metersFromLatLon(terrain, latitude, longitude) {
    return {
      eastM: (longitude - terrain.longitude) * METERS_PER_DEGREE_LONGITUDE_AT_EQUATOR * Math.cos(terrain.latitude * DEG_TO_RAD),
      southM: (terrain.latitude - latitude) * METERS_PER_DEGREE_LATITUDE
    };
  }

  /** Latitude and longitude of a point given in meters east and south of the terrain center. */
  function latLonFromMeters(terrain, eastM, southM) {
    return {
      latitude: terrain.latitude - southM / METERS_PER_DEGREE_LATITUDE,
      longitude: terrain.longitude + eastM / (METERS_PER_DEGREE_LONGITUDE_AT_EQUATOR * Math.cos(terrain.latitude * DEG_TO_RAD))
    };
  }

  /** Latitude and longitude of a terrain texture coordinate. */
  function latLonFromUv(terrain, u, v) {
    return latLonFromMeters(terrain,
      (u - 0.5) * terrain.columns * terrain.cellWidthM,
      (v - 0.5) * terrain.rows * terrain.cellHeightM);
  }

  /** Terrain texture coordinate of a latitude and longitude. Values outside 0 to 1 lie off the terrain. */
  function uvFromLatLon(terrain, latitude, longitude) {
    const ground = metersFromLatLon(terrain, latitude, longitude);
    return {
      u: ground.eastM / (terrain.columns * terrain.cellWidthM) + 0.5,
      v: ground.southM / (terrain.rows * terrain.cellHeightM) + 0.5
    };
  }

  /**
   * Closest point on a segment to a point. All arguments are { eastM, southM }.
   * @returns {{distanceM: number, eastM: number, southM: number}}
   */
  function closestOnSegment(point, start, end) {
    const alongEast = end.eastM - start.eastM;
    const alongSouth = end.southM - start.southM;
    const lengthSquared = alongEast * alongEast + alongSouth * alongSouth;
    // Position along the segment, 0 at the start and 1 at the end, held inside the segment.
    let fraction = lengthSquared
      ? ((point.eastM - start.eastM) * alongEast + (point.southM - start.southM) * alongSouth) / lengthSquared
      : 0;
    fraction = Math.max(0, Math.min(1, fraction));
    const eastM = start.eastM + fraction * alongEast;
    const southM = start.southM + fraction * alongSouth;
    return { distanceM: Math.hypot(point.eastM - eastM, point.southM - southM), eastM: eastM, southM: southM };
  }

  /**
   * Closest point on a line of several segments to a point.
   * @param {object} point { eastM, southM }
   * @param {object[]} linePoints two or more { eastM, southM }; one point is treated as a dot
   * @returns {{distanceM: number, eastM: number, southM: number}}
   */
  function closestOnLine(point, linePoints) {
    if (linePoints.length === 1) {
      return closestOnSegment(point, linePoints[0], linePoints[0]);
    }
    let best = { distanceM: Infinity, eastM: 0, southM: 0 };
    for (let index = 0; index < linePoints.length - 1; index++) {
      const candidate = closestOnSegment(point, linePoints[index], linePoints[index + 1]);
      if (candidate.distanceM < best.distanceM) {
        best = candidate;
      }
    }
    return best;
  }

  /** Horizontal length of a line of { eastM, southM } points, meters. */
  function lineLength(linePoints) {
    let lengthM = 0;
    for (let index = 0; index < linePoints.length - 1; index++) {
      lengthM += Math.hypot(linePoints[index + 1].eastM - linePoints[index].eastM, linePoints[index + 1].southM - linePoints[index].southM);
    }
    return lengthM;
  }

  app.ground = {
    FEET_PER_METER: 3.28084,
    metersFromLatLon: metersFromLatLon,
    latLonFromMeters: latLonFromMeters,
    latLonFromUv: latLonFromUv,
    uvFromLatLon: uvFromLatLon,
    closestOnSegment: closestOnSegment,
    closestOnLine: closestOnLine,
    lineLength: lineLength
  };
})(window.SolarLidar = window.SolarLidar || {});
