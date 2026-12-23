/* Totals and rough costs for one scenario of the route plan.
   Pure calculation; the rates are planning figures the user can edit. */
(function (app) {
  "use strict";

  /**
   * Starting rates in dollars. Pole, guy wire and transformer figures come from a
   * phone estimate by the utility; the per-foot figures are rough estimates.
   * All of them are meant to be replaced with written quotes.
   */
  const DEFAULT_RATES = {
    trenchingPerFt: 4,        // digging and backfilling with your own equipment
    conduitPerFt: 3.5,
    utilityCablePerFt: 12,    // utility's buried high-voltage cable, installed
    privateCablePerFt: 3.25,  // your own low-voltage cable
    overheadWirePerFt: 0,     // overhead line cost is carried by the poles by default
    polePerEach: 7000,
    guyPerEach: 2000,         // guy wire and anchor
    padTransformer: 8000,     // sits on the ground at the end of a buried utility line
    poleTransformer: 6000     // hangs on a pole at the end of an overhead line
  };

  /**
   * Add up one scenario.
   *
   * @param {object[]} entries one per line: { type, measured, clearance }, where
   *   measured comes from planQuantities.measureLine and clearance from the plan
   * @param {number} transformers transformer points in the scenario
   * @returns {object} lengths in feet and counts; closestCanopyFt is Infinity and
   *   highestDropPercent is 0 when nothing was measured
   */
  function totalsOf(entries, transformers) {
    const totals = {
      trenchFt: 0,
      conduitFt: 0,
      utilityCableFt: 0,
      privateCableFt: 0,
      overheadWireFt: 0,
      poles: 0,
      guys: 0,
      transformers: transformers,
      crossings: 0,
      treesTooClose: 0,
      closestCanopyFt: Infinity,
      highestDropPercent: 0
    };
    const treesTooClose = new Set();
    for (const entry of entries) {
      const measured = entry.measured;
      if (entry.clearance) {
        entry.clearance.conflicts.forEach(function (conflict) { treesTooClose.add(conflict.tree.id); });
        if (entry.clearance.nearest) {
          totals.closestCanopyFt = Math.min(totals.closestCanopyFt, entry.clearance.nearest.canopyFt);
        }
      }
      if (entry.type === "boundary") {
        continue; // property lines carry no materials
      }
      totals.trenchFt += measured.trenchFt;
      totals.conduitFt += measured.conduitFt;
      totals.crossings += measured.crossings;
      if (entry.type === "overhead") {
        totals.overheadWireFt += measured.cableFt;
        totals.poles += measured.poles.count;
        totals.guys += measured.guys;
      } else if (entry.type === "trench") {
        totals.utilityCableFt += measured.cableFt;
      } else {
        totals.privateCableFt += measured.cableFt;
      }
      if (measured.voltage) {
        totals.highestDropPercent = Math.max(totals.highestDropPercent, measured.voltage.dropPercent);
      }
    }
    totals.treesTooClose = treesTooClose.size;
    return totals;
  }

  /**
   * Price a scenario's totals.
   * A transformer is priced as pad-mount when the scenario has a buried utility
   * line, otherwise as pole-mount.
   *
   * @returns {{items: object[], total: number}} items are { label, quantity, unit, cost },
   *   unit "ft" or "each"; items with nothing to buy are left out
   */
  function priceOf(totals, rates) {
    const transformerRate = totals.utilityCableFt > 0 ? rates.padTransformer : rates.poleTransformer;
    const candidates = [
      { label: "Trench to dig", quantity: totals.trenchFt, unit: "ft", cost: totals.trenchFt * rates.trenchingPerFt },
      { label: "Conduit to buy", quantity: totals.conduitFt, unit: "ft", cost: totals.conduitFt * rates.conduitPerFt },
      { label: "Utility cable", quantity: totals.utilityCableFt, unit: "ft", cost: totals.utilityCableFt * rates.utilityCablePerFt },
      { label: "Private cable", quantity: totals.privateCableFt, unit: "ft", cost: totals.privateCableFt * rates.privateCablePerFt },
      { label: "Overhead wire", quantity: totals.overheadWireFt, unit: "ft", cost: totals.overheadWireFt * rates.overheadWirePerFt },
      { label: "New poles", quantity: totals.poles, unit: "each", cost: totals.poles * rates.polePerEach },
      { label: "Guy wires", quantity: totals.guys, unit: "each", cost: totals.guys * rates.guyPerEach },
      { label: "Transformers", quantity: totals.transformers, unit: "each", cost: totals.transformers * transformerRate }
    ];
    const items = candidates.filter(function (item) { return item.quantity > 0; });
    return {
      items: items,
      total: items.reduce(function (sum, item) { return sum + item.cost; }, 0)
    };
  }

  /** Dollars as text, rounded to the dollar: "$12,345". */
  function formatDollars(amount) {
    return "$" + Math.round(amount).toLocaleString();
  }

  app.planCosts = {
    DEFAULT_RATES: DEFAULT_RATES,
    totalsOf: totalsOf,
    priceOf: priceOf,
    formatDollars: formatDollars
  };
})(window.SolarLidar = window.SolarLidar || {});
