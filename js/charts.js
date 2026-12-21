/* The two charts in the site report, drawn on 2D canvases:
   the terrain horizon with sun paths, and the monthly panel yield. */
(function (app) {
  "use strict";

  const byId = app.byId;
  const state = app.state;
  const solar = app.solar;

  // Plot margins in CSS pixels, shared by both charts.
  const MARGIN_LEFT = 30;
  const MARGIN_RIGHT = 8;
  const MARGIN_TOP = 8;
  const MARGIN_BOTTOM = 20;

  /** Current value of a theme color token such as "--accent". */
  function themeColor(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  /**
   * Size a canvas for sharp drawing on the current screen.
   * The height attribute in the markup is the design height in CSS pixels; it is
   * remembered in data-h because setting the pixel size overwrites the attribute.
   * @returns {Array} [context, width, height] in CSS pixels
   */
  function prepareCanvas(canvas) {
    const width = canvas.clientWidth || 300;
    let height = +canvas.getAttribute("data-h");
    if (!height) {
      canvas.setAttribute("data-h", canvas.getAttribute("height"));
      height = +canvas.getAttribute("height");
    }
    const pixelRatio = window.devicePixelRatio || 1;
    canvas.style.height = height + "px";
    canvas.width = Math.round(width * pixelRatio);
    canvas.height = Math.round(height * pixelRatio);
    const context = canvas.getContext("2d");
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.font = "11px IBM Plex Mono, monospace";
    return [context, width, height];
  }

  /**
   * Horizon chart: the terrain horizon from east through south to west as a
   * filled silhouette, with the sun's path on the solstices, the equinox and
   * the selected day. The sun is in shade wherever its path dips into the silhouette.
   */
  function drawHorizonChart() {
    const terrain = state.terrain;
    const [context, width, height] = prepareCanvas(byId("horizonChart"));
    const AZIMUTH_MIN = 45;
    const AZIMUTH_MAX = 315;
    const ELEVATION_MAX = 80;
    const xOf = function (azimuth) {
      return MARGIN_LEFT + (azimuth - AZIMUTH_MIN) / (AZIMUTH_MAX - AZIMUTH_MIN) * (width - MARGIN_LEFT - MARGIN_RIGHT);
    };
    const yOf = function (elevation) {
      return height - MARGIN_BOTTOM - elevation / ELEVATION_MAX * (height - MARGIN_BOTTOM - MARGIN_TOP);
    };

    context.clearRect(0, 0, width, height);
    context.strokeStyle = themeColor("--line");
    context.fillStyle = themeColor("--muted");
    context.lineWidth = 1;

    // Elevation grid lines and labels.
    for (const elevation of [0, 20, 40, 60, 80]) {
      context.beginPath();
      context.moveTo(MARGIN_LEFT, yOf(elevation));
      context.lineTo(width - MARGIN_RIGHT, yOf(elevation));
      context.stroke();
      context.textAlign = "right";
      context.fillText(elevation + "°", MARGIN_LEFT - 4, yOf(elevation) + 4);
    }
    // Compass ticks along the bottom.
    context.textAlign = "center";
    for (const [azimuth, text] of [[90, "E 90°"], [135, "SE"], [180, "S 180°"], [225, "SW"], [270, "W 270°"]]) {
      context.beginPath();
      context.moveTo(xOf(azimuth), yOf(0));
      context.lineTo(xOf(azimuth), yOf(0) + 4);
      context.stroke();
      context.fillText(text, xOf(azimuth), height - 5);
    }

    context.save();
    context.beginPath();
    context.rect(MARGIN_LEFT, MARGIN_TOP, width - MARGIN_LEFT - MARGIN_RIGHT, height - MARGIN_BOTTOM - MARGIN_TOP);
    context.clip();

    // Terrain silhouette.
    context.beginPath();
    context.moveTo(xOf(AZIMUTH_MIN), yOf(0));
    for (let azimuth = AZIMUTH_MIN; azimuth <= AZIMUTH_MAX; azimuth += 1) {
      context.lineTo(xOf(azimuth), yOf(Math.min(ELEVATION_MAX, app.site.horizonAt(azimuth))));
    }
    context.lineTo(xOf(AZIMUTH_MAX), yOf(0));
    context.closePath();
    context.fillStyle = themeColor("--muted");
    context.globalAlpha = 0.45;
    context.fill();
    context.globalAlpha = 1;

    // Sun path for one day, drawn only while the sun is up.
    const drawSunPath = function (dayOfYear, color, lineWidth) {
      context.beginPath();
      let penDown = false;
      for (let minute = 0; minute < 1440; minute += 6) {
        const sun = solar.sunPosition(dayOfYear, minute, terrain.latitude, terrain.longitude, state.utcOffsetHours);
        if (sun.elevation < 0) {
          penDown = false;
          continue;
        }
        if (penDown) {
          context.lineTo(xOf(sun.azimuth), yOf(sun.elevation));
        } else {
          context.moveTo(xOf(sun.azimuth), yOf(sun.elevation));
        }
        penDown = true;
      }
      context.strokeStyle = color;
      context.lineWidth = lineWidth;
      context.stroke();
    };
    drawSunPath(355, themeColor("--cold"), 1.5);
    drawSunPath(80, themeColor("--muted"), 1.5);
    drawSunPath(172, themeColor("--accent"), 1.5);
    drawSunPath(state.dayOfYear, themeColor("--ink"), 2.2);

    // The sun right now: yellow when it clears the horizon, gray when hidden.
    const sun = solar.sunPosition(state.dayOfYear, state.minuteOfDay, terrain.latitude, terrain.longitude, state.utcOffsetHours);
    if (sun.elevation > 0) {
      context.beginPath();
      context.arc(xOf(sun.azimuth), yOf(sun.elevation), 4.5, 0, 7);
      context.fillStyle = sun.elevation > app.site.horizonAt(sun.azimuth) ? "#ffc24a" : themeColor("--muted");
      context.fill();
      context.strokeStyle = themeColor("--ink");
      context.lineWidth = 1.2;
      context.stroke();
    }
    context.restore();
  }

  /** Monthly chart: daily yield per month, unobstructed bars behind shaded bars. */
  function drawMonthlyChart() {
    const monthly = state.monthlyYield;
    const [context, width, height] = prepareCanvas(byId("monthlyChart"));
    context.clearRect(0, 0, width, height);
    const largest = Math.max(...monthly.unobstructed, 0.1);
    const axisTop = Math.ceil(largest);
    const barSlot = (width - MARGIN_LEFT - MARGIN_RIGHT) / 12;
    const yOf = function (value) {
      return height - MARGIN_BOTTOM - value / axisTop * (height - MARGIN_BOTTOM - MARGIN_TOP);
    };

    context.strokeStyle = themeColor("--line");
    context.fillStyle = themeColor("--muted");
    context.lineWidth = 1;
    for (const value of [0, axisTop / 2, axisTop]) {
      context.beginPath();
      context.moveTo(MARGIN_LEFT, yOf(value));
      context.lineTo(width - MARGIN_RIGHT, yOf(value));
      context.stroke();
      context.textAlign = "right";
      context.fillText(String(value), MARGIN_LEFT - 4, yOf(value) + 4);
    }
    for (let month = 0; month < 12; month++) {
      const x = MARGIN_LEFT + month * barSlot + 2;
      context.fillStyle = themeColor("--line");
      context.fillRect(x, yOf(monthly.unobstructed[month]), barSlot - 4, yOf(0) - yOf(monthly.unobstructed[month]));
      context.fillStyle = themeColor("--accent");
      context.fillRect(x, yOf(monthly.shaded[month]), barSlot - 4, yOf(0) - yOf(monthly.shaded[month]));
      context.fillStyle = themeColor("--muted");
      context.textAlign = "center";
      context.fillText(app.MONTH_NAMES[month][0], x + barSlot / 2 - 2, height - 5);
    }
  }

  /** Redraw both charts. Does nothing until a terrain and a site exist. */
  function draw() {
    if (!state.terrain || !state.site) {
      return;
    }
    drawHorizonChart();
    if (state.monthlyYield) {
      drawMonthlyChart();
    }
  }

  app.charts = { draw: draw };
})(window.SolarLidar = window.SolarLidar || {});
