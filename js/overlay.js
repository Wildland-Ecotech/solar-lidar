/* Image overlay: a picture of the user's own, such as a screenshot of a county
   map viewer, pinned to the terrain.

   Alignment uses two landmarks. Each is clicked once in the picture and once on
   the terrain, seen from straight above. Two pairs fix the picture's position,
   scale and rotation, assuming a north-up, straight-down picture. Landmarks are
   stored as latitude and longitude, so the overlay returns on any terrain that
   covers the same ground. The picture stays in this browser. */
(function (app) {
  "use strict";

  const byId = app.byId;
  const state = app.state;
  const DEG_TO_RAD = app.DEG_TO_RAD;
  const RAD_TO_DEG = app.RAD_TO_DEG;
  const FEET_PER_METER = 3.28084;
  const METERS_PER_DEGREE_LATITUDE = 110574;
  const METERS_PER_DEGREE_LONGITUDE_AT_EQUATOR = 111320;
  const PANEL_FRACTION = 0.46;          // share of the terrain view covered by the alignment panel
  const NARROW_SCREEN_PX = 700;         // below this the panel sits under the terrain
  const SMALLEST_LANDMARK_GAP_PX = 20;  // landmarks closer than this give an unreliable scale
  const SMALLEST_LANDMARK_GAP_M = 5;
  const LANDMARK_LABELS = ["A", "B"];

  /** The loaded picture: { canvas, width, height, name, type, bytes }, or null. */
  let picture = null;
  /** Saved alignment: two { imageX, imageY, latitude, longitude }, or null. */
  let savedPoints = null;
  /** Alignment in progress: { imagePoints: [], groundPoints: [] }, or null. */
  let draft = null;
  /** Pan and zoom of the picture inside the alignment panel. */
  const pictureView = { scale: 1, offsetX: 0, offsetY: 0 };

  /* ---------- ground coordinates ---------- */

  /** Latitude and longitude of a terrain texture coordinate. */
  function latLonFromUv(terrain, u, v) {
    const eastM = (u - 0.5) * terrain.columns * terrain.cellWidthM;
    const southM = (v - 0.5) * terrain.rows * terrain.cellHeightM;
    return {
      latitude: terrain.latitude - southM / METERS_PER_DEGREE_LATITUDE,
      longitude: terrain.longitude + eastM / (METERS_PER_DEGREE_LONGITUDE_AT_EQUATOR * Math.cos(terrain.latitude * DEG_TO_RAD))
    };
  }

  /** Meters east and south of the terrain center for a latitude and longitude. */
  function metersFromLatLon(terrain, latitude, longitude) {
    return {
      eastM: (longitude - terrain.longitude) * METERS_PER_DEGREE_LONGITUDE_AT_EQUATOR * Math.cos(terrain.latitude * DEG_TO_RAD),
      southM: (terrain.latitude - latitude) * METERS_PER_DEGREE_LATITUDE
    };
  }

  /**
   * Work out how the picture sits on a terrain from two landmarks.
   *
   * A picture pixel (x, y) lands at
   *   east  = scaleCos * x - scaleSin * y + shiftEast
   *   south = scaleSin * x + scaleCos * y + shiftSouth
   * which is a rotation and uniform scale followed by a shift. Treating points as
   * complex numbers, scaleCos + i scaleSin is the ground vector between the two
   * landmarks divided by the picture vector between them.
   *
   * @returns {object|null} null when the landmarks are too close together
   */
  function solvePlacement(points, terrain) {
    const groundA = metersFromLatLon(terrain, points[0].latitude, points[0].longitude);
    const groundB = metersFromLatLon(terrain, points[1].latitude, points[1].longitude);
    const pictureDx = points[1].imageX - points[0].imageX;
    const pictureDy = points[1].imageY - points[0].imageY;
    const groundDx = groundB.eastM - groundA.eastM;
    const groundDy = groundB.southM - groundA.southM;
    const pictureGapSquared = pictureDx * pictureDx + pictureDy * pictureDy;
    if (Math.sqrt(pictureGapSquared) < SMALLEST_LANDMARK_GAP_PX || Math.hypot(groundDx, groundDy) < SMALLEST_LANDMARK_GAP_M) {
      return null;
    }
    const scaleCos = (groundDx * pictureDx + groundDy * pictureDy) / pictureGapSquared;
    const scaleSin = (groundDy * pictureDx - groundDx * pictureDy) / pictureGapSquared;
    const shiftEast = groundA.eastM - (scaleCos * points[0].imageX - scaleSin * points[0].imageY);
    const shiftSouth = groundA.southM - (scaleSin * points[0].imageX + scaleCos * points[0].imageY);

    // The shader needs the reverse: terrain (u, v) to picture (U, V), each from 0 to 1.
    const widthM = terrain.columns * terrain.cellWidthM;
    const heightM = terrain.rows * terrain.cellHeightM;
    const scaleSquared = scaleCos * scaleCos + scaleSin * scaleSin;
    const originEast = -widthM / 2 - shiftEast;   // terrain corner (u = 0, v = 0), relative to the picture's origin
    const originSouth = -heightM / 2 - shiftSouth;
    const rowU = [
      scaleCos * widthM / (scaleSquared * picture.width),
      scaleSin * heightM / (scaleSquared * picture.width),
      (scaleCos * originEast + scaleSin * originSouth) / (scaleSquared * picture.width)
    ];
    const rowV = [
      -scaleSin * widthM / (scaleSquared * picture.height),
      scaleCos * heightM / (scaleSquared * picture.height),
      (-scaleSin * originEast + scaleCos * originSouth) / (scaleSquared * picture.height)
    ];
    return {
      rowU: rowU,
      rowV: rowV,
      metersPerPixel: Math.sqrt(scaleSquared),
      rotationDeg: Math.atan2(scaleSin, scaleCos) * RAD_TO_DEG
    };
  }

  /** True when at least one landmark lies on the terrain. */
  function touchesTerrain(points, terrain) {
    const halfWidthM = terrain.columns * terrain.cellWidthM / 2;
    const halfHeightM = terrain.rows * terrain.cellHeightM / 2;
    return points.some(function (point) {
      const ground = metersFromLatLon(terrain, point.latitude, point.longitude);
      return Math.abs(ground.eastM) <= halfWidthM && Math.abs(ground.southM) <= halfHeightM;
    });
  }

  /* ---------- display ---------- */

  /** Show a message under the overlay controls; warn marks problems. */
  function setStatus(message, warn) {
    const element = byId("overlayStatus");
    element.textContent = message;
    element.className = "status" + (warn ? " warn" : "");
  }

  function scaleText(placement) {
    const pixelsPerFoot = 1 / (placement.metersPerPixel * FEET_PER_METER);
    return pixelsPerFoot.toFixed(2) + " pixels per foot (" + (1 / pixelsPerFoot).toFixed(2) + " ft per pixel), rotated " + placement.rotationDeg.toFixed(1) + "°";
  }

  /** The landmarks to draw with: a complete draft during alignment, otherwise the saved ones. */
  function activePoints() {
    if (draft) {
      if (draft.imagePoints.length === 2 && draft.groundPoints.length === 2) {
        return draft.imagePoints.map(function (imagePoint, index) {
          return {
            imageX: imagePoint.x,
            imageY: imagePoint.y,
            latitude: draft.groundPoints[index].latitude,
            longitude: draft.groundPoints[index].longitude
          };
        });
      }
      return null; // mid-alignment: the terrain stays clear for picking
    }
    return savedPoints;
  }

  /** Apply picture, alignment, show checkbox and opacity slider to the terrain view, and update the status line. */
  function applyDisplay() {
    const terrain = state.terrain;
    byId("overlayOpacityLabel").textContent = byId("overlayOpacity").value + "%";
    byId("overlayAlignButton").disabled = !picture || !terrain;
    byId("overlayRemoveButton").hidden = !picture;

    const points = picture && terrain ? activePoints() : null;
    const placement = points ? solvePlacement(points, terrain) : null;
    const show = !!placement && (draft !== null || byId("overlayVisible").checked);
    app.scene.setOverlayPlacement(show ? placement.rowU : null, show ? placement.rowV : null, (+byId("overlayOpacity").value || 100) / 100);

    if (draft) {
      return placement; // the alignment panel shows its own messages
    }
    if (!picture) {
      setStatus("No overlay image.");
    } else if (!savedPoints) {
      setStatus("Image loaded: " + picture.name + ", " + picture.width.toLocaleString() + " × " + picture.height.toLocaleString() + " pixels. Not aligned yet.");
    } else if (!terrain || !placement) {
      setStatus("Image loaded: " + picture.name + ". Aligned; load terrain to see it.");
    } else if (!touchesTerrain(savedPoints, terrain)) {
      setStatus("The overlay is aligned to ground outside this terrain. Load the area it belongs to, or align it again here.");
    } else {
      setStatus("Overlay shown: " + picture.name + ", " + scaleText(placement) + ".");
    }
    return placement;
  }

  /* ---------- loading and saving the picture ---------- */

  /**
   * Decode picture bytes onto a canvas, shrinking pictures larger than the graphics card accepts.
   * Landmarks are kept in the pixels of this canvas.
   */
  async function decodePicture(bytes, type, name) {
    const blob = new Blob([bytes], { type: type || "image/png" });
    let source;
    if (window.createImageBitmap) {
      source = await createImageBitmap(blob);
    } else {
      source = await new Promise(function (resolve, reject) {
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
    const shrink = Math.min(1, state.maxGridSize / Math.max(source.width, source.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(source.width * shrink));
    canvas.height = Math.max(1, Math.round(source.height * shrink));
    canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
    if (source.close) {
      source.close();
    }
    return { canvas: canvas, width: canvas.width, height: canvas.height, name: name, type: type, bytes: bytes };
  }

  function usePicture(newPicture, points) {
    picture = newPicture;
    savedPoints = points || null;
    app.scene.setOverlayImage(picture.canvas);
    applyDisplay();
  }

  function save() {
    return app.storage.saveOverlay({ name: picture.name, type: picture.type, bytes: picture.bytes, points: savedPoints });
  }

  /** Reopen the overlay saved in this browser, if any. */
  async function restore() {
    const saved = await app.storage.loadOverlay();
    if (!saved || !saved.bytes || picture) {
      return;
    }
    try {
      usePicture(await decodePicture(saved.bytes, saved.type, saved.name), saved.points);
    } catch (error) {
      setStatus("The saved overlay image could not be opened. Choose the image again.", true);
    }
  }

  /* ---------- alignment panel: the picture ---------- */

  const pictureCanvas = byId("alignImage");

  /** Match the panel canvas to its size on screen. Returns its width and height in CSS pixels. */
  function sizePictureCanvas() {
    const box = pictureCanvas.getBoundingClientRect();
    const pixelRatio = window.devicePixelRatio || 1;
    pictureCanvas.width = Math.max(1, Math.round(box.width * pixelRatio));
    pictureCanvas.height = Math.max(1, Math.round(box.height * pixelRatio));
    return box;
  }

  /** Zoom and center the picture to fit the panel. */
  function fitPicture() {
    const box = sizePictureCanvas();
    pictureView.scale = Math.min(box.width / picture.width, box.height / picture.height);
    pictureView.offsetX = (box.width - picture.width * pictureView.scale) / 2;
    pictureView.offsetY = (box.height - picture.height * pictureView.scale) / 2;
  }

  function drawPicture() {
    if (!picture || !draft) {
      return;
    }
    const box = sizePictureCanvas();
    const pixelRatio = window.devicePixelRatio || 1;
    const context = pictureCanvas.getContext("2d");
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, box.width, box.height);
    context.imageSmoothingEnabled = pictureView.scale < 2; // show true pixels when zoomed far in
    context.drawImage(picture.canvas, pictureView.offsetX, pictureView.offsetY, picture.width * pictureView.scale, picture.height * pictureView.scale);
    draft.imagePoints.forEach(function (point, index) {
      const x = pictureView.offsetX + point.x * pictureView.scale;
      const y = pictureView.offsetY + point.y * pictureView.scale;
      context.beginPath();
      context.arc(x, y, 11, 0, Math.PI * 2);
      context.fillStyle = "#c9650a";
      context.fill();
      context.lineWidth = 2;
      context.strokeStyle = "#ffffff";
      context.stroke();
      context.font = "700 13px sans-serif";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillStyle = "#ffffff";
      context.fillText(LANDMARK_LABELS[index], x, y + 1);
    });
  }

  /* ---------- alignment flow ---------- */

  /** Which click comes next: 0 picture A, 1 terrain A, 2 picture B, 3 terrain B, 4 done. */
  function nextStep() {
    return draft.imagePoints.length + draft.groundPoints.length;
  }

  function updateAlignment() {
    const step = nextStep();
    let placement = null;
    if (step === 4) {
      placement = applyDisplay();
    } else {
      applyDisplay();
    }
    const messages = [
      "Step 1 of 4: click a landmark in the picture, such as a road bend, a rock outcrop or a building corner. Drag to move the picture, scroll to zoom.",
      "Step 2 of 4: click the same landmark on the terrain, on the left. Drag to move the terrain, scroll to zoom.",
      "Step 3 of 4: click a second landmark in the picture, far from the first.",
      "Step 4 of 4: click that second landmark on the terrain."
    ];
    if (step < 4) {
      byId("alignStep").textContent = messages[step];
    } else if (!placement) {
      byId("alignStep").textContent = "The two landmarks are too close together to set the scale. Press Start over and pick landmarks farther apart.";
    } else {
      byId("alignStep").textContent = "Check the overlay against the terrain. Scale: " + scaleText(placement) + ". Save the alignment, or start over.";
    }
    byId("alignSaveButton").disabled = !(step === 4 && placement);
    app.scene.setMarkers(draft.groundPoints.map(function (point, index) {
      return { u: point.u, v: point.v, label: LANDMARK_LABELS[index] };
    }));
    drawPicture();
  }

  /** Open the alignment panel: top-down camera, rotation locked, plain lighting. */
  function startAlignment() {
    if (!picture || !state.terrain) {
      return;
    }
    draft = { imagePoints: [], groundPoints: [] };
    state.aligningOverlay = true;
    byId("alignPanel").hidden = false;
    const panelBesideTerrain = byId("stage").getBoundingClientRect().width > NARROW_SCREEN_PX;
    app.scene.enterTopDown(panelBesideTerrain ? PANEL_FRACTION : 0);
    setStatus("Aligning " + picture.name + ". Follow the steps beside the terrain.");
    updateAlignment(); // sets the step text, which settles the panel layout
    fitPicture();
    drawPicture();
  }

  /** Close the alignment panel and unlock the camera. */
  function endAlignment() {
    draft = null;
    state.aligningOverlay = false;
    byId("alignPanel").hidden = true;
    app.scene.exitTopDown();
    app.scene.setMarkers([]);
    applyDisplay();
  }

  byId("alignSaveButton").onclick = async function () {
    savedPoints = activePoints();
    byId("overlayVisible").checked = true;
    app.storage.saveSettings();
    endAlignment();
    if (!(await save())) {
      setStatus(byId("overlayStatus").textContent + " This browser refused to save it (" + app.storage.lastFailure + "), so it lasts until the page closes.", true);
    }
  };
  byId("alignRestartButton").onclick = function () {
    draft = { imagePoints: [], groundPoints: [] };
    updateAlignment();
  };
  byId("alignCancelButton").onclick = endAlignment;

  // Picture panel: drag to move, scroll to zoom, click to mark. Movement under 5 pixels counts as a click.
  let pictureDrag = null;
  pictureCanvas.addEventListener("pointerdown", function (event) {
    pictureCanvas.setPointerCapture(event.pointerId);
    pictureDrag = { startX: event.clientX, startY: event.clientY, offsetX: pictureView.offsetX, offsetY: pictureView.offsetY, moved: false };
  });
  pictureCanvas.addEventListener("pointermove", function (event) {
    if (!pictureDrag) {
      return;
    }
    const dx = event.clientX - pictureDrag.startX;
    const dy = event.clientY - pictureDrag.startY;
    if (Math.hypot(dx, dy) > 5) {
      pictureDrag.moved = true;
    }
    if (pictureDrag.moved) {
      pictureView.offsetX = pictureDrag.offsetX + dx;
      pictureView.offsetY = pictureDrag.offsetY + dy;
      drawPicture();
    }
  });
  pictureCanvas.addEventListener("pointerup", function (event) {
    const drag = pictureDrag;
    pictureDrag = null;
    if (!drag || drag.moved || !draft) {
      return;
    }
    const step = nextStep();
    if (step !== 0 && step !== 2) {
      return; // a terrain click is due
    }
    const box = pictureCanvas.getBoundingClientRect();
    const x = (event.clientX - box.left - pictureView.offsetX) / pictureView.scale;
    const y = (event.clientY - box.top - pictureView.offsetY) / pictureView.scale;
    if (x < 0 || y < 0 || x > picture.width || y > picture.height) {
      return;
    }
    draft.imagePoints.push({ x: x, y: y });
    updateAlignment();
  });
  pictureCanvas.addEventListener("pointercancel", function () {
    pictureDrag = null;
  });
  pictureCanvas.addEventListener("wheel", function (event) {
    event.preventDefault();
    const box = pictureCanvas.getBoundingClientRect();
    const pointerX = event.clientX - box.left;
    const pointerY = event.clientY - box.top;
    const newScale = Math.max(0.02, Math.min(40, pictureView.scale * Math.exp(-event.deltaY * 0.0015)));
    // Keep the picture point under the pointer in place while zooming.
    pictureView.offsetX = pointerX - (pointerX - pictureView.offsetX) * newScale / pictureView.scale;
    pictureView.offsetY = pointerY - (pointerY - pictureView.offsetY) * newScale / pictureView.scale;
    pictureView.scale = newScale;
    drawPicture();
  }, { passive: false });
  window.addEventListener("resize", drawPicture);

  // Terrain clicks during alignment mark the matching landmark.
  let terrainPointerDownAt = null;
  app.scene.canvas.addEventListener("pointerdown", function (event) {
    terrainPointerDownAt = [event.clientX, event.clientY];
  });
  app.scene.canvas.addEventListener("pointerup", function (event) {
    if (!draft || !terrainPointerDownAt || Math.hypot(event.clientX - terrainPointerDownAt[0], event.clientY - terrainPointerDownAt[1]) > 5) {
      return;
    }
    const step = nextStep();
    if (step !== 1 && step !== 3) {
      return; // a picture click is due
    }
    const point = app.scene.pickPoint(event.clientX, event.clientY);
    if (!point) {
      return;
    }
    const ground = latLonFromUv(state.terrain, point.u, point.v);
    draft.groundPoints.push({ u: point.u, v: point.v, latitude: ground.latitude, longitude: ground.longitude });
    updateAlignment();
  });

  /* ---------- controls ---------- */

  byId("overlayFile").onchange = async function (event) {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) {
      return;
    }
    if (draft) {
      endAlignment();
    }
    try {
      const bytes = await file.arrayBuffer();
      usePicture(await decodePicture(bytes, file.type, file.name), null);
    } catch (error) {
      setStatus("Could not open that file as a picture. Use a PNG or JPEG image.", true);
      return;
    }
    // Open the alignment at once; saving the picture continues in the background.
    if (state.terrain) {
      startAlignment();
    }
    await save();
  };
  byId("overlayAlignButton").onclick = startAlignment;
  byId("overlayRemoveButton").onclick = function () {
    if (draft) {
      endAlignment();
    }
    picture = null;
    savedPoints = null;
    app.scene.clearOverlayImage();
    app.storage.deleteOverlay();
    applyDisplay();
  };
  byId("overlayVisible").onchange = function () {
    applyDisplay();
    app.storage.saveSettings();
  };
  byId("overlayOpacity").oninput = function () {
    applyDisplay();
    app.storage.saveSettings();
  };

  /** A new terrain is shown: close any alignment and place the overlay on the new ground. */
  function onTerrain() {
    if (draft) {
      endAlignment();
    }
    applyDisplay();
  }

  restore();

  app.overlay = {
    onTerrain: onTerrain,
    applyDisplay: applyDisplay
  };
})(window.SolarLidar = window.SolarLidar || {});
