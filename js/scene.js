/* The 3D view: three.js renderer, camera, terrain mesh and its shader, sun marker,
   north marker and the panel pin at the selected site.

   World coordinates: x = east, y = up, z = south. The terrain is scaled so its
   longer side spans 100 world units, centered on the origin. */
(function (app) {
  "use strict";

  const byId = app.byId;
  const state = app.state;
  const DEG_TO_RAD = app.DEG_TO_RAD;
  const TERRAIN_WORLD_SIZE = 100;   // world units across the longer terrain side
  const SUN_DISTANCE = 82;          // world units from the center to the sun marker
  const MAX_MESH_VERTICES_PER_SIDE = 1024;

  const canvas = byId("terrainCanvas");
  const renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  state.maxGridSize = Math.min(4096, renderer.capabilities.maxTextureSize || 4096);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.05, 2000);
  camera.position.set(-95, 120, 175);

  // Plan view camera: straight down with no perspective, so the view is a true map.
  const planCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.05, 4000);
  const PLAN_CAMERA_HEIGHT = 500; // world units above the ground; any height gives the same picture
  /** The camera being drawn: the orbit camera, or the plan camera in plan view. */
  let activeCamera = camera;
  /** World units from top to bottom of the plan view at zoom 1, or 0 outside plan view. */
  let planViewHeight = 0;

  const controls = new THREE.OrbitControls(camera, canvas);
  controls.maxPolarAngle = Math.PI / 2 - 0.02; // stay above the ground
  controls.minDistance = 0.4; // closest approach to the point being looked at, in world units
  controls.maxDistance = 600;
  controls.enableDamping = true;
  controls.screenSpacePanning = false; // panning slides over the ground instead of lifting the view
  controls.dampingFactor = 0.12;

  /* ---------- terrain material ---------- */

  // Colors of the heat-map views, from few sun hours (dark) to many (pale). Matches the legend bar.
  const RAMP_COLORS = ["#1b1f4a", "#5b2a86", "#b5367a", "#f0703a", "#fbd45c", "#fffbe0"];
  const rampTexture = (function () {
    const rampCanvas = document.createElement("canvas");
    rampCanvas.width = 256;
    rampCanvas.height = 1;
    const context = rampCanvas.getContext("2d");
    const gradient = context.createLinearGradient(0, 0, 256, 0);
    RAMP_COLORS.forEach(function (color, index) {
      gradient.addColorStop(index / (RAMP_COLORS.length - 1), color);
    });
    context.fillStyle = gradient;
    context.fillRect(0, 0, 256, 1);
    const texture = new THREE.CanvasTexture(rampCanvas);
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    return texture;
  })();

  // Stand-in for the imagery texture until imagery is loaded: one gray pixel.
  const blankImageryTexture = makeDataTexture(new Uint8Array([128, 128, 128]), 1, 1, THREE.RGBFormat);

  /** Shader inputs. The mask holds the lit mask in live view and the map values otherwise. */
  const uniforms = {
    maskTexture: { value: null },
    normalTexture: { value: null },
    rampTexture: { value: rampTexture },
    imageryTexture: { value: blankImageryTexture },
    imageryVisible: { value: 0 },                       // 1 = aerial imagery replaces the drawn ground color
    imageryFade: { value: 0 },                          // 0 = full color, 1 = gray and dim
    overlayTexture: { value: blankImageryTexture },
    overlayOpacity: { value: 0 },                       // 0 = no overlay
    overlayRowU: { value: new THREE.Vector3(1, 0, 0) }, // terrain uv -> overlay image uv, see setOverlayPlacement
    overlayRowV: { value: new THREE.Vector3(0, 1, 0) },
    flatLight: { value: 0 },                            // 1 = plain ground colors, no sun or shadow
    mapMode: { value: 0 },                              // 0 = live shadow, 1 = heat map
    sunDirection: { value: new THREE.Vector3(0, 1, 0) },
    sunElevation: { value: 30 },                        // degrees
    exaggeration: { value: 1 }
  };

  const VERTEX_SHADER = `
    attribute float heightFraction;   // 0 at the lowest point of the terrain, 1 at the highest
    varying vec2 vUv;
    varying float vHeight;
    void main() {
      vUv = uv;
      vHeight = heightFraction;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`;

  const FRAGMENT_SHADER = `
    uniform sampler2D maskTexture, normalTexture, rampTexture, imageryTexture, overlayTexture;
    uniform int mapMode;
    uniform vec3 sunDirection, overlayRowU, overlayRowV;
    uniform float sunElevation, exaggeration, imageryVisible, imageryFade, overlayOpacity, flatLight;
    varying vec2 vUv;
    varying float vHeight;

    void main() {
      // Surface normal from the full-resolution normal map, steepened by the vertical exaggeration.
      vec3 rawNormal = texture2D(normalTexture, vUv).xyz * 2.0 - 1.0;
      float slope = 1.0 - normalize(rawNormal).y;
      vec3 normal = normalize(vec3(rawNormal.x * exaggeration, rawNormal.y, rawNormal.z * exaggeration));
      float mask = texture2D(maskTexture, vUv).r;

      // Ground color: green low down, tan higher, snow on gentle high ground, gray rock on steep slopes.
      vec3 ground = mix(vec3(0.36, 0.44, 0.34), vec3(0.62, 0.57, 0.50), smoothstep(0.15, 0.6, vHeight));
      ground = mix(ground, vec3(0.95, 0.96, 0.98), smoothstep(0.62, 0.95, vHeight) * (1.0 - smoothstep(0.25, 0.55, slope)));
      ground = mix(ground, vec3(0.45, 0.42, 0.40), smoothstep(0.3, 0.7, slope) * 0.6);

      // Aerial imagery replaces the drawn ground color; the fade control grays and dims it.
      if (imageryVisible > 0.5) {
        vec3 photo = texture2D(imageryTexture, vUv).rgb;
        float gray = dot(photo, vec3(0.299, 0.587, 0.114));
        ground = mix(photo, vec3(gray), imageryFade) * (1.0 - 0.4 * imageryFade);
      }

      // Image overlay: a user-supplied picture pinned to the ground, drawn where it covers the terrain.
      if (overlayOpacity > 0.0) {
        vec2 overlayUv = vec2(dot(overlayRowU, vec3(vUv, 1.0)), dot(overlayRowV, vec3(vUv, 1.0)));
        if (overlayUv.x >= 0.0 && overlayUv.x <= 1.0 && overlayUv.y >= 0.0 && overlayUv.y <= 1.0) {
          ground = mix(ground, texture2D(overlayTexture, overlayUv).rgb, overlayOpacity);
        }
      }

      vec3 color;
      if (flatLight > 0.5) {
        // Overlay alignment: plain colors, so landmarks are not hidden by shadow or night.
        color = ground;
      } else if (mapMode == 0) {
        // Live shadow: sky light everywhere, sunlight where the mask says the cell is lit.
        float daylight = smoothstep(-4.0, 2.0, sunElevation);
        float facingSun = max(dot(normal, sunDirection), 0.0);
        float direct = facingSun * mask * smoothstep(0.0, 6.0, sunElevation);
        vec3 skyLight = mix(vec3(0.07, 0.09, 0.15), vec3(0.36, 0.42, 0.52), daylight);
        vec3 sunLight = mix(vec3(1.35, 0.85, 0.5), vec3(1.25, 1.18, 1.05), smoothstep(2.0, 25.0, sunElevation)); // warmer near the horizon
        color = ground * (skyLight + sunLight * direct);
      } else {
        // Heat map: the mask value picks a ramp color; a fixed light keeps the relief readable.
        float relief = 0.6 + 0.4 * max(dot(normal, normalize(vec3(-0.5, 0.7, -0.5))), 0.0);
        color = texture2D(rampTexture, vec2(clamp(mask, 0.004, 0.996), 0.5)).rgb * relief;
      }
      gl_FragColor = vec4(color, 1.0);
    }`;

  const terrainMaterial = new THREE.ShaderMaterial({
    uniforms: uniforms,
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER
  });

  let terrainMesh = null;
  let maskTexture = null;
  let normalTexture = null;
  let imageryTexture = null;
  let overlayTexture = null;
  let worldUnitsPerMeter = 1;

  /* ---------- markers ---------- */

  const sunMarker = new THREE.Mesh(new THREE.SphereGeometry(2.6, 20, 12), new THREE.MeshBasicMaterial({ color: 0xffc24a }));
  scene.add(sunMarker);

  // The sun's path across the sky for the selected day.
  const sunPathLine = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xf59b3a }));
  scene.add(sunPathLine);

  const northMarker = (function () {
    const labelCanvas = document.createElement("canvas");
    labelCanvas.width = labelCanvas.height = 64;
    const context = labelCanvas.getContext("2d");
    context.font = "600 44px sans-serif";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillStyle = "#f59b3a";
    context.fillText("N", 32, 34);
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(labelCanvas), depthTest: false }));
    sprite.scale.set(7, 7, 1);
    scene.add(sprite);
    return sprite;
  })();

  // Pin at the selected site: a pole with a small panel showing tilt and facing.
  const sitePin = new THREE.Group();
  sitePin.visible = false;
  scene.add(sitePin);
  const pinPole = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 2.4, 8), new THREE.MeshBasicMaterial({ color: 0x17222b }));
  pinPole.position.y = 1.2;
  sitePin.add(pinPole);
  const pinPanel = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 2.6), new THREE.MeshBasicMaterial({ color: 0x1d4f8f, side: THREE.DoubleSide }));
  pinPanel.position.y = 2.6;
  sitePin.add(pinPanel);
  pinPanel.add(new THREE.LineSegments(new THREE.EdgesGeometry(pinPanel.geometry), new THREE.LineBasicMaterial({ color: 0xffffff })));

  /* ---------- sizing and theme ---------- */

  /** Match the renderer to the size of the terrain view. */
  function resize() {
    const box = byId("stage").getBoundingClientRect();
    if (box.width < 2 || box.height < 2) {
      return;
    }
    renderer.setSize(box.width, box.height, false);
    camera.aspect = box.width / box.height;
    camera.updateProjectionMatrix();
    sizePlanCamera();
  }

  /** Fit the plan camera's box to the view's shape. */
  function sizePlanCamera() {
    if (!planViewHeight) {
      return;
    }
    planCamera.top = planViewHeight / 2;
    planCamera.bottom = -planViewHeight / 2;
    planCamera.right = planViewHeight * camera.aspect / 2;
    planCamera.left = -planCamera.right;
    planCamera.updateProjectionMatrix();
  }

  /** Take the sky color from the page theme and redraw the charts in the new colors. */
  function applyTheme() {
    const sky = getComputedStyle(document.documentElement).getPropertyValue("--sky").trim() || "#dfe7ec";
    renderer.setClearColor(new THREE.Color(sky));
    app.charts.draw();
  }

  /* ---------- terrain mesh ---------- */

  /** World height of an elevation in meters; the middle elevation sits at y = 0. */
  function worldY(elevationM) {
    const terrain = state.terrain;
    return (elevationM - (terrain.minElevation + terrain.maxElevation) / 2) * worldUnitsPerMeter;
  }

  function makeDataTexture(data, columns, rows, format) {
    const texture = new THREE.DataTexture(data, columns, rows, format, THREE.UnsignedByteType);
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    texture.unpackAlignment = 1;
    texture.needsUpdate = true;
    return texture;
  }

  /**
   * Show a new mask: one byte per cell, row 0 = north.
   * Reuses the existing texture when the size is unchanged.
   */
  function setMask(data, columns, rows) {
    if (maskTexture && maskTexture.image.width === columns && maskTexture.image.height === rows) {
      maskTexture.image.data = data;
      maskTexture.needsUpdate = true;
      return;
    }
    if (maskTexture) {
      maskTexture.dispose();
    }
    maskTexture = makeDataTexture(data, columns, rows, THREE.LuminanceFormat);
    uniforms.maskTexture.value = maskTexture;
  }

  /* ---------- aerial imagery ---------- */

  /**
   * Drape a stitched aerial image over the terrain.
   * @param {HTMLCanvasElement} imageCanvas covers exactly the terrain square, top row = north
   */
  function setImagery(imageCanvas) {
    if (imageryTexture) {
      imageryTexture.dispose();
    }
    imageryTexture = new THREE.CanvasTexture(imageCanvas);
    imageryTexture.flipY = false; // keep row 0 at the north edge, like the elevation grid
    const isPowerOfTwo = function (size) {
      return (size & (size - 1)) === 0;
    };
    // Mipmaps keep distant imagery from shimmering; older WebGL needs power-of-two sizes for them.
    const useMipmaps = renderer.capabilities.isWebGL2 || (isPowerOfTwo(imageCanvas.width) && isPowerOfTwo(imageCanvas.height));
    imageryTexture.generateMipmaps = useMipmaps;
    imageryTexture.minFilter = useMipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    imageryTexture.magFilter = THREE.LinearFilter;
    imageryTexture.anisotropy = renderer.capabilities.getMaxAnisotropy();
    imageryTexture.needsUpdate = true;
    uniforms.imageryTexture.value = imageryTexture;
  }

  /** Remove the aerial image, for a change of terrain. */
  function clearImagery() {
    if (imageryTexture) {
      imageryTexture.dispose();
      imageryTexture = null;
    }
    uniforms.imageryTexture.value = blankImageryTexture;
    uniforms.imageryVisible.value = 0;
  }

  /**
   * Show or hide the loaded imagery and set its fade.
   * @param {boolean} visible
   * @param {number} fade 0 (full color) to 1 (gray and dim)
   */
  function setImageryDisplay(visible, fade) {
    uniforms.imageryVisible.value = visible && imageryTexture ? 1 : 0;
    uniforms.imageryFade.value = fade;
  }

  /* ---------- image overlay ---------- */

  /**
   * Set the overlay picture.
   * @param {HTMLCanvasElement} imageCanvas top row = top of the picture
   */
  function setOverlayImage(imageCanvas) {
    if (overlayTexture) {
      overlayTexture.dispose();
    }
    overlayTexture = new THREE.CanvasTexture(imageCanvas);
    overlayTexture.flipY = false;
    overlayTexture.generateMipmaps = false;
    overlayTexture.minFilter = overlayTexture.magFilter = THREE.LinearFilter;
    overlayTexture.anisotropy = renderer.capabilities.getMaxAnisotropy();
    overlayTexture.needsUpdate = true;
    uniforms.overlayTexture.value = overlayTexture;
  }

  function clearOverlayImage() {
    if (overlayTexture) {
      overlayTexture.dispose();
      overlayTexture = null;
    }
    uniforms.overlayTexture.value = blankImageryTexture;
    uniforms.overlayOpacity.value = 0;
  }

  /**
   * Place the overlay on the terrain.
   * Each row turns a terrain texture coordinate (u, v) into one overlay image
   * coordinate: imageU = rowU[0] * u + rowU[1] * v + rowU[2], and the same for V.
   * @param {number[]|null} rowU
   * @param {number[]|null} rowV
   * @param {number} opacity 0 hides the overlay
   */
  function setOverlayPlacement(rowU, rowV, opacity) {
    if (!rowU || !rowV || !overlayTexture) {
      uniforms.overlayOpacity.value = 0;
      return;
    }
    uniforms.overlayRowU.value.set(rowU[0], rowU[1], rowU[2]);
    uniforms.overlayRowV.value.set(rowV[0], rowV[1], rowV[2]);
    uniforms.overlayOpacity.value = opacity;
  }

  /* ---------- top-down view and landmark markers, for overlay alignment ---------- */

  let controlsBeforeTopDown = null;

  /**
   * Look straight down with north at the top, and lock rotation. Dragging pans, scrolling zooms.
   * @param {number} coveredFraction share of the view's right side hidden by a panel;
   *   the terrain is centered in the remaining part
   */
  function enterTopDown(coveredFraction) {
    exitPlanView();
    const terrain = state.terrain;
    const worldWidth = terrain.columns * terrain.cellWidthM * worldUnitsPerMeter;
    const worldDepth = terrain.rows * terrain.cellHeightM * worldUnitsPerMeter;
    const freeFraction = 1 - coveredFraction;
    // Camera height at which the terrain fills 90% of the free part of the view.
    const viewHeightPerDistance = 2 * Math.tan(camera.fov / 2 * DEG_TO_RAD);
    const neededViewHeight = Math.max(worldDepth / 0.9, worldWidth / (0.9 * freeFraction * camera.aspect));
    const highestPoint = Math.max(0, worldY(terrain.maxElevation) * state.verticalExaggeration);
    const distance = Math.min(controls.maxDistance, neededViewHeight / viewHeightPerDistance + highestPoint);
    // Shift the view east so the terrain sits left of the panel.
    const targetX = coveredFraction / 2 * distance * viewHeightPerDistance * camera.aspect;

    if (!controlsBeforeTopDown) {
      controlsBeforeTopDown = { enableRotate: controls.enableRotate, mouseButtons: controls.mouseButtons, touches: controls.touches };
    }
    controls.enableRotate = false;
    controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN };
    controls.target.set(targetX, 0, 0);
    // A hair south of straight overhead keeps north at the top of the screen.
    camera.position.set(targetX, distance, distance * 1e-4);
    controls.update();
    uniforms.flatLight.value = 1;
  }

  /** Unlock rotation again. The camera stays where it is. */
  function exitTopDown() {
    if (controlsBeforeTopDown) {
      controls.enableRotate = controlsBeforeTopDown.enableRotate;
      controls.mouseButtons = controlsBeforeTopDown.mouseButtons;
      controls.touches = controlsBeforeTopDown.touches;
      controlsBeforeTopDown = null;
    }
    uniforms.flatLight.value = 0;
  }

  /* ---------- plan view: a true top-down map for drawing ---------- */

  let controlsBeforePlanView = null;

  /**
   * Switch to the plan camera: straight down, north up, rotation locked. Dragging pans, scrolling zooms.
   * @param {object} [view] where to look, as returned by getPlanView; the whole terrain when omitted
   */
  function enterPlanView(view) {
    if (activeCamera === planCamera || !state.terrain) {
      return;
    }
    exitTopDown();
    const terrain = state.terrain;
    const worldWidth = terrain.columns * terrain.cellWidthM * worldUnitsPerMeter;
    const worldDepth = terrain.rows * terrain.cellHeightM * worldUnitsPerMeter;
    planViewHeight = Math.max(worldDepth / 0.9, worldWidth / (0.9 * camera.aspect)); // terrain fills 90% of the view
    planCamera.zoom = 1;
    sizePlanCamera();

    controlsBeforePlanView = {
      enableRotate: controls.enableRotate,
      mouseButtons: controls.mouseButtons,
      touches: controls.touches,
      target: controls.target.clone(),
      position: camera.position.clone()
    };
    controls.object = planCamera;
    controls.enableRotate = false;
    controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN };
    controls.minZoom = 0.5;
    controls.maxZoom = 400;
    let centerX = 0;
    let centerZ = 0;
    if (view) {
      centerX = (view.u - 0.5) * worldWidth;
      centerZ = (view.v - 0.5) * worldDepth;
      planCamera.zoom = Math.max(controls.minZoom, Math.min(controls.maxZoom, planViewHeight / (view.visibleHeightM * worldUnitsPerMeter)));
      planCamera.updateProjectionMatrix();
    }
    controls.target.set(centerX, 0, centerZ);
    // A hair south of straight overhead keeps north at the top of the screen.
    planCamera.position.set(centerX, PLAN_CAMERA_HEIGHT, centerZ + PLAN_CAMERA_HEIGHT * 2e-6);
    activeCamera = planCamera;
    controls.update();
  }

  /**
   * Where the 3D orbit camera is looking and from where, tied to the ground so it
   * can be restored later or on another terrain covering the same place. In plan
   * view this is the orbit camera as it was left.
   * @returns {object|null} u, v: the point looked at, as terrain texture coordinates;
   *   targetHeightM: its height above the terrain's middle elevation;
   *   offsetM: the camera's position from that point, [east, up, south] in meters
   */
  function getOrbitView() {
    const terrain = state.terrain;
    if (!terrain || !terrainMesh) {
      return null;
    }
    const target = controlsBeforePlanView ? controlsBeforePlanView.target : controls.target;
    const position = controlsBeforePlanView ? controlsBeforePlanView.position : camera.position;
    return {
      u: target.x / (terrain.columns * terrain.cellWidthM * worldUnitsPerMeter) + 0.5,
      v: target.z / (terrain.rows * terrain.cellHeightM * worldUnitsPerMeter) + 0.5,
      targetHeightM: target.y / worldUnitsPerMeter,
      offsetM: [
        (position.x - target.x) / worldUnitsPerMeter,
        (position.y - target.y) / worldUnitsPerMeter,
        (position.z - target.z) / worldUnitsPerMeter
      ]
    };
  }

  /** Put the 3D orbit camera back where getOrbitView found it. Ignored in plan view. */
  function setOrbitView(view) {
    const terrain = state.terrain;
    if (activeCamera !== camera || !terrain) {
      return;
    }
    controls.target.set(
      (view.u - 0.5) * terrain.columns * terrain.cellWidthM * worldUnitsPerMeter,
      view.targetHeightM * worldUnitsPerMeter,
      (view.v - 0.5) * terrain.rows * terrain.cellHeightM * worldUnitsPerMeter);
    camera.position.set(
      controls.target.x + view.offsetM[0] * worldUnitsPerMeter,
      controls.target.y + view.offsetM[1] * worldUnitsPerMeter,
      controls.target.z + view.offsetM[2] * worldUnitsPerMeter);
    controls.update();
    // A view saved with its target in mid-air is repaired; one that shows no terrain is dropped.
    if (!retargetToGround(true)) {
      resetView();
    }
  }

  /**
   * Where the plan view is looking, or null outside plan view.
   * @returns {{u: number, v: number, visibleHeightM: number}|null} the view's center as
   *   terrain texture coordinates, and the ground distance from its top to its bottom edge
   */
  function getPlanView() {
    if (activeCamera !== planCamera) {
      return null;
    }
    const terrain = state.terrain;
    return {
      u: controls.target.x / (terrain.columns * terrain.cellWidthM * worldUnitsPerMeter) + 0.5,
      v: controls.target.z / (terrain.rows * terrain.cellHeightM * worldUnitsPerMeter) + 0.5,
      visibleHeightM: planViewHeight / planCamera.zoom / worldUnitsPerMeter
    };
  }

  /** Return to the orbit camera where it was left. */
  function exitPlanView() {
    if (activeCamera !== planCamera) {
      return;
    }
    controls.object = camera;
    controls.enableRotate = controlsBeforePlanView.enableRotate;
    controls.mouseButtons = controlsBeforePlanView.mouseButtons;
    controls.touches = controlsBeforePlanView.touches;
    controls.target.copy(controlsBeforePlanView.target);
    camera.position.copy(controlsBeforePlanView.position);
    controlsBeforePlanView = null;
    planViewHeight = 0;
    activeCamera = camera;
    controls.update();
  }

  const planScratch = new THREE.Vector3();

  /**
   * Ground point under a screen position in plan view. Exact and fast: with a
   * straight-down camera the screen position gives east and south directly.
   * @returns {{u: number, v: number}} terrain texture coordinates; outside 0 to 1 off the terrain
   */
  function planViewPoint(clientX, clientY) {
    const terrain = state.terrain;
    const box = canvas.getBoundingClientRect();
    planScratch.set((clientX - box.left) / box.width * 2 - 1, -((clientY - box.top) / box.height) * 2 + 1, 0).unproject(planCamera);
    return {
      u: planScratch.x / (terrain.columns * terrain.cellWidthM * worldUnitsPerMeter) + 0.5,
      v: planScratch.z / (terrain.rows * terrain.cellHeightM * worldUnitsPerMeter) + 0.5
    };
  }

  const screenScratch = new THREE.Vector3();

  /**
   * Screen position of a ground point, following the terrain surface.
   * @param {number} u terrain texture coordinate, west to east
   * @param {number} v terrain texture coordinate, north to south
   * @returns {{x: number, y: number}|null} CSS pixels from the view's top left; null behind the camera
   */
  function groundToScreen(u, v) {
    const terrain = state.terrain;
    const column = Math.max(0, Math.min(terrain.columns - 1, Math.floor(u * terrain.columns)));
    const row = Math.max(0, Math.min(terrain.rows - 1, Math.floor(v * terrain.rows)));
    screenScratch.set(
      (u - 0.5) * terrain.columns * terrain.cellWidthM * worldUnitsPerMeter,
      worldY(terrain.elevations[row * terrain.columns + column]) * state.verticalExaggeration,
      (v - 0.5) * terrain.rows * terrain.cellHeightM * worldUnitsPerMeter).project(activeCamera);
    if (screenScratch.z < -1 || screenScratch.z > 1) {
      return null;
    }
    return {
      x: (screenScratch.x + 1) / 2 * canvas.clientWidth,
      y: (1 - screenScratch.y) / 2 * canvas.clientHeight
    };
  }

  /** Plain ground colors with no sun or shadow, or normal lighting. */
  function setFlatLight(flat) {
    uniforms.flatLight.value = flat ? 1 : 0;
  }

  /** Let the camera controls respond to the pointer, or not, while something is dragged. */
  function setControlsEnabled(enabled) {
    controls.enabled = enabled;
  }

  const markerGroup = new THREE.Group();
  scene.add(markerGroup);

  /**
   * Show lettered markers on the terrain, replacing any earlier ones.
   * @param {Array<{u: number, v: number, label: string}>} markers positions as terrain texture coordinates
   */
  function setMarkers(markers) {
    while (markerGroup.children.length) {
      const old = markerGroup.children[0];
      markerGroup.remove(old);
      old.material.map.dispose();
      old.material.dispose();
    }
    const terrain = state.terrain;
    if (!terrain) {
      return;
    }
    for (const marker of markers) {
      const labelCanvas = document.createElement("canvas");
      labelCanvas.width = labelCanvas.height = 64;
      const context = labelCanvas.getContext("2d");
      context.beginPath();
      context.arc(32, 32, 26, 0, Math.PI * 2);
      context.fillStyle = "#c9650a";
      context.fill();
      context.lineWidth = 5;
      context.strokeStyle = "#ffffff";
      context.stroke();
      context.font = "700 32px sans-serif";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillStyle = "#ffffff";
      context.fillText(marker.label, 32, 34);
      // Constant size on screen, always drawn on top.
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(labelCanvas), depthTest: false, sizeAttenuation: false }));
      sprite.scale.set(0.05, 0.05, 1);
      const column = Math.max(0, Math.min(terrain.columns - 1, Math.floor(marker.u * terrain.columns)));
      const row = Math.max(0, Math.min(terrain.rows - 1, Math.floor(marker.v * terrain.rows)));
      sprite.position.set(
        (marker.u - 0.5) * terrain.columns * terrain.cellWidthM * worldUnitsPerMeter,
        worldY(terrain.elevations[row * terrain.columns + column]) * state.verticalExaggeration,
        (marker.v - 0.5) * terrain.rows * terrain.cellHeightM * worldUnitsPerMeter);
      markerGroup.add(sprite);
    }
  }

  /** Build the mesh, normal map and resolution pyramid for state.terrain. */
  function buildTerrain() {
    const terrain = state.terrain;
    const columns = terrain.columns;
    const rows = terrain.rows;
    const elevations = terrain.elevations;
    worldUnitsPerMeter = TERRAIN_WORLD_SIZE / Math.max(columns * terrain.cellWidthM, rows * terrain.cellHeightM);

    if (terrainMesh) {
      scene.remove(terrainMesh);
      terrainMesh.geometry.dispose();
    }
    if (normalTexture) {
      normalTexture.dispose();
    }

    // Normal map at full grid resolution: it carries the lidar detail, so the
    // mesh itself can be much coarser. Slopes come from neighboring cells.
    const normals = new Uint8Array(columns * rows * 3);
    const inverseTwoWidths = 1 / (2 * terrain.cellWidthM);
    const inverseTwoHeights = 1 / (2 * terrain.cellHeightM);
    for (let row = 0; row < rows; row++) {
      const rowNorth = row > 0 ? row - 1 : row;
      const rowSouth = row < rows - 1 ? row + 1 : row;
      for (let column = 0; column < columns; column++) {
        const columnWest = column > 0 ? column - 1 : column;
        const columnEast = column < columns - 1 ? column + 1 : column;
        const slopeEast = (elevations[row * columns + columnEast] - elevations[row * columns + columnWest]) * inverseTwoWidths;
        const slopeNorth = (elevations[rowNorth * columns + column] - elevations[rowSouth * columns + column]) * inverseTwoHeights;
        // Pack the unit normal (-slopeEast, 1, slopeNorth) into bytes centered on 127.5.
        const scale = 127.5 / Math.sqrt(slopeEast * slopeEast + slopeNorth * slopeNorth + 1);
        const offset = (row * columns + column) * 3;
        normals[offset] = 127.5 - slopeEast * scale;
        normals[offset + 1] = 127.5 + scale;
        normals[offset + 2] = 127.5 + slopeNorth * scale;
      }
    }
    normalTexture = makeDataTexture(normals, columns, rows, THREE.RGBFormat);
    uniforms.normalTexture.value = normalTexture;

    // Mesh vertices: every Nth cell, always including the last row and column.
    const cellStep = Math.ceil(Math.max(columns, rows) / MAX_MESH_VERTICES_PER_SIDE);
    const meshColumns = [];
    const meshRows = [];
    for (let column = 0; column < columns - 1; column += cellStep) {
      meshColumns.push(column);
    }
    meshColumns.push(columns - 1);
    for (let row = 0; row < rows - 1; row += cellStep) {
      meshRows.push(row);
    }
    meshRows.push(rows - 1);

    const verticesAcross = meshColumns.length;
    const verticesDown = meshRows.length;
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(verticesAcross * verticesDown * 3);
    const textureCoordinates = new Float32Array(verticesAcross * verticesDown * 2);
    const heightFractions = new Float32Array(verticesAcross * verticesDown);
    const triangleIndices = new Uint32Array((verticesAcross - 1) * (verticesDown - 1) * 6);
    const worldWidth = columns * terrain.cellWidthM * worldUnitsPerMeter;
    const worldDepth = rows * terrain.cellHeightM * worldUnitsPerMeter;
    const relief = (terrain.maxElevation - terrain.minElevation) || 1;

    for (let down = 0; down < verticesDown; down++) {
      for (let across = 0; across < verticesAcross; across++) {
        const column = meshColumns[across];
        const row = meshRows[down];
        const vertex = down * verticesAcross + across;
        const elevation = elevations[row * columns + column];
        positions[vertex * 3] = ((column + 0.5) / columns - 0.5) * worldWidth;
        positions[vertex * 3 + 1] = worldY(elevation);
        positions[vertex * 3 + 2] = ((row + 0.5) / rows - 0.5) * worldDepth;
        textureCoordinates[vertex * 2] = (column + 0.5) / columns;
        textureCoordinates[vertex * 2 + 1] = (row + 0.5) / rows;
        heightFractions[vertex] = (elevation - terrain.minElevation) / relief;
      }
    }
    // Two triangles per mesh square.
    let next = 0;
    for (let down = 0; down < verticesDown - 1; down++) {
      for (let across = 0; across < verticesAcross - 1; across++) {
        const topLeft = down * verticesAcross + across;
        const topRight = topLeft + 1;
        const bottomLeft = topLeft + verticesAcross;
        const bottomRight = bottomLeft + 1;
        triangleIndices[next++] = topLeft;
        triangleIndices[next++] = bottomLeft;
        triangleIndices[next++] = topRight;
        triangleIndices[next++] = topRight;
        triangleIndices[next++] = bottomLeft;
        triangleIndices[next++] = bottomRight;
      }
    }
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("uv", new THREE.BufferAttribute(textureCoordinates, 2));
    geometry.setAttribute("heightFraction", new THREE.BufferAttribute(heightFractions, 1));
    geometry.setIndex(new THREE.BufferAttribute(triangleIndices, 1));

    terrainMesh = new THREE.Mesh(geometry, terrainMaterial);
    terrainMesh.scale.y = state.verticalExaggeration;
    scene.add(terrainMesh);
    setMask(new Uint8Array([255]), 1, 1); // fully lit until the first shadow arrives

    northMarker.position.set(0, worldY(terrain.maxElevation) * state.verticalExaggeration + 4, -worldDepth / 2 - 6);
    controls.target.set(0, 0, 0);

    // Sizes of the half-resolution copies the shadow worker builds (same rule as in the worker).
    state.pyramidLevels = [];
    let levelColumns = columns;
    let levelRows = rows;
    state.pyramidLevels.push([levelColumns, levelRows]);
    while (Math.max(levelColumns, levelRows) > 256) {
      levelColumns >>= 1;
      levelRows >>= 1;
      state.pyramidLevels.push([levelColumns, levelRows]);
    }
    // First level with at most this many cells.
    const firstLevelUnder = function (maxCells) {
      let level = 0;
      while (level < state.pyramidLevels.length - 1 && state.pyramidLevels[level][0] * state.pyramidLevels[level][1] > maxCells) {
        level++;
      }
      return level;
    };
    state.fastLevel = firstLevelUnder(1.1e6);
    state.dayLevel = firstLevelUnder(4.3e6);
  }

  /** Cell size in meters at a pyramid level. */
  function cellSizeAtLevel(level) {
    return state.terrain.cellWidthM * state.terrain.columns / state.pyramidLevels[level][0];
  }

  /** Unit vector in world coordinates pointing at a sky position. */
  function skyDirection(elevationDeg, azimuthDeg) {
    return new THREE.Vector3(
      Math.sin(azimuthDeg * DEG_TO_RAD) * Math.cos(elevationDeg * DEG_TO_RAD),
      Math.sin(elevationDeg * DEG_TO_RAD),
      -Math.cos(azimuthDeg * DEG_TO_RAD) * Math.cos(elevationDeg * DEG_TO_RAD));
  }

  /** Light the terrain from a sun position and move the sun marker there. */
  function setSun(elevationDeg, azimuthDeg) {
    uniforms.sunDirection.value.copy(skyDirection(Math.max(elevationDeg, 0), azimuthDeg));
    uniforms.sunElevation.value = elevationDeg;
    sunMarker.visible = elevationDeg > -1;
    sunMarker.position.copy(skyDirection(elevationDeg, azimuthDeg).multiplyScalar(SUN_DISTANCE));
  }

  /** Draw the day's sun path from a list of {elevation, azimuth} positions. */
  function setSunPath(sunPositions) {
    sunPathLine.geometry.setFromPoints(sunPositions.map(function (position) {
      return skyDirection(position.elevation, position.azimuth).multiplyScalar(SUN_DISTANCE);
    }));
  }

  /** 0 selects the live shadow shading, 1 the heat-map shading. */
  function setMapMode(mapMode) {
    uniforms.mapMode.value = mapMode;
  }

  function setExaggeration(factor) {
    uniforms.exaggeration.value = factor;
    if (terrainMesh) {
      terrainMesh.scale.y = factor;
      northMarker.position.y = worldY(state.terrain.maxElevation) * factor + 4;
      placeSitePin();
    }
  }

  /** Move the pin to state.site and turn its panel to the current tilt and facing. */
  function placeSitePin() {
    const site = state.site;
    const terrain = state.terrain;
    if (!site || !terrainMesh) {
      return;
    }
    sitePin.visible = true;
    sitePin.position.set(
      ((site.column + 0.5) / terrain.columns - 0.5) * terrain.columns * terrain.cellWidthM * worldUnitsPerMeter,
      worldY(site.elevation) * state.verticalExaggeration,
      ((site.row + 0.5) / terrain.rows - 0.5) * terrain.rows * terrain.cellHeightM * worldUnitsPerMeter);
    // Panel normal is [east, north, up]; world axes are x = east, y = up, z = south.
    const normal = app.solar.panelNormal(state.panelTilt, state.panelAzimuth);
    pinPanel.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(normal[0], normal[2], -normal[1]).normalize());
  }

  const raycaster = new THREE.Raycaster();

  /* ---------- keeping the orbit point on the ground ----------
     The camera orbits and zooms toward one point, its target. Zooming stops at the
     target, so a target above the terrain leaves the camera stuck in mid-air, and
     one below it lets the camera sink through the ground. After every movement the
     target is therefore moved to the ground at the center of the view. The camera
     does not move, so nothing changes on screen. */

  const screenPoint = new THREE.Vector2();
  let retargetTimer = 0;
  /** Screen heights tried for a saved view whose center shows sky: center, then lower. */
  const RETARGET_SCREEN_HEIGHTS = [0, -0.3, -0.6, -0.9];

  /**
   * Move the orbit target to the terrain point at the center of the 3D view, if there is one.
   * @param {boolean} [searchBelowCenter] when the center shows no terrain, use the first
   *   terrain found lower in the view. This turns the camera, so it is for restoring a
   *   saved view only.
   * @returns {boolean} true when the target is now on the ground
   */
  function retargetToGround(searchBelowCenter) {
    if (activeCamera !== camera || !terrainMesh || controlsBeforeTopDown) {
      return false; // plan view and overlay alignment manage their own target
    }
    camera.updateMatrixWorld();
    const heights = searchBelowCenter ? RETARGET_SCREEN_HEIGHTS : [0];
    for (let i = 0; i < heights.length; i++) {
      raycaster.setFromCamera(screenPoint.set(0, heights[i]), camera);
      const hit = raycaster.intersectObject(terrainMesh)[0];
      if (hit) {
        controls.target.copy(hit.point);
        controls.update();
        return true;
      }
    }
    return false;
  }

  // Wait until the movement has settled, so a string of scroll steps costs one lookup.
  controls.addEventListener("end", function () {
    clearTimeout(retargetTimer);
    retargetTimer = setTimeout(retargetToGround, 350);
  });

  /** Return to the starting view: the whole terrain, in plan view or in 3D. */
  function resetView() {
    if (activeCamera === planCamera) {
      planCamera.zoom = 1;
      planCamera.updateProjectionMatrix();
      controls.target.set(0, 0, 0);
      planCamera.position.set(0, PLAN_CAMERA_HEIGHT, PLAN_CAMERA_HEIGHT * 2e-6);
    } else {
      controls.target.set(0, 0, 0);
      camera.position.set(-95, 120, 175);
    }
    controls.update();
  }

  /**
   * Terrain point under a screen position, or null when the pointer misses the terrain.
   * @returns {{u: number, v: number}|null} texture coordinates: u runs west to east, v north to south
   */
  function pickPoint(clientX, clientY) {
    if (!terrainMesh) {
      return null;
    }
    const box = canvas.getBoundingClientRect();
    raycaster.setFromCamera({
      x: (clientX - box.left) / box.width * 2 - 1,
      y: -((clientY - box.top) / box.height) * 2 + 1
    }, activeCamera);
    const hit = raycaster.intersectObject(terrainMesh)[0];
    if (!hit || !hit.uv) {
      return null;
    }
    return { u: hit.uv.x, v: hit.uv.y };
  }

  /**
   * Grid cell under a screen position, or null when the pointer misses the terrain.
   * @returns {{column: number, row: number}|null}
   */
  function pickCell(clientX, clientY) {
    const point = pickPoint(clientX, clientY);
    if (!point) {
      return null;
    }
    return {
      column: Math.floor(point.u * state.terrain.columns),
      row: Math.floor(point.v * state.terrain.rows)
    };
  }

  /** Draw one frame. The pin shrinks as the camera approaches, so it never hides the site. */
  function render() {
    const pinScale = activeCamera === planCamera
      ? Math.max(0.12, Math.min(1, 1 / planCamera.zoom))
      : Math.max(0.12, Math.min(1, camera.position.distanceTo(sitePin.position) / 160));
    sitePin.scale.setScalar(pinScale);
    controls.update();
    renderer.render(scene, activeCamera);
  }

  app.scene = {
    canvas: canvas,
    resize: resize,
    applyTheme: applyTheme,
    buildTerrain: buildTerrain,
    setMask: setMask,
    setImagery: setImagery,
    clearImagery: clearImagery,
    setImageryDisplay: setImageryDisplay,
    setOverlayImage: setOverlayImage,
    clearOverlayImage: clearOverlayImage,
    setOverlayPlacement: setOverlayPlacement,
    enterTopDown: enterTopDown,
    exitTopDown: exitTopDown,
    setMarkers: setMarkers,
    enterPlanView: enterPlanView,
    exitPlanView: exitPlanView,
    getPlanView: getPlanView,
    getOrbitView: getOrbitView,
    resetView: resetView,
    setOrbitView: setOrbitView,
    planViewPoint: planViewPoint,
    groundToScreen: groundToScreen,
    setFlatLight: setFlatLight,
    setControlsEnabled: setControlsEnabled,
    pickPoint: pickPoint,
    cellSizeAtLevel: cellSizeAtLevel,
    setSun: setSun,
    setSunPath: setSunPath,
    setMapMode: setMapMode,
    setExaggeration: setExaggeration,
    placeSitePin: placeSitePin,
    pickCell: pickCell,
    render: render
  };
})(window.SolarLidar = window.SolarLidar || {});
