# solar-lidar

Terrain Solar Study: a browser tool for siting solar panels in mountain terrain. It loads USGS 3DEP lidar elevation for any place in the United States and shows where and when the terrain blocks the sun.

- Live terrain shadow for any date and time
- Maps of sun hours and clear-sky panel energy
- Site report for a clicked point: horizon, hours of direct sun, yearly yield, best tilt and facing

Results are clear-sky geometry only: no clouds, snow, trees or buildings.

The Route plan tab compares ways to bring power to a site:

- Aerial imagery from USGS NAIP, or a screenshot aligned to the terrain
- Trenches, overhead lines, property lines and transformers drawn on a top-down view
- Marked trees with a clearance check for every line
- Ground length, materials, poles, voltage drop and rough cost, side by side for each scenario

Costs are planning figures. Every rule and rate can be changed on the page.

## Running

Open `index.html` in a browser, with the `css`, `js` and `samples` folders beside it. No install or build step.

The page needs internet access for USGS elevation and imagery. Downloaded tiles are saved in the browser and reused, since USGS limits request rates.

Route plans are saved in the browser. "Save the plan to a file" makes a backup. To try a plan, load the place "Central Park, New York, NY" at 2 km, then press "Load sample plan" on the Route plan tab.

## Tests

Requires Node.js 18 or later.

```bash
node tests/run-tests.js
```
