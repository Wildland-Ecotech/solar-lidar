/* Sample route plan at Central Park, New York: marked trees, one utility trench
   and a transformer. Made on the page with "Save the plan to a file".

   It is a script and not a .json file because a page opened from disk cannot
   read other files; "Load sample plan" on the Route plan tab opens it. To see it,
   load the "Central Park, New York, NY" place at 2 km. */
(function (app) {
  "use strict";

  app.samplePlan = {
    "version": 1,
    "settings": {
      "clearanceBeyondCanopyFt": 10,
      "overheadEasementFt": 20,
      "undergroundEasementFt": 10,
      "defaultCanopyDiameterFt": 64,
      "maxPoleSpanFt": 290,
      "conduitEndAllowanceFt": 5,
      "cableEndAllowanceFt": 10,
      "wastePercent": 5,
      "defaultVolts": 240,
      "defaultAmps": 48,
      "defaultConductorId": "al-4/0"
    },
    "rates": {
      "trenchingPerFt": 4,
      "conduitPerFt": 3.5,
      "utilityCablePerFt": 12,
      "privateCablePerFt": 3.25,
      "overheadWirePerFt": 0,
      "polePerEach": 7000,
      "guyPerEach": 2000,
      "padTransformer": 8000,
      "poleTransformer": 6000
    },
    "trees": [
      {
        "id": "tree-my5p7huo",
        "latitude": 40.78247168575949,
        "longitude": -73.96654726382323,
        "canopyDiameterFt": 70
      },
      {
        "id": "tree-my5p7hup",
        "latitude": 40.78250531525352,
        "longitude": -73.96673576605832,
        "canopyDiameterFt": 68
      },
      {
        "id": "tree-my5p7huq",
        "latitude": 40.782326592984035,
        "longitude": -73.96706498179715,
        "canopyDiameterFt": 69
      },
      {
        "id": "tree-my5p7hur",
        "latitude": 40.78193760873985,
        "longitude": -73.96703641264273,
        "canopyDiameterFt": 62
      },
      {
        "id": "tree-my5p7hus",
        "latitude": 40.78240685553172,
        "longitude": -73.96529026882506,
        "canopyDiameterFt": 80
      },
      {
        "id": "tree-my5p7hut",
        "latitude": 40.78267200562781,
        "longitude": -73.96598756065319,
        "canopyDiameterFt": 80
      },
      {
        "id": "tree-my5pvien",
        "latitude": 40.78049283276989,
        "longitude": -73.96592876401787,
        "canopyDiameterFt": 70
      },
      {
        "id": "tree-my5pvieo",
        "latitude": 40.780035608363505,
        "longitude": -73.96614290830706,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pviep",
        "latitude": 40.78015312475036,
        "longitude": -73.96656084399267,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pvieq",
        "latitude": 40.78012570423021,
        "longitude": -73.96677837609347,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pvier",
        "latitude": 40.78008783786877,
        "longitude": -73.96709696659542,
        "canopyDiameterFt": 48
      },
      {
        "id": "tree-my5pvieu",
        "latitude": 40.781974137925296,
        "longitude": -73.96742352038517,
        "canopyDiameterFt": 86
      },
      {
        "id": "tree-my5pviev",
        "latitude": 40.78144909396699,
        "longitude": -73.96761644151023,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pview",
        "latitude": 40.781032632343546,
        "longitude": -73.96758759351081,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pviex",
        "latitude": 40.78075636577085,
        "longitude": -73.96776789367912,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pviey",
        "latitude": 40.780517209594166,
        "longitude": -73.96780575668696,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pviez",
        "latitude": 40.780319107696556,
        "longitude": -73.96793030499002,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pvif0",
        "latitude": 40.780035968768104,
        "longitude": -73.967998819109,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pvif1",
        "latitude": 40.779567277702306,
        "longitude": -73.96713698424945,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pvif2",
        "latitude": 40.77989165039828,
        "longitude": -73.96702700103673,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pvif3",
        "latitude": 40.77970060034487,
        "longitude": -73.96691882093575,
        "canopyDiameterFt": 64
      },
      {
        "id": "tree-my5pvif5",
        "latitude": 40.78118968559981,
        "longitude": -73.96772628122602,
        "canopyDiameterFt": 47
      }
    ],
    "scenarios": [
      {
        "id": "scenario-1",
        "name": "Scenario 1",
        "features": [
          {
            "id": "feature-my5pvies",
            "type": "trench",
            "label": "",
            "points": [
              {
                "latitude": 40.783252099895336,
                "longitude": -73.96513264788868
              },
              {
                "latitude": 40.782615413926116,
                "longitude": -73.96563648998996
              },
              {
                "latitude": 40.78218980325839,
                "longitude": -73.96655793023552
              },
              {
                "latitude": 40.78164308385656,
                "longitude": -73.96698914621122
              },
              {
                "latitude": 40.7805807873516,
                "longitude": -73.96763370082479
              },
              {
                "latitude": 40.779930260331405,
                "longitude": -73.96781072605357
              }
            ]
          },
          {
            "id": "feature-my5pviet",
            "type": "transformer",
            "label": "Transformer",
            "points": [
              {
                "latitude": 40.77996486282686,
                "longitude": -73.96783796102382
              }
            ]
          }
        ]
      }
    ],
    "activeScenarioId": "scenario-1"
  };
})(window.SolarLidar = window.SolarLidar || {});
