# Prominence

**Human topography.** Population density rendered and analysed as if it were
terrain, so that questions like *"what counts as a city?"* and *"is that a
megalopolis?"* can be answered with the same tools mountaineers use to decide
what counts as a mountain.

## The idea

Take a population density grid and read it as a digital elevation model:
one person per square kilometre is one metre of altitude. Manhattan becomes a
peak tens of kilometres high, the Ganges plain a vast highland, the Sahara an
ocean floor. Once density is elevation, a whole vocabulary of well-defined
topographic measures applies for free:

- **Height** of a peak: its peak density.
- **Prominence**: how far a peak rises above the highest *saddle* (key col)
  connecting it to any higher peak. A suburb of Tokyo is tall but has almost no
  prominence; a small isolated town has low height but may be very prominent.
  Prominence is the standard mountaineering answer to *"is this its own
  mountain or a shoulder of that one?"*, and here it becomes *"is this its own
  city or a district of that one?"*
- **Key col** and **parent peak**: the saddle that defines a peak's prominence
  and the higher peak on the other side of it. Following parents builds the
  **divide tree**, a hierarchy of every peak on the planet.
- **Merge level**: for any two peaks, the highest contour at which they belong
  to the same landmass. New York and Philadelphia are one blob above some
  density and two blobs below it. Whether "BosWash" is a megalopolis is
  exactly a question about that number.

The map asks one question of it: pick two cities, raise the sea, and see when
they stop being one.

## Layout

```
pipeline/   Python: fetch GHS-POP, compute the divide tree, write rasters and
            peaks for the browser.
web/        The map: plain ES modules and WebGL 2. No build step, no
            dependencies. Two looks, night and blueprint; `#briefing` in the
            address runs the guided walk to the point where BosWash splits.
data/       Raw downloads and derived outputs (not committed).
```

## Build it

The pipeline needs [uv](https://docs.astral.sh/uv/), about 1 GB of downloads and
about 16 GB of memory.

```bash
uv run --project pipeline prominence build
ln -s ../data/derived/web web/data
python3 -m http.server -d web
```

`prominence build` runs four steps that can also be run separately:

| step      | does                                                                    | writes                     |
| --------- | ----------------------------------------------------------------------- | -------------------------- |
| `fetch`   | downloads GHS-POP and GeoNames                                          | `data/raw/`                |
| `density` | people per cell → people per km² over a 3×3 (~3 km) box                 | `density_<epoch>_30ss.tif` |
| `peaks`   | divide tree, names, `.npz` of every peak with prominence ≥ 100          | `tree_<epoch>.npz`         |
| `web`     | height rasters as greyscale PNGs, and every peak with prominence ≥ 2000 | `web/`                     |

The built output is also on the `web-data` branch.

## How the map works

- **One byte per cell.** Density is log-spaced over 254 steps of about 5 %, so
  the whole planet at 1 km fits in a few dozen MB of PNG. The world loads
  as one coarse raster; 15° squares at full resolution follow as the camera
  comes down.
- **Heights are drawn as the square root of density.** Linear buries every pass
  between two cities; logarithmic flattens the cities.
- **"Is it one city?"** is a lookup, not a search: key col heights never rise
  walking up the divide tree, so the level at which places part is the lowest
  key col on the path between them. The red landmass is a flood fill of the
  same grid, from the summit, at the current sea level.
- **People per island** come from a second sweep that records the population of
  every landmass at 61 sea levels.

## Method notes

- **Height** is GHS-POP population count divided by cell area on the authalic
  sphere, then averaged over a 3×3 window. GHS-POP concentrates some census
  units into one or two 1 km cells (Luxor and Surat carry cells over
  300,000 /km²); the smoothing keeps such spikes from outranking every real
  megacity, at the cost of lowering every peak somewhat. Some artefacts
  remain visible in the rankings.
- **Sea level** for the tree is 1 person per km². Prominence of an island
  summit is measured from there.
- **Names** come from GeoNames cities of 15,000+ people. Each city belongs to
  the peak whose territory (key col contour minus children's contours) it
  stands in; peaks then claim names in descending order of prominence, taking
  the most populous unclaimed city on their mountain within 40 km, discounted
  for distance from the summit. A peak with no city borrows the nearest one
  within 30 km, shown as "near …".
- **Rasters** round density down to the byte, so the map may join two cities one
  step (5 %) late but never splits a landmass that the divide tree says is whole.
  Every number on screen comes from the tree, not from the rasters.

## Data

- Population: [GHSL GHS-POP R2023A](https://human-settlement.emergency.copernicus.eu/download.php?ds=pop)
  (European Commission, Joint Research Centre), CC BY 4.0. Global grid at
  30 arc-seconds (~1 km).
- Place names: [GeoNames](https://www.geonames.org/), CC BY 4.0.
- Land and lake outlines: [Natural Earth](https://www.naturalearthdata.com/), public
  domain. GHS-POP alone cannot tell empty land from water; both are zero.

## Licence

MIT. See [LICENSE](LICENSE).
