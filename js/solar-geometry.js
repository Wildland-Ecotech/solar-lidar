/* Sun position, clear-sky irradiance and date helpers. Pure math, no page access. */
(function (app) {
  "use strict";

  const DEG_TO_RAD = app.DEG_TO_RAD;
  const RAD_TO_DEG = app.RAD_TO_DEG;
  // Dates are plain day-of-year numbers; a fixed non-leap year turns them into calendar dates.
  const REFERENCE_YEAR = 2027;
  const SOLAR_CONSTANT = 1353; // W/m2 above the atmosphere

  function clampToUnit(value) {
    return Math.max(-1, Math.min(1, value));
  }

  /**
   * Position of the sun, from the NOAA solar calculator equations.
   *
   * @param {number} dayOfYear 1 to 365
   * @param {number} localMinutes minutes after local standard midnight
   * @param {number} latitudeDeg
   * @param {number} longitudeDeg east positive
   * @param {number} utcOffsetHours standard time zone, e.g. -7
   * @returns {{elevation: number, azimuth: number}} degrees; elevation above the
   *   horizon, azimuth clockwise from north
   */
  function sunPosition(dayOfYear, localMinutes, latitudeDeg, longitudeDeg, utcOffsetHours) {
    const utcMinutes = localMinutes - utcOffsetHours * 60;
    const julianDay = Date.UTC(REFERENCE_YEAR, 0, dayOfYear) / 864e5 + 2440587.5 + utcMinutes / 1440;
    const julianCentury = (julianDay - 2451545) / 36525; // T

    const meanLongitudeDeg = (280.46646 + julianCentury * (36000.76983 + julianCentury * 0.0003032)) % 360; // L0
    const meanAnomaly = (357.52911 + julianCentury * (35999.05029 - 0.0001537 * julianCentury)) * DEG_TO_RAD; // M
    const orbitEccentricity = 0.016708634 - julianCentury * (0.000042037 + 0.0000001267 * julianCentury); // e
    const equationOfCenterDeg = // C
      Math.sin(meanAnomaly) * (1.914602 - julianCentury * (0.004817 + 0.000014 * julianCentury)) +
      Math.sin(2 * meanAnomaly) * (0.019993 - 0.000101 * julianCentury) +
      Math.sin(3 * meanAnomaly) * 0.000289;
    const moonNode = (125.04 - 1934.136 * julianCentury) * DEG_TO_RAD; // omega, for nutation
    const apparentLongitude = (meanLongitudeDeg + equationOfCenterDeg - 0.00569 - 0.00478 * Math.sin(moonNode)) * DEG_TO_RAD; // lambda
    const obliquity = // epsilon, tilt of Earth's axis
      (23 + (26 + (21.448 - julianCentury * (46.815 + julianCentury * (0.00059 - julianCentury * 0.001813))) / 60) / 60 +
        0.00256 * Math.cos(moonNode)) * DEG_TO_RAD;
    const declination = Math.asin(Math.sin(obliquity) * Math.sin(apparentLongitude)); // delta

    // Equation of time: minutes by which sundial time runs ahead of clock time.
    const halfObliquityTanSquared = Math.tan(obliquity / 2) ** 2; // y
    const meanLongitude = meanLongitudeDeg * DEG_TO_RAD;
    const equationOfTimeMinutes = 4 * RAD_TO_DEG * (
      halfObliquityTanSquared * Math.sin(2 * meanLongitude) -
      2 * orbitEccentricity * Math.sin(meanAnomaly) +
      4 * orbitEccentricity * halfObliquityTanSquared * Math.sin(meanAnomaly) * Math.cos(2 * meanLongitude) -
      0.5 * halfObliquityTanSquared * halfObliquityTanSquared * Math.sin(4 * meanLongitude) -
      1.25 * orbitEccentricity * orbitEccentricity * Math.sin(2 * meanAnomaly));

    const trueSolarMinutes = (((utcMinutes + equationOfTimeMinutes + 4 * longitudeDeg) % 1440) + 1440) % 1440;
    const hourAngle = (trueSolarMinutes / 4 - 180) * DEG_TO_RAD; // negative before solar noon
    const latitude = latitudeDeg * DEG_TO_RAD;

    const cosZenith = Math.sin(latitude) * Math.sin(declination) + Math.cos(latitude) * Math.cos(declination) * Math.cos(hourAngle);
    const zenith = Math.acos(clampToUnit(cosZenith));
    const azimuthFromSouthDeg = Math.acos(clampToUnit(
      (Math.sin(latitude) * cosZenith - Math.sin(declination)) / (Math.cos(latitude) * Math.sin(zenith) || 1e-9))) * RAD_TO_DEG;
    const azimuth = hourAngle > 0 ? (azimuthFromSouthDeg + 180) % 360 : (540 - azimuthFromSouthDeg) % 360;

    return { elevation: 90 - zenith * RAD_TO_DEG, azimuth: azimuth };
  }

  /**
   * Direct beam strength on a surface facing the sun, clear sky, W/m2.
   * Uses the Kasten-Young air mass and an altitude correction.
   *
   * @param {number} sunElevationDeg
   * @param {number} altitudeKm ground elevation
   */
  function directNormalIrradiance(sunElevationDeg, altitudeKm) {
    if (sunElevationDeg <= 0) {
      return 0;
    }
    const airMass = 1 / (Math.sin(sunElevationDeg * DEG_TO_RAD) + 0.50572 * Math.pow(sunElevationDeg + 6.07995, -1.6364));
    return SOLAR_CONSTANT * ((1 - 0.14 * altitudeKm) * Math.pow(0.7, Math.pow(airMass, 0.678)) + 0.14 * altitudeKm);
  }

  /**
   * Unit vector pointing out of a panel's face.
   * @param {number} tiltDeg from horizontal
   * @param {number} azimuthDeg direction the panel faces, clockwise from north
   * @returns {number[]} [east, north, up]
   */
  function panelNormal(tiltDeg, azimuthDeg) {
    const tilt = tiltDeg * DEG_TO_RAD;
    const azimuth = azimuthDeg * DEG_TO_RAD;
    return [Math.sin(tilt) * Math.sin(azimuth), Math.sin(tilt) * Math.cos(azimuth), Math.cos(tilt)];
  }

  /** Calendar date of a day-of-year number. */
  function dateOfDay(dayOfYear) {
    return new Date(Date.UTC(REFERENCE_YEAR, 0, dayOfYear));
  }

  /** Day of year as text, e.g. "Dec 21". */
  function formatDay(dayOfYear) {
    const date = dateOfDay(dayOfYear);
    return app.MONTH_NAMES[date.getUTCMonth()] + " " + date.getUTCDate();
  }

  /** Month index, 0 to 11, of a day of year. */
  function monthOfDay(dayOfYear) {
    return dateOfDay(dayOfYear).getUTCMonth();
  }

  /** Minutes after midnight as "HH:MM". */
  function formatClock(minutes) {
    return String(Math.floor(minutes / 60)).padStart(2, "0") + ":" + String(Math.round(minutes % 60)).padStart(2, "0");
  }

  app.solar = {
    sunPosition: sunPosition,
    directNormalIrradiance: directNormalIrradiance,
    panelNormal: panelNormal,
    formatDay: formatDay,
    monthOfDay: monthOfDay,
    formatClock: formatClock
  };
})(window.SolarLidar = window.SolarLidar || {});
