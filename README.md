# solar-lidar

Terrain Solar Study: a browser tool for siting solar panels in mountain terrain. It loads USGS 3DEP lidar elevation for any place in the United States and shows where and when the terrain blocks the sun.

- Live terrain shadow for any date and time
- Maps of sun hours and clear-sky panel energy
- Site report for a clicked point: horizon, hours of direct sun, yearly yield, best tilt and facing

Results are clear-sky geometry only: no clouds, snow, trees or buildings.

## Running

Open `index.html` in a browser, with the `css` and `js` folders beside it. No install or build step.

The page needs internet access for USGS elevation. Downloaded tiles are saved in the browser and reused, since USGS limits request rates.

## Tests

Requires Node.js 18 or later.

```bash
node tests/run-tests.js
```
