/* Controls around the route plan: scenarios and their comparison, the editable
   rules and rates, and saving the plan to a file or opening one.
   The plan itself, its tools and its drawing live in plan.js. */
(function (app) {
  "use strict";

  const byId = app.byId;
  const state = app.state;
  const plans = app.plan;
  const planCosts = app.planCosts;
  const VOLTAGE_DROP_WARNING_PERCENT = 3;

  /**
   * Editable numbers under "Rules and rates": [group, key, label, unit, step].
   * The group is the part of the plan holding the value: settings or rates.
   */
  const CONFIG_FIELDS = [
    ["settings", "clearanceBeyondCanopyFt", "Buried lines stay this far beyond every canopy", "ft", 1],
    ["settings", "overheadEasementFt", "Overhead easement width", "ft", 1],
    ["settings", "undergroundEasementFt", "Underground easement width", "ft", 1],
    ["settings", "defaultCanopyDiameterFt", "Canopy diameter of a new tree mark", "ft", 1],
    ["settings", "maxPoleSpanFt", "Longest span between poles", "ft", 10],
    ["settings", "conduitEndAllowanceFt", "Extra conduit at each end of a trench", "ft", 1],
    ["settings", "cableEndAllowanceFt", "Extra cable at each end, beyond the conduit", "ft", 1],
    ["settings", "wastePercent", "Waste added to conduit and cable", "%", 1],
    ["settings", "defaultVolts", "Voltage of a new private line", "V", 1],
    ["settings", "defaultAmps", "Current of a new private line", "A", 1],
    ["rates", "trenchingPerFt", "Trenching", "$ per ft", 0.5],
    ["rates", "conduitPerFt", "Conduit", "$ per ft", 0.25],
    ["rates", "utilityCablePerFt", "Utility cable", "$ per ft", 0.5],
    ["rates", "privateCablePerFt", "Private cable", "$ per ft", 0.25],
    ["rates", "overheadWirePerFt", "Overhead wire", "$ per ft", 0.5],
    ["rates", "polePerEach", "Each new pole", "$", 100],
    ["rates", "guyPerEach", "Each guy wire and anchor", "$", 100],
    ["rates", "padTransformer", "Pad-mount transformer", "$", 100],
    ["rates", "poleTransformer", "Pole-mount transformer", "$", 100]
  ];

  /* ---------- scenarios ---------- */

  function renderScenarioPicker() {
    const plan = plans.getPlan();
    const select = byId("planScenario");
    select.textContent = "";
    for (const scenario of plan.scenarios) {
      const option = document.createElement("option");
      option.value = scenario.id;
      option.textContent = scenario.name;
      select.appendChild(option);
    }
    select.value = plans.activeScenario().id;
    byId("planScenarioDelete").disabled = plan.scenarios.length < 2;
  }

  byId("planScenario").onchange = function () {
    plans.selectScenario(byId("planScenario").value);
  };

  byId("planScenarioNew").onclick = function () {
    const plan = plans.getPlan();
    plans.rememberForUndo();
    const scenario = { id: plans.makeId("scenario"), name: "Scenario " + (plan.scenarios.length + 1), features: [] };
    plan.scenarios.push(scenario);
    plans.selectScenario(scenario.id);
  };

  // A copy keeps every line and point of the scenario, under new ids, so the two can then diverge.
  byId("planScenarioCopy").onclick = function () {
    const plan = plans.getPlan();
    const source = plans.activeScenario();
    plans.rememberForUndo();
    const copy = JSON.parse(JSON.stringify(source));
    copy.id = plans.makeId("scenario");
    copy.name = source.name + " copy";
    copy.features.forEach(function (feature) {
      feature.id = plans.makeId("feature");
    });
    plan.scenarios.push(copy);
    plans.selectScenario(copy.id);
  };

  byId("planScenarioDelete").onclick = function () {
    const plan = plans.getPlan();
    if (plan.scenarios.length < 2) {
      return;
    }
    plans.rememberForUndo();
    const removedId = plans.activeScenario().id;
    plan.scenarios = plan.scenarios.filter(function (scenario) { return scenario.id !== removedId; });
    plans.selectScenario(plan.scenarios[0].id);
  };

  byId("planScenarioRename").onclick = function () {
    const row = byId("planRenameRow");
    row.hidden = !row.hidden;
    if (!row.hidden) {
      byId("planScenarioName").value = plans.activeScenario().name;
      byId("planScenarioName").focus();
      byId("planScenarioName").select();
    }
  };

  function saveScenarioName() {
    const name = byId("planScenarioName").value.trim();
    if (name) {
      plans.rememberForUndo();
      plans.activeScenario().name = name;
    }
    byId("planRenameRow").hidden = true;
    plans.planChanged();
  }
  byId("planRenameSave").onclick = saveScenarioName;
  byId("planScenarioName").onkeydown = function (event) {
    if (event.key === "Enter") {
      saveScenarioName();
    }
  };

  /* ---------- comparison ---------- */

  /**
   * One column per scenario, one row per quantity, so any number of quantities
   * fits a narrow panel. A click on a column heading opens that scenario.
   */
  function renderComparison() {
    const plan = plans.getPlan();
    const table = byId("planCompare");
    table.textContent = "";
    if (!state.terrain) {
      byId("planCompareNote").textContent = "Load terrain to compare scenarios.";
      return;
    }
    const activeId = plans.activeScenario().id;
    const summaries = plan.scenarios.map(function (scenario) {
      return { scenario: scenario, summary: plans.summarizeScenario(scenario, plans.measureScenario(scenario)) };
    });

    const header = document.createElement("tr");
    header.appendChild(document.createElement("th"));
    for (const entry of summaries) {
      const cell = document.createElement("th");
      cell.textContent = entry.scenario.name;
      cell.className = "pick" + (entry.scenario.id === activeId ? " active" : "");
      cell.onclick = function () {
        plans.selectScenario(entry.scenario.id);
      };
      header.appendChild(cell);
    }
    table.appendChild(header);

    const feet = function (value) {
      return value > 0 ? plans.formatFeet(value) : "–";
    };
    const count = function (value) {
      return value > 0 ? String(value) : "–";
    };
    const rows = [
      ["Trench to dig", function (totals) { return feet(totals.trenchFt); }],
      ["Conduit to buy", function (totals) { return feet(totals.conduitFt); }],
      ["Utility cable", function (totals) { return feet(totals.utilityCableFt); }],
      ["Private cable", function (totals) { return feet(totals.privateCableFt); }],
      ["Overhead wire", function (totals) { return feet(totals.overheadWireFt); }],
      ["New poles", function (totals) { return count(totals.poles); }],
      ["Transformers", function (totals) { return count(totals.transformers); }],
      ["Property lines crossed", function (totals) { return String(totals.crossings); }],
      ["Trees too close", function (totals) { return String(totals.treesTooClose); }, function (totals) { return totals.treesTooClose > 0; }],
      ["Closest canopy", function (totals) { return isFinite(totals.closestCanopyFt) ? plans.formatFeet(totals.closestCanopyFt) : "–"; }],
      ["Highest voltage drop", function (totals) { return totals.highestDropPercent > 0 ? totals.highestDropPercent.toFixed(1) + "%" : "–"; },
        function (totals) { return totals.highestDropPercent > VOLTAGE_DROP_WARNING_PERCENT; }]
    ];
    for (const [label, format, isWarning] of rows) {
      const row = document.createElement("tr");
      const name = document.createElement("td");
      name.textContent = label;
      row.appendChild(name);
      for (const entry of summaries) {
        const cell = document.createElement("td");
        cell.textContent = format(entry.summary.totals);
        cell.className = (entry.scenario.id === activeId ? "active" : "") + (isWarning && isWarning(entry.summary.totals) ? " high" : "");
        row.appendChild(cell);
      }
      table.appendChild(row);
    }
    const costRow = document.createElement("tr");
    costRow.className = "total";
    const costName = document.createElement("td");
    costName.textContent = "Rough cost";
    costRow.appendChild(costName);
    for (const entry of summaries) {
      const cell = document.createElement("td");
      cell.textContent = entry.summary.price.total > 0 ? planCosts.formatDollars(entry.summary.price.total) : "–";
      cell.className = entry.scenario.id === activeId ? "active" : "";
      costRow.appendChild(cell);
    }
    table.appendChild(costRow);
    byId("planCompareNote").textContent = "Trees are shared by every scenario. Costs are planning figures from the rates below; replace them with written quotes.";
  }

  /* ---------- rules and rates ---------- */

  /** Build the inputs once; later refreshes only update their values. */
  function buildConfig() {
    const box = byId("planConfig");
    box.textContent = "";
    let lastGroup = "";
    for (const [group, key, label, unit, step] of CONFIG_FIELDS) {
      if (group !== lastGroup) {
        const heading = document.createElement("h3");
        heading.textContent = group === "settings" ? "Rules and allowances" : "Rates for the rough cost";
        box.appendChild(heading);
        lastGroup = group;
      }
      const row = document.createElement("label");
      row.className = "config-row";
      row.htmlFor = "planConfig-" + key;
      const text = document.createElement("span");
      text.textContent = label + ", " + unit;
      const input = document.createElement("input");
      input.type = "number";
      input.id = "planConfig-" + key;
      input.min = 0;
      input.step = step;
      // One undo step per visit to a field, not one per keystroke.
      input.onfocus = function () {
        input.dataset.remembered = "";
      };
      input.oninput = function () {
        const value = parseFloat(input.value);
        if (!(value >= 0)) {
          return;
        }
        if (!input.dataset.remembered) {
          plans.rememberForUndo();
          input.dataset.remembered = "1";
        }
        plans.getPlan()[group][key] = value;
        plans.planChanged();
      };
      row.append(text, input);
      box.appendChild(row);
    }
  }

  /** Show the plan's current values, leaving alone the field being typed in. */
  function renderConfig() {
    const plan = plans.getPlan();
    for (const [group, key] of CONFIG_FIELDS) {
      const input = byId("planConfig-" + key);
      if (input !== document.activeElement) {
        input.value = plan[group][key];
      }
    }
  }

  byId("planConfigReset").onclick = function () {
    const plan = plans.getPlan();
    const defaults = plans.newPlan();
    plans.rememberForUndo();
    plan.settings = defaults.settings;
    plan.rates = defaults.rates;
    plans.planChanged();
  };

  /* ---------- plan file ---------- */

  function setFileStatus(message, warn) {
    const element = byId("planFileStatus");
    element.textContent = message;
    element.className = "status" + (warn ? " warn" : "");
  }

  /** Save the whole plan as a JSON file through the browser's download. */
  byId("planExportButton").onclick = function () {
    const plan = plans.getPlan();
    const today = new Date();
    const stamp = today.getFullYear() + "-" + String(today.getMonth() + 1).padStart(2, "0") + "-" + String(today.getDate()).padStart(2, "0");
    const url = URL.createObjectURL(new Blob([JSON.stringify(plan, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "route-plan-" + stamp + ".json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setFileStatus("Saved route-plan-" + stamp + ".json to your downloads: " + plan.scenarios.length + " scenario" + (plan.scenarios.length === 1 ? "" : "s") +
      ", " + plan.trees.length + " tree" + (plan.trees.length === 1 ? "" : "s") + ", with the rules and rates.");
  };

  byId("planImportFile").onchange = async function (event) {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) {
      return;
    }
    let opened = null;
    try {
      opened = plans.normalizePlan(JSON.parse(await file.text()));
    } catch (error) {
      opened = null;
    }
    if (!opened) {
      setFileStatus(file.name + " is not a route plan saved by this page.", true);
      return;
    }
    plans.replacePlan(opened);
    setFileStatus("Opened " + file.name + ": " + opened.scenarios.length + " scenario" + (opened.scenarios.length === 1 ? "" : "s") + ", " +
      opened.trees.length + " tree" + (opened.trees.length === 1 ? "" : "s") + ". Undo brings back the plan it replaced.");
  };

  /** Open the sample plan shipped in samples/central-park.js in place of the current plan. */
  byId("planSampleButton").onclick = function () {
    const sample = app.samplePlan ? plans.normalizePlan(JSON.parse(JSON.stringify(app.samplePlan))) : null;
    if (!sample) {
      setFileStatus("The sample plan did not load. Check that the samples folder sits beside index.html.", true);
      return;
    }
    plans.replacePlan(sample);
    const terrain = app.state.terrain;
    const firstTree = sample.trees[0];
    const place = terrain && firstTree ? app.ground.uvFromLatLon(terrain, firstTree.latitude, firstTree.longitude) : null;
    const onTerrain = place && place.u >= 0 && place.u <= 1 && place.v >= 0 && place.v <= 1;
    setFileStatus("Loaded the sample plan: " + sample.trees.length + " trees and a utility trench. Undo brings back the plan it replaced." +
      (onTerrain ? "" : " It lies outside this terrain: pick the place \"Central Park, New York, NY\" at 2 km and load it."), !onTerrain);
  };

  /* ---------- startup ---------- */

  buildConfig();
  plans.onRefresh(function () {
    renderScenarioPicker();
    renderComparison();
    renderConfig();
  });
  renderScenarioPicker();
  renderComparison();
  renderConfig();
})(window.SolarLidar = window.SolarLidar || {});
