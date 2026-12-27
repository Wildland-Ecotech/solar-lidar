/* Route plan: lines, points and trees drawn on the terrain, the clearance
   between them, and the quantities each line needs.

   Drawing happens in plan view, a true top-down map. The plan is also shown in
   the 3D view, following the ground. Everything is saved as latitude and
   longitude in this browser, so a plan survives changes of area and detail.

   The plan is drawn on a 2D canvas laid over the terrain view and redrawn every
   frame from the current camera, which keeps lines and labels a readable size. */
(function (app) {
  "use strict";

  const byId = app.byId;
  const state = app.state;
  const ground = app.ground;
  const planQuantities = app.planQuantities;
  const planCosts = app.planCosts;
  const FEET_PER_METER = ground.FEET_PER_METER;
  const STORAGE_KEY = "terrain-solar-study:plan:v1";
  const VIEW_STORAGE_KEY = "terrain-solar-study:plan-view:v1";
  const UNDO_LIMIT = 60;
  const CLICK_TOLERANCE_PX = 5;     // pointer movement under this counts as a click, not a drag
  const HANDLE_REACH_PX = 10;       // how close the pointer must be to grab a handle or a line
  const SMALLEST_POINT_GAP_M = 0.2; // a double-click adds the same point twice; closer points are dropped

  /** What can be drawn. Lines have two or more points; the rest have one. */
  const FEATURE_TYPES = {
    trench: { name: "Utility trench", color: "#ffb000", isLine: true, isBuried: true },
    secondary: { name: "Private buried line", color: "#35d0ff", isLine: true, isBuried: true, hasElectrical: true, dash: [10, 5] },
    overhead: { name: "Overhead line", color: "#ff4fd8", isLine: true, isOverhead: true },
    boundary: { name: "Property line", color: "#ffffff", isLine: true, dash: [8, 6], ignoresTrees: true },
    transformer: { name: "Transformer", color: "#ffe600" },
    marker: { name: "Labeled point", color: "#ffffff" }
  };
  const TREE_COLOR = "#58e06a";
  const CONFLICT_COLOR = "#ff5147";
  const VOLTAGE_DROP_WARNING_PERCENT = 3; // drops above this are marked

  const TOOL_HINTS = {
    select: "Click a line, point or tree to select it. On a selected line: drag a square to move a corner, drag a round handle to add one, click a corner and press Delete to remove it. Drag elsewhere to move the map.",
    tree: "Click each tree trunk. For a selected tree, drag its ring, use the slider, or Shift+click the canopy edge to size it.",
    measure: "Click two points to measure between them.",
    transformer: "Click where the transformer would sit.",
    marker: "Click to place a labeled point."
  };
  /** Top of the canopy slider, feet. Dragging the ring or Shift+click sets larger canopies. */
  const CANOPY_SLIDER_MAX_FT = 120;

  const TREE_3D_HINT = "Marking trees in the 3D view: click each tree trunk, drag to turn the view. Click a marked tree to select it, then size it with the slider or Shift+click its canopy edge. Esc stops.";
  const LINE_HINT = "Click to add points. Double-click or press Enter to finish, Esc to cancel. Drag to move the map.";
  const EDIT_LINE_HINT = "Editing the selected line: click to add points at the end nearer your first click. Backspace removes the last point. Double-click or Enter saves, Esc cancels.";

  /* ---------- the plan ----------
     plan.trees:     [{ id, latitude, longitude, canopyDiameterFt }], shared by every scenario
     plan.scenarios: [{ id, name, features: [{ id, type, label, points: [{ latitude, longitude }], electrical }] }]
                     electrical, on private buried lines only: { volts, amps, conductorId }
     plan.settings:  clearance rules, allowances and electrical defaults
     plan.rates:     dollar rates for the rough cost, see plan-costs.js */

  function newPlan() {
    return {
      version: 1,
      settings: {
        clearanceBeyondCanopyFt: 10, // buried lines stay this far outside every canopy
        overheadEasementFt: 20,      // canopies stay out of this corridor around overhead lines
        undergroundEasementFt: 10,   // corridor shown around utility trenches
        defaultCanopyDiameterFt: 16,
        maxPoleSpanFt: 290,          // longest overhead span between poles
        conduitEndAllowanceFt: 5,    // extra conduit at each end of a trench, for sweeps and risers
        cableEndAllowanceFt: 10,     // extra cable at each end, beyond the conduit, to reach the terminations
        wastePercent: 5,             // added to conduit and cable purchase lengths
        defaultVolts: 240,           // starting values for the voltage drop of a new private line
        defaultAmps: 48,
        defaultConductorId: "al-4/0"
      },
      rates: Object.assign({}, planCosts.DEFAULT_RATES),
      trees: [],
      scenarios: [{ id: "scenario-1", name: "Scenario 1", features: [] }],
      activeScenarioId: "scenario-1"
    };
  }

  /**
   * Check that an object read from storage or a file is a plan, and fill in any
   * settings and rates it lacks, so plans saved by earlier versions still open.
   * @returns {object|null} the plan, or null when the object is not one
   */
  function normalizePlan(candidate) {
    const isPoint = function (point) {
      return point && isFinite(point.latitude) && isFinite(point.longitude);
    };
    if (!candidate || !Array.isArray(candidate.trees) || !Array.isArray(candidate.scenarios) || !candidate.scenarios.length) {
      return null;
    }
    const scenariosValid = candidate.scenarios.every(function (scenario) {
      return scenario && scenario.id && Array.isArray(scenario.features) && scenario.features.every(function (feature) {
        return feature && FEATURE_TYPES[feature.type] && Array.isArray(feature.points) && feature.points.length > 0 && feature.points.every(isPoint);
      });
    });
    if (!scenariosValid || !candidate.trees.every(function (tree) { return isPoint(tree) && tree.canopyDiameterFt > 0; })) {
      return null;
    }
    const defaults = newPlan();
    candidate.settings = Object.assign(defaults.settings, candidate.settings || {});
    candidate.rates = Object.assign(defaults.rates, candidate.rates || {});
    if (!candidate.scenarios.some(function (scenario) { return scenario.id === candidate.activeScenarioId; })) {
      candidate.activeScenarioId = candidate.scenarios[0].id;
    }
    return candidate;
  }

  function loadPlan() {
    try {
      const saved = normalizePlan(JSON.parse(localStorage.getItem(STORAGE_KEY)));
      if (saved) {
        return saved;
      }
    } catch (error) {
      // Unreadable saved plan: start a new one.
    }
    return newPlan();
  }

  let plan = loadPlan();
  let nextId = Date.now();
  /** Earlier states of the plan, newest last, for Undo. Kept until the page closes. */
  const undoStack = [];
  /** States taken back by Undo, newest last, for Redo. Emptied by any new change. */
  const redoStack = [];

  let planViewOn = false;
  /**
   * Where the plan view was last looking: { latitude, longitude, visibleHeightM }, or null.
   * Kept as latitude and longitude so the view resumes over the same ground after
   * a change of mode, area or page.
   */
  let lastPlanView = loadPlanView();
  /** True when the page was last closed with plan view open; plan view then reopens with the first terrain. */
  const reopenPlanViewAtStart = !!(lastPlanView && lastPlanView.open);
  let awaitingFirstTerrain = true;
  /**
   * Active tool: "select", "tree", "measure" or a feature type; null when no tool is in use.
   * Every tool works in plan view. The tree tool also works in the 3D view, where
   * tilting the camera can make trees in the imagery easier to tell from their shadows.
   */
  let tool = null;
  /**
   * Line being drawn: { type, points }, or null. When an existing line is being
   * edited it also holds editingId, the line's id, and endChosen, set once the
   * first click has picked which end to extend.
   */
  let draftLine = null;
  /** Selected item: { kind: "feature" | "tree", id }, or null. A line may also hold cornerIndex, its selected corner. */
  let selection = null;
  /** Tape measure points, at most two. */
  let tapePoints = [];
  /** Ground point under the pointer in plan view: { latitude, longitude }, or null. */
  let pointerGround = null;
  /** Functions to call after every refresh, so other panels stay current. See onRefresh. */
  const refreshListeners = [];
  /** Clearance of every line of the active scenario, recomputed after each change. */
  let clearances = [];
  /** Every measured line of the active scenario: { feature, type, clearance, measured }. */
  let activeEntries = [];
  /** Quantities of every line of the active scenario, by feature id. See plan-quantities.js. */
  let quantities = new Map();

  function loadPlanView() {
    try {
      const saved = JSON.parse(localStorage.getItem(VIEW_STORAGE_KEY));
      return saved && isFinite(saved.latitude) && isFinite(saved.longitude) && saved.visibleHeightM > 0 ? saved : null;
    } catch (error) {
      return null;
    }
  }

  function savePlanView() {
    try {
      if (lastPlanView) {
        // "open" records whether plan view is showing, so a refresh returns to it.
        localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify(Object.assign({}, lastPlanView, { open: planViewOn })));
      }
    } catch (error) {
      // Without storage the view is still remembered until the page closes.
    }
  }

  /** Note where the plan view is looking. Called every frame in plan view, so it is current when the view closes. */
  function rememberPlanView() {
    const view = app.scene.getPlanView();
    if (!view) {
      return;
    }
    const center = ground.latLonFromUv(state.terrain, view.u, view.v);
    lastPlanView = { latitude: center.latitude, longitude: center.longitude, visibleHeightM: view.visibleHeightM };
  }

  /** The remembered view in the scene's terms, or undefined when it lies off the current terrain. */
  function planViewToResume() {
    if (!lastPlanView) {
      return undefined;
    }
    const center = ground.uvFromLatLon(state.terrain, lastPlanView.latitude, lastPlanView.longitude);
    if (center.u < 0 || center.u > 1 || center.v < 0 || center.v > 1) {
      return undefined;
    }
    return { u: center.u, v: center.v, visibleHeightM: lastPlanView.visibleHeightM };
  }

  function makeId(prefix) {
    return prefix + "-" + (nextId++).toString(36);
  }

  function activeScenario() {
    return plan.scenarios.find(function (scenario) { return scenario.id === plan.activeScenarioId; }) || plan.scenarios[0];
  }

  function findFeature(id) {
    return activeScenario().features.find(function (feature) { return feature.id === id; }) || null;
  }

  function findTree(id) {
    return plan.trees.find(function (tree) { return tree.id === id; }) || null;
  }

  function savePlan() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(plan));
    } catch (error) {
      byId("planHint").textContent = "This browser is not saving the plan, so it lasts until the page closes.";
    }
  }

  /** Remember the plan as it is, so the next change can be undone. Call before changing it. */
  function rememberForUndo() {
    undoStack.push(JSON.stringify(plan));
    if (undoStack.length > UNDO_LIMIT) {
      undoStack.shift();
    }
    redoStack.length = 0; // a new change starts a new history; the undone steps no longer follow from it
  }

  /** The plan changed: save it, recompute clearances and refresh the panel. */
  function planChanged() {
    savePlan();
    refresh();
  }

  /** Step back to the plan as it was before the last change. */
  function undo() {
    const previous = undoStack.pop();
    if (!previous) {
      return;
    }
    redoStack.push(JSON.stringify(plan));
    plan = JSON.parse(previous);
    selection = null;
    draftLine = null;
    planChanged();
  }

  /** Step forward again after an Undo. */
  function redo() {
    const next = redoStack.pop();
    if (!next) {
      return;
    }
    undoStack.push(JSON.stringify(plan));
    plan = JSON.parse(next);
    selection = null;
    draftLine = null;
    planChanged();
  }

  /* ---------- measurements ---------- */

  function formatFeet(feet) {
    return (feet >= 100 ? Math.round(feet).toLocaleString() : feet.toFixed(1)) + " ft";
  }

  /** A saved point in meters east and south of the terrain center. */
  function toMeters(point) {
    return ground.metersFromLatLon(state.terrain, point.latitude, point.longitude);
  }

  function lineLengthFt(points) {
    return ground.lineLength(points.map(toMeters)) * FEET_PER_METER;
  }

  /**
   * Distances from a line to every tree.
   * @param {string} type feature type of the line
   * @param {object[]} points the line's saved points
   * @returns {{nearest: object|null, conflicts: object[]}} each entry holds the tree,
   *   trunkFt and canopyFt (distance from the line to the trunk and to the canopy
   *   edge), the closest point on the line, and whether the tree is too close
   */
  function measureClearance(type, points) {
    const result = { nearest: null, conflicts: [] };
    const featureType = FEATURE_TYPES[type];
    if (!featureType.isLine || featureType.ignoresTrees || points.length < 2 || !state.terrain) {
      return result;
    }
    const linePoints = points.map(toMeters);
    for (const tree of plan.trees) {
      const closest = ground.closestOnLine(toMeters(tree), linePoints);
      const trunkFt = closest.distanceM * FEET_PER_METER;
      const canopyRadiusFt = tree.canopyDiameterFt / 2;
      const canopyFt = Math.max(0, trunkFt - canopyRadiusFt);
      // Buried lines keep a margin beyond the canopy, to spare roots. Overhead lines keep canopies out of the easement.
      const neededFt = featureType.isBuried ? plan.settings.clearanceBeyondCanopyFt : plan.settings.overheadEasementFt / 2;
      const entry = {
        tree: tree,
        trunkFt: trunkFt,
        canopyFt: canopyFt,
        closestPoint: ground.latLonFromMeters(state.terrain, closest.eastM, closest.southM),
        tooClose: trunkFt - canopyRadiusFt < neededFt
      };
      if (!result.nearest || trunkFt < result.nearest.trunkFt) {
        result.nearest = entry;
      }
      if (entry.tooClose) {
        result.conflicts.push(entry);
      }
    }
    return result;
  }

  /** Voltage, current and conductor of a line that carries them; the plan defaults until edited. */
  function electricalOf(feature) {
    if (!FEATURE_TYPES[feature.type].hasElectrical) {
      return null;
    }
    return feature.electrical || { volts: plan.settings.defaultVolts, amps: plan.settings.defaultAmps, conductorId: plan.settings.defaultConductorId };
  }

  /** Quantities of one line of a scenario: lengths, materials, poles, crossings, voltage drop. */
  function measureQuantities(scenario, type, points, electrical) {
    const featureType = FEATURE_TYPES[type];
    const propertyLines = scenario.features
      .filter(function (feature) { return feature.type === "boundary" && feature.points.length > 1; })
      .map(function (feature) { return feature.points.map(toMeters); });
    return planQuantities.measureLine(state.terrain, {
      isBuried: !!featureType.isBuried,
      isOverhead: !!featureType.isOverhead,
      points: points.map(toMeters),
      electrical: electrical
    }, type === "boundary" ? [] : propertyLines, plan.settings);
  }

  /**
   * Measure every line of a scenario against the current terrain and trees.
   * @returns {object[]} { feature, type, clearance, measured } per line; empty without terrain
   */
  function measureScenario(scenario) {
    if (!state.terrain) {
      return [];
    }
    return scenario.features
      .filter(function (feature) { return FEATURE_TYPES[feature.type].isLine && feature.points.length > 1; })
      .map(function (feature) {
        return {
          feature: feature,
          type: feature.type,
          clearance: measureClearance(feature.type, feature.points),
          measured: measureQuantities(scenario, feature.type, feature.points, electricalOf(feature))
        };
      });
  }

  /** Totals and rough cost of a scenario from its measured lines. */
  function summarizeScenario(scenario, entries) {
    const transformers = scenario.features.filter(function (feature) { return feature.type === "transformer"; }).length;
    const totals = planCosts.totalsOf(entries, transformers);
    return { totals: totals, price: planCosts.priceOf(totals, plan.rates) };
  }

  /** Recompute the clearances and quantities of every line of the active scenario. */
  function recomputeClearances() {
    activeEntries = measureScenario(activeScenario());
    clearances = activeEntries;
    quantities = new Map(activeEntries.map(function (entry) { return [entry.feature.id, entry.measured]; }));
  }

  /** Length of a line over the ground, feet. */
  function groundLengthFt(feature) {
    const measured = quantities.get(feature.id);
    return measured ? measured.groundFt : lineLengthFt(feature.points);
  }

  /* ---------- panel ---------- */

  function tableRow(table, cells, isHeader) {
    const row = document.createElement("tr");
    for (const text of cells) {
      const cell = document.createElement(isHeader ? "th" : "td");
      cell.textContent = text;
      row.appendChild(cell);
    }
    table.appendChild(row);
    return row;
  }

  function renderSelection() {
    const box = byId("planSelection");
    box.textContent = "";
    box.hidden = !selection;
    if (!selection) {
      return;
    }
    const heading = document.createElement("h2");
    heading.textContent = "Selected";
    box.appendChild(heading);

    if (selection.kind === "feature") {
      const feature = findFeature(selection.id);
      const type = FEATURE_TYPES[feature.type];
      const summary = document.createElement("p");
      summary.textContent = type.name + (type.isLine ? ", " + feature.points.length + " points" : "");
      const label = document.createElement("label");
      label.htmlFor = "planLabelInput";
      label.textContent = "Label";
      const input = document.createElement("input");
      input.type = "text";
      input.id = "planLabelInput";
      input.value = feature.label || "";
      input.oninput = function () {
        feature.label = input.value;
        savePlan();
      };
      label.appendChild(input);
      box.append(summary, label);
      const measured = quantities.get(feature.id);
      if (measured) {
        box.appendChild(lineDetails(feature, measured));
      }
      if (measured && type.hasElectrical) {
        box.appendChild(electricalEditor(feature));
      }
      if (type.isLine) {
        const resume = document.createElement("button");
        resume.className = "btn";
        resume.type = "button";
        resume.textContent = "Continue this line";
        resume.onclick = function () {
          setTool(feature.type);
        };
        box.appendChild(resume);
      }
    } else {
      const tree = findTree(selection.id);
      const row = document.createElement("div");
      row.className = "readout-row";
      const name = document.createElement("span");
      name.textContent = "Canopy diameter";
      const value = document.createElement("b");
      value.textContent = Math.round(tree.canopyDiameterFt) + " ft";
      row.append(name, value);
      const slider = document.createElement("input");
      slider.type = "range";
      slider.id = "planCanopySlider";
      slider.min = 2;
      slider.max = Math.max(CANOPY_SLIDER_MAX_FT, Math.ceil(tree.canopyDiameterFt)); // room for a larger canopy set on the map
      slider.step = 1;
      slider.value = tree.canopyDiameterFt;
      slider.setAttribute("aria-label", "Canopy diameter of the selected tree");
      slider.onpointerdown = rememberForUndo;
      slider.oninput = function () {
        tree.canopyDiameterFt = +slider.value;
        value.textContent = Math.round(tree.canopyDiameterFt) + " ft";
        savePlan();
        recomputeClearances();
        renderClearance();
      };
      // Makes this canopy size the starting size of every tree marked from now on.
      const makeDefault = document.createElement("button");
      makeDefault.className = "btn";
      makeDefault.type = "button";
      makeDefault.id = "planCanopyDefaultButton";
      const defaultNote = document.createElement("p");
      defaultNote.className = "method-note";
      const showDefault = function () {
        const defaultFt = plan.settings.defaultCanopyDiameterFt;
        makeDefault.textContent = "Use " + Math.round(tree.canopyDiameterFt) + " ft for new trees";
        makeDefault.disabled = Math.round(tree.canopyDiameterFt) === Math.round(defaultFt);
        defaultNote.textContent = "New trees start at " + Math.round(defaultFt) + " ft. This is also under Rules and rates.";
      };
      makeDefault.onclick = function () {
        rememberForUndo();
        plan.settings.defaultCanopyDiameterFt = Math.round(tree.canopyDiameterFt);
        planChanged();
      };
      slider.addEventListener("input", showDefault);
      showDefault();
      box.append(row, slider, makeDefault, defaultNote);
    }
    const remove = document.createElement("button");
    remove.className = "btn";
    remove.type = "button";
    remove.textContent = hasSelectedCorner() ? "Delete this corner" : "Delete";
    remove.onclick = deleteSelection;
    box.appendChild(remove);
  }

  /** A two-column list of one line's lengths and materials. */
  function lineDetails(feature, measured) {
    const type = FEATURE_TYPES[feature.type];
    const list = document.createElement("div");
    list.className = "key-value";
    const add = function (name, value) {
      const key = document.createElement("span");
      key.textContent = name;
      const text = document.createElement("b");
      text.textContent = value;
      list.append(key, text);
    };
    const extraPercent = measured.mapFt > 0 ? (measured.groundFt / measured.mapFt - 1) * 100 : 0;
    add("Map length", formatFeet(measured.mapFt));
    add("Ground length", formatFeet(measured.groundFt) + " (+" + extraPercent.toFixed(1) + "%)");
    add("Steepest grade", Math.round(measured.steepestGradePercent) + "%");
    if (type.isBuried) {
      add("Trench", formatFeet(measured.trenchFt));
      add("Conduit to buy", formatFeet(measured.conduitFt));
      add("Cable to buy", formatFeet(measured.cableFt));
    } else if (type.isOverhead) {
      add("Wire to buy", formatFeet(measured.cableFt));
      add("New poles", String(measured.poles.count));
      add("Guy wires", String(measured.guys));
    }
    if (feature.type !== "boundary") {
      add("Property lines crossed", String(measured.crossings));
    }
    return list;
  }

  /** Inputs for the voltage, current and conductor of a private line, with the resulting drop. */
  function electricalEditor(feature) {
    const wrapper = document.createElement("div");
    wrapper.className = "control-group";
    const result = document.createElement("div");
    const showResult = function () {
      const voltage = quantities.get(feature.id).voltage;
      const high = voltage.dropPercent > VOLTAGE_DROP_WARNING_PERCENT;
      result.className = "status" + (high ? " warn" : "");
      result.textContent = "Voltage drop at full load: " + voltage.dropVolts.toFixed(1) + " V (" + voltage.dropPercent.toFixed(1) + "%) over " +
        formatFeet(quantities.get(feature.id).circuitFt) + " each way." +
        (high ? " Above " + VOLTAGE_DROP_WARNING_PERCENT + "%: use a larger conductor, a higher voltage or a shorter run." : "");
    };
    const change = function (field, value) {
      if (!feature.electrical) {
        feature.electrical = electricalOf(feature);
      }
      feature.electrical[field] = value;
      savePlan();
      recomputeClearances();
      showResult();
      renderQuantities();
    };
    const numberField = function (text, field, step) {
      const label = document.createElement("label");
      label.htmlFor = "planElectrical-" + field;
      label.textContent = text;
      const input = document.createElement("input");
      input.type = "number";
      input.id = "planElectrical-" + field;
      input.min = 0;
      input.step = step;
      input.value = electricalOf(feature)[field];
      input.onpointerdown = input.onkeydown = function () {
        if (!input.dataset.remembered) {
          rememberForUndo();
          input.dataset.remembered = "1";
        }
      };
      input.oninput = function () {
        const value = parseFloat(input.value);
        if (value > 0) {
          change(field, value);
        }
      };
      label.appendChild(input);
      return label;
    };
    const row = document.createElement("div");
    row.className = "field-row";
    row.append(numberField("Volts", "volts", 1), numberField("Amps", "amps", 0.5));
    const conductorLabel = document.createElement("label");
    conductorLabel.htmlFor = "planElectrical-conductor";
    conductorLabel.textContent = "Conductor";
    const select = document.createElement("select");
    select.id = "planElectrical-conductor";
    for (const conductor of planQuantities.CONDUCTORS) {
      const option = document.createElement("option");
      option.value = conductor.id;
      option.textContent = conductor.name;
      select.appendChild(option);
    }
    select.value = electricalOf(feature).conductorId;
    select.onchange = function () {
      rememberForUndo();
      change("conductorId", select.value);
    };
    conductorLabel.appendChild(select);
    wrapper.append(row, conductorLabel, result);
    showResult();
    return wrapper;
  }

  /** Fill the "Lengths and materials" section: one row per line, then totals for the scenario. */
  function renderQuantities() {
    const table = byId("planQuantities");
    const totalsBox = byId("planTotals");
    table.textContent = "";
    totalsBox.textContent = "";
    const scenario = activeScenario();
    const lines = scenario.features.filter(function (feature) { return quantities.has(feature.id) && feature.type !== "boundary"; });
    if (lines.length) {
      tableRow(table, ["Line", "Ground", "Cable", "Drop"], true);
    }
    for (const feature of lines) {
      const measured = quantities.get(feature.id);
      const type = FEATURE_TYPES[feature.type];
      const row = tableRow(table, [
        feature.label || type.name,
        formatFeet(measured.groundFt),
        formatFeet(measured.cableFt),
        measured.voltage ? measured.voltage.dropPercent.toFixed(1) + "%" : "–"
      ]);
      row.className = "pick" + (measured.voltage && measured.voltage.dropPercent > VOLTAGE_DROP_WARNING_PERCENT ? " high" : "");
      row.onclick = function () {
        selection = { kind: "feature", id: feature.id };
        refresh();
      };
    }
    // Totals for the scenario, each with its rough cost.
    const summary = summarizeScenario(scenario, activeEntries);
    const addTotal = function (name, value) {
      const key = document.createElement("span");
      key.textContent = name;
      const text = document.createElement("b");
      text.textContent = value;
      totalsBox.append(key, text);
    };
    for (const item of summary.price.items) {
      const quantity = item.unit === "ft" ? formatFeet(item.quantity) : String(item.quantity);
      addTotal(item.label, quantity + " · " + planCosts.formatDollars(item.cost));
    }
    if (lines.length) {
      addTotal("Property lines crossed", String(summary.totals.crossings));
    }
    if (summary.price.items.length) {
      addTotal("Rough cost", planCosts.formatDollars(summary.price.total));
    }
    byId("planQuantitiesNote").textContent = lines.length
      ? "Ground is the length along the slope; overhead wire is measured pole to pole. Conduit adds " + plan.settings.conduitEndAllowanceFt + " ft per end, cable a further " +
        plan.settings.cableEndAllowanceFt + " ft per end, and both add " + plan.settings.wastePercent + "% waste. Poles are spaced at most " +
        plan.settings.maxPoleSpanFt + " ft apart; the first point of an overhead line counts as the existing line."
      : "Draw a line to see its ground length and materials.";
    if (lines.length) {
      byId("planQuantitiesNote").textContent += " Costs use the rates under Rules and rates.";
    }
  }

  /** True when a corner of the selected line is selected and the line can spare it. */
  function hasSelectedCorner() {
    if (!selection || selection.kind !== "feature" || selection.cornerIndex === undefined) {
      return false;
    }
    const feature = findFeature(selection.id);
    return !!feature && FEATURE_TYPES[feature.type].isLine && feature.points.length > 2 && selection.cornerIndex < feature.points.length;
  }

  function renderClearance() {
    const headline = byId("planHeadline");
    const table = byId("planLines");
    table.textContent = "";
    const measured = clearances.filter(function (entry) { return entry.clearance.nearest; });
    const treesTooClose = new Set();
    let closestCanopyFt = Infinity;
    for (const entry of clearances) {
      entry.clearance.conflicts.forEach(function (conflict) { treesTooClose.add(conflict.tree.id); });
      if (entry.clearance.nearest) {
        closestCanopyFt = Math.min(closestCanopyFt, entry.clearance.nearest.canopyFt);
      }
    }
    if (!state.terrain) {
      headline.textContent = "Load terrain to plan on it.";
    } else if (!plan.trees.length) {
      headline.textContent = "No trees marked yet. Mark trees to measure clearance.";
    } else if (!measured.length) {
      headline.textContent = plan.trees.length + " trees marked. Draw a line to measure clearance.";
    } else if (treesTooClose.size) {
      headline.textContent = treesTooClose.size + (treesTooClose.size === 1 ? " tree is" : " trees are") + " too close to a line. Closest canopy: " + formatFeet(closestCanopyFt) + ".";
    } else {
      headline.textContent = "Every tree is clear. Closest canopy: " + formatFeet(closestCanopyFt) + ".";
    }
    headline.className = "status" + (treesTooClose.size ? " warn" : "");

    // Property lines are not measured against trees.
    const lines = activeScenario().features.filter(function (feature) {
      return FEATURE_TYPES[feature.type].isLine && !FEATURE_TYPES[feature.type].ignoresTrees && feature.points.length > 1;
    });
    if (lines.length && state.terrain) {
      tableRow(table, ["Line", "Length", "Trunk", "Canopy", "Too close"], true);
      for (const feature of lines) {
        const entry = clearances.find(function (candidate) { return candidate.feature === feature; });
        const nearest = entry && entry.clearance.nearest;
        const row = tableRow(table, [
          feature.label || FEATURE_TYPES[feature.type].name,
          formatFeet(groundLengthFt(feature)),
          nearest ? formatFeet(nearest.trunkFt) : "–",
          nearest ? formatFeet(nearest.canopyFt) : "–",
          entry ? String(entry.clearance.conflicts.length) : "–"
        ]);
        row.className = "pick";
        row.onclick = function () {
          selection = { kind: "feature", id: feature.id };
          refresh();
        };
      }
    }
    byId("planNote").textContent = "Trunk and Canopy give the distance from each line to its closest tree, measured on the map. Buried lines stay " +
      plan.settings.clearanceBeyondCanopyFt + " ft beyond every canopy; canopies stay out of the " + plan.settings.overheadEasementFt + " ft overhead easement.";
  }

  /** Recompute clearances and redraw the whole plan panel. */
  function refresh() {
    if (selection && !(selection.kind === "feature" ? findFeature(selection.id) : findTree(selection.id))) {
      selection = null;
    }
    recomputeClearances();
    byId("planViewButton").setAttribute("aria-pressed", planViewOn);
    byId("planViewButton").textContent = planViewOn ? "Leave plan view" : "Open top-down plan view";
    document.querySelectorAll("[data-plan-tool]").forEach(function (button) {
      button.setAttribute("aria-pressed", button.dataset.planTool === tool);
    });
    byId("planHint").textContent = !planViewOn
      ? (tool === "tree" ? TREE_3D_HINT : "Pick a tool to open the top-down plan view and start drawing. Mark tree also works here in the 3D view.")
      : TOOL_HINTS[tool] || (draftLine && draftLine.editingId ? EDIT_LINE_HINT : LINE_HINT);
    byId("planFinishButton").hidden = !(draftLine && draftLine.points.length > 1);
    byId("planUndoButton").disabled = !undoStack.length;
    byId("planRedoButton").disabled = !redoStack.length;
    renderClearance();
    renderQuantities();
    renderSelection();
    refreshListeners.forEach(function (listener) { listener(); });
  }

  /* ---------- plan view and tools ---------- */

  /** True while terrain clicks belong to a plan tool: in plan view, or with the tree tool in the 3D view. */
  function toolsActive() {
    return planViewOn || tool === "tree";
  }

  function applyLighting() {
    app.scene.setFlatLight(toolsActive() && byId("planPlainLight").checked);
  }

  function enterPlanView() {
    if (planViewOn || !state.terrain || state.aligningOverlay) {
      return;
    }
    planViewOn = true;
    state.planViewActive = true;
    app.scene.enterPlanView(planViewToResume());
    applyLighting();
    if (!tool) {
      tool = "select";
    }
    refresh();
  }

  /**
   * Return to the 3D view.
   * @param {boolean} keepTreeTool leave the tree tool running, so trees can be marked from a tilted view
   */
  function closePlanView(keepTreeTool) {
    const keepTool = keepTreeTool && tool === "tree";
    if (!planViewOn && (keepTool || !tool)) {
      return;
    }
    if (planViewOn) {
      planViewOn = false;
      savePlanView();
      app.scene.exitPlanView();
    }
    tool = keepTool ? "tree" : null;
    state.planViewActive = keepTool;
    draftLine = null;
    tapePoints = [];
    pointerGround = null;
    applyLighting();
    refresh();
  }

  /** Stop every plan tool and return to the 3D view, so terrain clicks select a site again. */
  function leavePlanView() {
    closePlanView(false);
  }

  function setTool(newTool) {
    if (newTool === "tree" && !planViewOn) {
      // The tree tool runs in the 3D view; a second press turns it off.
      if (!state.terrain || state.aligningOverlay) {
        return;
      }
      tool = tool === "tree" ? null : "tree";
      state.planViewActive = tool === "tree";
      applyLighting();
      refresh();
      return;
    }
    enterPlanView();
    if (!planViewOn) {
      return;
    }
    tool = newTool;
    // The tool of the selected line's own type reopens that line for editing.
    const selected = selection && selection.kind === "feature" ? findFeature(selection.id) : null;
    if (selected && selected.type === newTool && FEATURE_TYPES[newTool].isLine && !(draftLine && draftLine.editingId === selected.id)) {
      draftLine = { type: newTool, points: selected.points.slice(), editingId: selected.id, endChosen: false };
    } else if (draftLine && draftLine.type !== newTool) {
      draftLine = null;
    }
    if (newTool !== "measure") {
      tapePoints = [];
    }
    refresh();
  }

  function finishLine() {
    if (!draftLine) {
      return;
    }
    const edited = draftLine.editingId ? findFeature(draftLine.editingId) : null;
    if (draftLine.points.length > 1) {
      rememberForUndo();
      let feature = edited;
      if (feature) {
        feature.points = draftLine.points;
      } else {
        feature = { id: makeId("feature"), type: draftLine.type, label: "", points: draftLine.points };
        if (FEATURE_TYPES[feature.type].hasElectrical) {
          feature.electrical = electricalOf(feature);
        }
        activeScenario().features.push(feature);
      }
      selection = { kind: "feature", id: feature.id };
      draftLine = null;
      tool = "select";
      planChanged();
    } else {
      // Too few points to make a line: an edited line stays as it was.
      draftLine = null;
      tool = edited ? "select" : tool;
      refresh();
    }
  }

  function deleteSelection() {
    if (!selection) {
      return;
    }
    rememberForUndo();
    if (hasSelectedCorner()) {
      findFeature(selection.id).points.splice(selection.cornerIndex, 1);
      delete selection.cornerIndex;
      planChanged();
      return;
    }
    if (selection.kind === "tree") {
      plan.trees = plan.trees.filter(function (tree) { return tree.id !== selection.id; });
    } else {
      const scenario = activeScenario();
      scenario.features = scenario.features.filter(function (feature) { return feature.id !== selection.id; });
    }
    selection = null;
    planChanged();
  }

  /* ---------- screen geometry ---------- */

  /** Screen position of a saved point, or null when it is behind the camera. */
  function toScreen(point) {
    const uv = ground.uvFromLatLon(state.terrain, point.latitude, point.longitude);
    return app.scene.groundToScreen(uv.u, uv.v);
  }

  /**
   * Ground point under a pointer event, or null when the pointer misses the terrain.
   * Plan view converts the screen position directly. The 3D view casts a ray
   * at the terrain, which is slower, so it is used for clicks only.
   */
  function groundAt(event) {
    const uv = planViewOn
      ? app.scene.planViewPoint(event.clientX, event.clientY)
      : app.scene.pickPoint(event.clientX, event.clientY);
    return uv ? ground.latLonFromUv(state.terrain, uv.u, uv.v) : null;
  }

  function distanceFt(a, b) {
    const first = toMeters(a);
    const second = toMeters(b);
    return Math.hypot(second.eastM - first.eastM, second.southM - first.southM) * FEET_PER_METER;
  }

  /** The point halfway between two saved points. */
  function midpoint(a, b) {
    return { latitude: (a.latitude + b.latitude) / 2, longitude: (a.longitude + b.longitude) / 2 };
  }

  /** Screen distance in pixels from a pointer position to a saved point; Infinity when off screen. */
  function screenGap(position, point) {
    const screen = toScreen(point);
    return screen ? Math.hypot(screen.x - position.x, screen.y - position.y) : Infinity;
  }

  /** Radius of a tree's canopy on screen, pixels. */
  function canopyRadiusPx(tree) {
    const trunk = toMeters(tree);
    const edge = ground.latLonFromMeters(state.terrain, trunk.eastM + tree.canopyDiameterFt / 2 / FEET_PER_METER, trunk.southM);
    return screenGap(toScreen(tree) || { x: 0, y: 0 }, edge);
  }

  /**
   * What lies under a pointer position in plan view.
   * @returns {object|null} { kind: "vertex", feature, index } | { kind: "midpoint", feature, index } |
   *   { kind: "ring", tree } | { kind: "tree", tree } | { kind: "feature", feature }.
   *   A midpoint's index is that of the corner before it.
   */
  function hitTest(position) {
    const scenario = activeScenario();
    if (selection && selection.kind === "feature") {
      const feature = findFeature(selection.id);
      for (let index = 0; index < feature.points.length; index++) {
        if (screenGap(position, feature.points[index]) < HANDLE_REACH_PX) {
          return { kind: "vertex", feature: feature, index: index };
        }
      }
      if (FEATURE_TYPES[feature.type].isLine) {
        for (let index = 0; index < feature.points.length - 1; index++) {
          if (screenGap(position, midpoint(feature.points[index], feature.points[index + 1])) < HANDLE_REACH_PX - 2) {
            return { kind: "midpoint", feature: feature, index: index };
          }
        }
      }
    }
    if (selection && selection.kind === "tree") {
      const tree = findTree(selection.id);
      const fromTrunk = screenGap(position, tree);
      if (Math.abs(fromTrunk - canopyRadiusPx(tree)) < HANDLE_REACH_PX && fromTrunk > HANDLE_REACH_PX) {
        return { kind: "ring", tree: tree };
      }
    }
    for (const tree of plan.trees) {
      if (screenGap(position, tree) < Math.max(HANDLE_REACH_PX, canopyRadiusPx(tree) * 0.6)) {
        return { kind: "tree", tree: tree };
      }
    }
    if (!planViewOn || !pointerGround) {
      return null; // lines and points are picked in plan view only
    }
    const positionGround = ground.metersFromLatLon(state.terrain, pointerGround.latitude, pointerGround.longitude);
    for (let index = scenario.features.length - 1; index >= 0; index--) {
      const feature = scenario.features[index];
      if (!FEATURE_TYPES[feature.type].isLine) {
        if (screenGap(position, feature.points[0]) < HANDLE_REACH_PX + 2) {
          return { kind: "feature", feature: feature };
        }
      } else if (feature.points.length > 1) {
        // Compare on the ground, then convert the gap to pixels with the current zoom.
        const closest = ground.closestOnLine(positionGround, feature.points.map(toMeters));
        const closestScreen = toScreen(ground.latLonFromMeters(state.terrain, closest.eastM, closest.southM));
        if (closestScreen && Math.hypot(closestScreen.x - position.x, closestScreen.y - position.y) < HANDLE_REACH_PX - 2) {
          return { kind: "feature", feature: feature };
        }
      }
    }
    return null;
  }

  /* ---------- pointer and keyboard ---------- */

  const terrainCanvas = app.scene.canvas;
  let pointerDown = null; // { x, y, moved, drag }

  function pointerPosition(event) {
    const box = terrainCanvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  terrainCanvas.addEventListener("pointerdown", function (event) {
    if (!toolsActive() || event.button !== 0) {
      return;
    }
    pointerDown = { x: event.clientX, y: event.clientY, moved: false, drag: null };
    if (!planViewOn) {
      return; // in the 3D view a drag turns the camera; only clicks reach the tree tool
    }
    pointerGround = groundAt(event);
    if (tool === "select" || tool === "tree") {
      const hit = hitTest(pointerPosition(event));
      if (hit && hit.kind === "midpoint") {
        // A round handle becomes a new corner, which the same drag then moves.
        rememberForUndo();
        hit.feature.points.splice(hit.index + 1, 0, midpoint(hit.feature.points[hit.index], hit.feature.points[hit.index + 1]));
        selection = { kind: "feature", id: hit.feature.id, cornerIndex: hit.index + 1 };
        pointerDown.drag = { kind: "vertex", feature: hit.feature, index: hit.index + 1 };
        pointerDown.changed = true; // the plan already changed, and undo already holds the earlier state
        app.scene.setControlsEnabled(false);
        return;
      }
      const draggable = hit && (hit.kind === "vertex" || hit.kind === "ring" ||
        (hit.kind === "tree" && selection && selection.kind === "tree" && selection.id === hit.tree.id) ||
        (hit.kind === "feature" && !FEATURE_TYPES[hit.feature.type].isLine && selection && selection.id === hit.feature.id));
      if (draggable) {
        pointerDown.drag = hit;
        app.scene.setControlsEnabled(false); // the drag moves the handle, not the map
      }
    }
  });

  terrainCanvas.addEventListener("pointermove", function (event) {
    if (!toolsActive()) {
      return;
    }
    if (planViewOn) {
      pointerGround = groundAt(event);
    }
    if (!pointerDown) {
      return;
    }
    if (Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) > CLICK_TOLERANCE_PX) {
      if (!pointerDown.moved && pointerDown.drag && !pointerDown.changed) {
        rememberForUndo();
      }
      pointerDown.moved = true;
    }
    const drag = pointerDown.drag;
    if (pointerDown.moved && drag) {
      if (drag.kind === "vertex") {
        drag.feature.points[drag.index] = pointerGround;
      } else if (drag.kind === "feature") {
        drag.feature.points[0] = pointerGround;
      } else if (drag.kind === "tree") {
        drag.tree.latitude = pointerGround.latitude;
        drag.tree.longitude = pointerGround.longitude;
      } else if (drag.kind === "ring") {
        drag.tree.canopyDiameterFt = Math.max(2, 2 * distanceFt(drag.tree, pointerGround));
      }
      recomputeClearances();
    }
  });

  window.addEventListener("pointerup", function (event) {
    const down = pointerDown;
    pointerDown = null;
    if (!down) {
      return;
    }
    app.scene.setControlsEnabled(true);
    if (!toolsActive()) {
      return;
    }
    if (down.moved || down.changed) {
      if (down.drag) {
        planChanged();
      }
      return; // without a handle, the drag moved the map
    }
    if (event.target === terrainCanvas) {
      handleClick(event);
    }
  });

  terrainCanvas.addEventListener("pointerleave", function () {
    if (!pointerDown) {
      pointerGround = null;
    }
  });

  /** The marked tree whose trunk is under a pointer position, or null. */
  function treeAt(position) {
    return plan.trees.find(function (tree) { return screenGap(position, tree) < HANDLE_REACH_PX; }) || null;
  }

  /** The points ordered so that the end nearer a ground point comes last, ready to be extended. */
  function extendFromNearerEnd(points, point) {
    const nearerStart = distanceFt(points[0], point) < distanceFt(points[points.length - 1], point);
    return nearerStart ? points.slice().reverse() : points;
  }

  function handleClick(event) {
    const point = groundAt(event);
    if (!point) {
      return; // the click missed the terrain
    }
    if (planViewOn) {
      pointerGround = point;
    }
    const scenario = activeScenario();
    if (tool === "select") {
      const hit = hitTest(pointerPosition(event));
      selection = !hit ? null
        : hit.kind === "tree" || hit.kind === "ring" ? { kind: "tree", id: hit.tree.id }
        : hit.kind === "vertex" ? { kind: "feature", id: hit.feature.id, cornerIndex: hit.index }
        : { kind: "feature", id: hit.feature.id };
      refresh();
    } else if (tool === "tree") {
      const selectedTree = selection && selection.kind === "tree" ? findTree(selection.id) : null;
      const clickedTree = event.shiftKey ? null : treeAt(pointerPosition(event));
      if (clickedTree) {
        // A click on a marked tree selects it; it does not stack a second tree on top.
        selection = { kind: "tree", id: clickedTree.id };
        refresh();
        return;
      }
      rememberForUndo();
      if (event.shiftKey && selectedTree) {
        // Shift+click marks the canopy edge of the selected tree.
        selectedTree.canopyDiameterFt = Math.max(2, 2 * distanceFt(selectedTree, point));
      } else {
        const tree = { id: makeId("tree"), latitude: point.latitude, longitude: point.longitude, canopyDiameterFt: plan.settings.defaultCanopyDiameterFt };
        plan.trees.push(tree);
        selection = { kind: "tree", id: tree.id };
      }
      planChanged();
    } else if (tool === "transformer" || tool === "marker") {
      rememberForUndo();
      const feature = { id: makeId("feature"), type: tool, label: tool === "transformer" ? "Transformer" : "Point", points: [point] };
      scenario.features.push(feature);
      selection = { kind: "feature", id: feature.id };
      tool = "select";
      planChanged();
    } else if (tool === "measure") {
      tapePoints = tapePoints.length >= 2 ? [point] : tapePoints.concat([point]);
    } else if (FEATURE_TYPES[tool] && FEATURE_TYPES[tool].isLine) {
      if (!draftLine) {
        draftLine = { type: tool, points: [] };
      }
      if (draftLine.editingId && !draftLine.endChosen) {
        draftLine.points = extendFromNearerEnd(draftLine.points, point);
        draftLine.endChosen = true;
      }
      const last = draftLine.points[draftLine.points.length - 1];
      if (!last || distanceFt(last, point) / FEET_PER_METER > SMALLEST_POINT_GAP_M) {
        draftLine.points.push(point);
      }
      byId("planFinishButton").hidden = draftLine.points.length < 2;
    }
  }

  terrainCanvas.addEventListener("dblclick", function (event) {
    if (planViewOn && draftLine) {
      event.preventDefault();
      finishLine();
    }
  });

  window.addEventListener("keydown", function (event) {
    if (!toolsActive() || /INPUT|TEXTAREA|SELECT/.test(event.target.tagName || "")) {
      return;
    }
    if (event.key === "Escape" && !planViewOn) {
      leavePlanView(); // stops the tree tool in the 3D view
    } else if (event.key === "Enter") {
      finishLine();
    } else if (event.key === "Escape") {
      draftLine = null;
      tapePoints = [];
      selection = null;
      refresh();
    } else if (event.key === "Delete" || event.key === "Backspace") {
      if (draftLine && draftLine.points.length) {
        draftLine.points.pop();
      } else {
        deleteSelection();
      }
      event.preventDefault();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      if (event.shiftKey) {
        redo();
      } else {
        undo();
      }
      event.preventDefault();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
      redo();
      event.preventDefault();
    }
  });

  /* ---------- drawing ---------- */

  const planCanvas = byId("planCanvas");
  const context = planCanvas.getContext("2d");
  const SEGMENT_STEPS = 24; // points drawn along each line segment, so lines follow the ground in 3D
  const CORRIDOR_STEPS = 8; // points along each side of an easement corridor segment

  /** Trace a line on the canvas path, following the ground between its points. Returns false when nothing is on screen. */
  function traceLine(points) {
    let started = false;
    context.beginPath();
    for (let index = 0; index < points.length - 1; index++) {
      const from = points[index];
      const to = points[index + 1];
      for (let step = index === 0 ? 0 : 1; step <= SEGMENT_STEPS; step++) {
        const fraction = step / SEGMENT_STEPS;
        const screen = toScreen({
          latitude: from.latitude + (to.latitude - from.latitude) * fraction,
          longitude: from.longitude + (to.longitude - from.longitude) * fraction
        });
        if (!screen) {
          started = false;
          continue;
        }
        if (started) {
          context.lineTo(screen.x, screen.y);
        } else {
          context.moveTo(screen.x, screen.y);
          started = true;
        }
      }
    }
    return true;
  }

  /** Text with a dark outline, readable on any ground. */
  function drawLabel(text, x, y, color, align) {
    context.font = "600 13px IBM Plex Sans, Arial, sans-serif";
    context.textAlign = align || "left";
    context.lineWidth = 3.5;
    context.strokeStyle = "rgba(0, 0, 0, 0.8)";
    context.strokeText(text, x, y);
    context.fillStyle = color || "#ffffff";
    context.fillText(text, x, y);
  }

  function strokeLine(points, color, width, dash) {
    traceLine(points);
    context.lineJoin = context.lineCap = "round";
    context.setLineDash([]);
    context.strokeStyle = "rgba(0, 0, 0, 0.65)";
    context.lineWidth = width + 2.5;
    context.stroke();
    context.setLineDash(dash || []);
    context.strokeStyle = color;
    context.lineWidth = width;
    context.stroke();
    context.setLineDash([]);
  }

  /** Width of the easement corridor shown around a line, feet; 0 for none. */
  function corridorWidthFt(type) {
    return type === "trench" ? plan.settings.undergroundEasementFt : type === "overhead" ? plan.settings.overheadEasementFt : 0;
  }

  /**
   * Shade the easement corridor of a line: a band of the easement width centered
   * on the line. Each segment adds a four-sided shape and each corner a circle;
   * one fill joins them without darkening the overlaps.
   */
  function drawCorridor(feature) {
    const halfWidthM = corridorWidthFt(feature.type) / 2 / FEET_PER_METER;
    if (!halfWidthM) {
      return;
    }
    const points = feature.points.map(toMeters);
    context.beginPath();
    for (let index = 0; index < points.length - 1; index++) {
      const start = points[index];
      const end = points[index + 1];
      const lengthM = Math.hypot(end.eastM - start.eastM, end.southM - start.southM);
      if (!lengthM) {
        continue;
      }
      // Sideways offset, at right angles to the segment.
      const sideEast = -(end.southM - start.southM) / lengthM * halfWidthM;
      const sideSouth = (end.eastM - start.eastM) / lengthM * halfWidthM;
      const outline = [];
      for (let step = 0; step <= CORRIDOR_STEPS; step++) {
        const fraction = step / CORRIDOR_STEPS;
        outline.push([start.eastM + (end.eastM - start.eastM) * fraction - sideEast, start.southM + (end.southM - start.southM) * fraction - sideSouth]);
      }
      for (let step = CORRIDOR_STEPS; step >= 0; step--) {
        const fraction = step / CORRIDOR_STEPS;
        outline.push([start.eastM + (end.eastM - start.eastM) * fraction + sideEast, start.southM + (end.southM - start.southM) * fraction + sideSouth]);
      }
      let started = false;
      for (const [eastM, southM] of outline) {
        const screen = toScreen(ground.latLonFromMeters(state.terrain, eastM, southM));
        if (!screen) {
          continue;
        }
        if (started) {
          context.lineTo(screen.x, screen.y);
        } else {
          context.moveTo(screen.x, screen.y);
          started = true;
        }
      }
      context.closePath();
      if (index > 0) {
        addGroundCircle(feature.points[index], corridorWidthFt(feature.type) / 2);
      }
    }
    context.globalAlpha = 0.22;
    context.fillStyle = FEATURE_TYPES[feature.type].color;
    context.fill();
    context.globalAlpha = 1;
  }

  /** Mark the poles of an overhead line. The first point is the existing line, drawn hollow. */
  function drawPoles(feature) {
    const measured = quantities.get(feature.id);
    if (!measured || !measured.poles) {
      return;
    }
    const color = FEATURE_TYPES[feature.type].color;
    const existing = toScreen(feature.points[0]);
    if (existing) {
      context.beginPath();
      context.arc(existing.x, existing.y, 5, 0, Math.PI * 2);
      context.lineWidth = 2;
      context.strokeStyle = color;
      context.stroke();
    }
    for (const spot of measured.poles.spots) {
      const screen = toScreen(ground.latLonFromMeters(state.terrain, spot.eastM, spot.southM));
      if (screen) {
        context.beginPath();
        context.arc(screen.x, screen.y, 4.5, 0, Math.PI * 2);
        context.fillStyle = "#3b2a1a";
        context.fill();
        context.lineWidth = 2;
        context.strokeStyle = color;
        context.stroke();
      }
    }
  }

  function drawFeature(feature) {
    const type = FEATURE_TYPES[feature.type];
    const isSelected = selection && selection.kind === "feature" && selection.id === feature.id;
    if (type.isLine) {
      if (feature.points.length < 2) {
        return;
      }
      drawCorridor(feature);
      strokeLine(feature.points, type.color, isSelected ? 4 : 2.5, type.dash);
      drawPoles(feature);
      const middle = Math.floor((feature.points.length - 1) / 2);
      const from = toScreen(feature.points[middle]);
      const to = toScreen(feature.points[middle + 1]);
      if (from && to) {
        drawLabel(formatFeet(groundLengthFt(feature)) + (feature.label ? "  " + feature.label : ""), (from.x + to.x) / 2 + 8, (from.y + to.y) / 2 - 8, type.color);
      }
      if (isSelected && planViewOn && tool === "select") {
        // Round handles between corners add a corner; square handles are the corners.
        for (let index = 0; index < feature.points.length - 1; index++) {
          const screen = toScreen(midpoint(feature.points[index], feature.points[index + 1]));
          if (screen) {
            context.beginPath();
            context.arc(screen.x, screen.y, 4, 0, Math.PI * 2);
            context.fillStyle = "rgba(255, 255, 255, 0.75)";
            context.fill();
            context.lineWidth = 1.2;
            context.strokeStyle = "#000000";
            context.stroke();
          }
        }
        feature.points.forEach(function (point, index) {
          const screen = toScreen(point);
          if (screen) {
            const half = selection.cornerIndex === index ? 6 : 4.5;
            context.fillStyle = selection.cornerIndex === index ? type.color : "#ffffff";
            context.strokeStyle = "#000000";
            context.lineWidth = 1.5;
            context.fillRect(screen.x - half, screen.y - half, 2 * half, 2 * half);
            context.strokeRect(screen.x - half, screen.y - half, 2 * half, 2 * half);
          }
        });
      }
    } else {
      const screen = toScreen(feature.points[0]);
      if (!screen) {
        return;
      }
      const half = isSelected ? 9 : 7;
      context.fillStyle = type.color;
      context.strokeStyle = "#000000";
      context.lineWidth = 2;
      context.fillRect(screen.x - half, screen.y - half, 2 * half, 2 * half);
      context.strokeRect(screen.x - half, screen.y - half, 2 * half, 2 * half);
      if (feature.type === "transformer") {
        context.fillStyle = "#000000";
        context.font = "700 11px Arial, sans-serif";
        context.textAlign = "center";
        context.fillText("T", screen.x, screen.y + 4);
      }
      drawLabel(feature.label || type.name, screen.x + half + 5, screen.y + 4, type.color);
    }
  }

  /** Start a new path holding a circle on the ground around a saved point. */
  function traceGroundCircle(center, radiusFt) {
    context.beginPath();
    addGroundCircle(center, radiusFt);
  }

  /** Add a circle on the ground to the current path, drawn through 32 projected points. */
  function addGroundCircle(center, radiusFt) {
    const middle = toMeters(center);
    const radiusM = radiusFt / FEET_PER_METER;
    let started = false;
    for (let step = 0; step <= 32; step++) {
      const angle = step / 32 * Math.PI * 2;
      const screen = toScreen(ground.latLonFromMeters(state.terrain, middle.eastM + Math.cos(angle) * radiusM, middle.southM + Math.sin(angle) * radiusM));
      if (!screen) {
        started = false;
        continue;
      }
      if (started) {
        context.lineTo(screen.x, screen.y);
      } else {
        context.moveTo(screen.x, screen.y);
        started = true;
      }
    }
  }

  function drawTree(tree, tooClose) {
    const trunk = toScreen(tree);
    if (!trunk) {
      return;
    }
    const isSelected = selection && selection.kind === "tree" && selection.id === tree.id;
    const color = tooClose ? CONFLICT_COLOR : TREE_COLOR;
    traceGroundCircle(tree, tree.canopyDiameterFt / 2);
    context.fillStyle = tooClose ? "rgba(255, 59, 48, 0.25)" : "rgba(88, 224, 106, 0.18)";
    context.fill();
    context.setLineDash([]);
    context.lineWidth = isSelected ? 3.5 : 2;
    context.strokeStyle = color;
    context.stroke();
    // Dashed ring: how close a buried line may come.
    traceGroundCircle(tree, tree.canopyDiameterFt / 2 + plan.settings.clearanceBeyondCanopyFt);
    context.setLineDash([3, 4]);
    context.lineWidth = 1;
    context.stroke();
    context.setLineDash([]);
    context.beginPath();
    context.arc(trunk.x, trunk.y, 2.5, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
  }

  /** A thin line from a tree to the closest point of a line, with the distance. */
  function drawConnector(entry) {
    const from = toScreen(entry.tree);
    const to = toScreen(entry.closestPoint);
    if (!from || !to) {
      return;
    }
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.lineWidth = 1.5;
    context.setLineDash(entry.tooClose ? [] : [4, 4]);
    context.strokeStyle = entry.tooClose ? CONFLICT_COLOR : "#ffffff";
    context.stroke();
    context.setLineDash([]);
    drawLabel(formatFeet(entry.trunkFt), (from.x + to.x) / 2 + 5, (from.y + to.y) / 2 - 4, entry.tooClose ? "#ff8d86" : "#ffffff");
  }

  /** Redraw the plan over the terrain. Called every frame. */
  function draw() {
    const stage = byId("stage");
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const pixelRatio = Math.min(2, window.devicePixelRatio || 1);
    if (planCanvas.width !== Math.round(width * pixelRatio) || planCanvas.height !== Math.round(height * pixelRatio)) {
      planCanvas.width = Math.round(width * pixelRatio);
      planCanvas.height = Math.round(height * pixelRatio);
    }
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, width, height);
    if (planViewOn) {
      rememberPlanView();
    }
    if (!state.terrain || !byId("planVisible").checked) {
      return;
    }
    const scenario = activeScenario();

    // Other scenarios, faint and without labels, for comparison.
    if (byId("planGhost").checked) {
      context.globalAlpha = 0.35;
      for (const other of plan.scenarios) {
        if (other === scenario) {
          continue;
        }
        for (const feature of other.features) {
          const type = FEATURE_TYPES[feature.type];
          if (type.isLine && feature.points.length > 1) {
            strokeLine(feature.points, type.color, 2, type.dash);
          } else if (!type.isLine) {
            const screen = toScreen(feature.points[0]);
            if (screen) {
              context.fillStyle = type.color;
              context.fillRect(screen.x - 5, screen.y - 5, 10, 10);
            }
          }
        }
      }
      context.globalAlpha = 1;
    }

    const treesTooClose = new Set();
    for (const entry of clearances) {
      entry.clearance.conflicts.forEach(function (conflict) { treesTooClose.add(conflict.tree.id); });
    }
    for (const tree of plan.trees) {
      drawTree(tree, treesTooClose.has(tree.id));
    }
    scenario.features.forEach(function (feature) {
      if (!(draftLine && draftLine.editingId === feature.id)) {
        drawFeature(feature); // a line being edited is drawn as the draft instead
      }
    });

    // For every line: its closest tree, and every tree that is too close.
    for (const entry of clearances) {
      const shown = new Map();
      if (entry.clearance.nearest) {
        shown.set(entry.clearance.nearest.tree.id, entry.clearance.nearest);
      }
      entry.clearance.conflicts.forEach(function (conflict) { shown.set(conflict.tree.id, conflict); });
      shown.forEach(drawConnector);
    }

    // The line being drawn, with its length and closest tree so far.
    if (draftLine) {
      const type = FEATURE_TYPES[draftLine.type];
      // Before the first click of an edit, preview the extension from the nearer end.
      const ordered = draftLine.editingId && !draftLine.endChosen && pointerGround
        ? extendFromNearerEnd(draftLine.points, pointerGround)
        : draftLine.points;
      const points = pointerGround ? ordered.concat([pointerGround]) : ordered;
      if (points.length > 1) {
        strokeLine(points, type.color, 2.5, [6, 4]);
      }
      for (const point of draftLine.points) {
        const screen = toScreen(point);
        if (screen) {
          context.beginPath();
          context.arc(screen.x, screen.y, 4, 0, Math.PI * 2);
          context.fillStyle = type.color;
          context.fill();
        }
      }
      const end = pointerGround && toScreen(pointerGround);
      if (end && points.length > 1) {
        let text = formatFeet(planQuantities.measureGroundLength(state.terrain, points.map(toMeters)).groundM * FEET_PER_METER);
        const clearance = measureClearance(draftLine.type, points);
        if (clearance.nearest) {
          text += "   nearest tree " + formatFeet(clearance.nearest.trunkFt);
        }
        drawLabel(text, end.x + 12, end.y - 10, type.color);
      }
    }

    // Tape measure.
    const tape = tapePoints.length === 1 && pointerGround ? tapePoints.concat([pointerGround]) : tapePoints;
    if (tape.length === 2) {
      strokeLine(tape, "#ffffff", 2, [2, 3]);
      const from = toScreen(tape[0]);
      const to = toScreen(tape[1]);
      if (from && to) {
        drawLabel(formatFeet(distanceFt(tape[0], tape[1])), (from.x + to.x) / 2 + 6, (from.y + to.y) / 2 - 6);
      }
    }
  }

  /* ---------- controls ---------- */

  byId("planViewButton").onclick = function () {
    if (planViewOn) {
      closePlanView(true); // the tree tool carries over into the 3D view
    } else {
      enterPlanView();
    }
  };
  document.querySelectorAll("[data-plan-tool]").forEach(function (button) {
    button.onclick = function () {
      setTool(button.dataset.planTool);
    };
  });
  byId("planFinishButton").onclick = finishLine;
  byId("planUndoButton").onclick = undo;
  byId("planRedoButton").onclick = redo;
  byId("planPlainLight").onchange = applyLighting;

  // The right panel shows either the site report or the route plan.
  function showTab(showPlan) {
    byId("reportTab").setAttribute("aria-selected", !showPlan);
    byId("planTab").setAttribute("aria-selected", showPlan);
    byId("reportPane").hidden = showPlan;
    byId("planPane").hidden = !showPlan;
    if (!showPlan) {
      leavePlanView(); // terrain clicks select a site again
      app.charts.draw();
    }
    refresh();
  }
  byId("reportTab").onclick = function () {
    showTab(false);
  };
  byId("planTab").onclick = function () {
    showTab(true);
  };

  // Keep the view when the page closes while plan view is open.
  window.addEventListener("pagehide", savePlanView);

  /**
   * A new terrain is shown: leave plan view and measure the plan against the new ground.
   * The first terrain after the page opens returns to plan view if it was open when the page closed.
   */
  function onTerrain() {
    const reopen = awaitingFirstTerrain && reopenPlanViewAtStart;
    awaitingFirstTerrain = false;
    leavePlanView();
    if (reopen) {
      showTab(true);
      enterPlanView();
    }
    refresh();
  }

  refresh();

  /* ---------- access for the scenario, comparison, settings and file controls (plan-scenarios.js) ---------- */

  /** Replace the whole plan, for example with one opened from a file. Undo brings the old plan back. */
  function replacePlan(newPlanObject) {
    rememberForUndo();
    plan = newPlanObject;
    selection = null;
    draftLine = null;
    planChanged();
  }

  /** Make another scenario the one being drawn and measured. */
  function selectScenario(id) {
    plan.activeScenarioId = id;
    selection = null;
    draftLine = null;
    planChanged();
  }

  app.plan = {
    onTerrain: onTerrain,
    leavePlanView: leavePlanView,
    draw: draw,
    getPlan: function () { return plan; },
    newPlan: newPlan,
    normalizePlan: normalizePlan,
    replacePlan: replacePlan,
    activeScenario: activeScenario,
    selectScenario: selectScenario,
    measureScenario: measureScenario,
    summarizeScenario: summarizeScenario,
    rememberForUndo: rememberForUndo,
    planChanged: planChanged,
    makeId: makeId,
    formatFeet: formatFeet,
    /** Register a function to run after every refresh of the plan panel. */
    onRefresh: function (listener) { refreshListeners.push(listener); }
  };
})(window.SolarLidar = window.SolarLidar || {});
