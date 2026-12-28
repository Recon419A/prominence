"""Everything the web map loads: height rasters as greyscale PNGs, and the peaks.

The browser decodes the PNGs itself, so a pixel is data, not a colour:

    0        water
    1        land with less than one person per km²
    2..255   density d, log-spaced: d = MAX_DENSITY ** ((v - 2) / 253)

One step is about 5 %. Values round down, so ``encode(d) >= encode(sea)`` holds
for every cell above the sea: the map can join two cities a step late, but it
never splits a landmass that the divide tree says is whole.
"""

from __future__ import annotations

import gzip
import json
from pathlib import Path

import numba
import numpy as np
import rasterio
from numpy.typing import NDArray
from PIL import Image
from rasterio.features import rasterize
from rasterio.transform import Affine, xy

from prominence.density import read_density
from prominence.divide_tree import NO_PEAK, DivideTree
from prominence.peaks import PeakNames

MAX_DENSITY = 250_000.0
WATER = 0
EMPTY = 1
#: The full-resolution grid is cut into squares this many degrees on a side.
REGION_DEG = 15
#: The world raster is this many times coarser than the source.
WORLD_FACTOR = 8
#: Exponent of the mean used for the world raster. A plain mean flattens cities
#: that are smaller than one coarse cell; a high power keeps their summits.
WORLD_POWER = 3.0

WORLD_LAT = 180
WORLD_LON = 360


def encode(density: NDArray[np.floating], land: NDArray[np.bool_]) -> NDArray[np.uint8]:
    """Quantise density to one byte per cell (see the module docstring)."""
    out = np.where(land, np.uint8(EMPTY), np.uint8(WATER))
    peopled = density >= 1  # False for NaN
    steps = np.log(density[peopled]) * (253 / np.log(MAX_DENSITY))
    out[peopled] = np.clip(np.floor(steps + 1e-4) + 2, 2, 255).astype(np.uint8)
    return out


def decode(value: NDArray[np.uint8]) -> NDArray[np.float64]:
    """Lower bound of the density each byte stands for."""
    v = value.astype(np.float64)
    return np.where(v < 2, 0.0, MAX_DENSITY ** ((v - 2) / 253))


def power_mean(
    a: NDArray[np.floating] | NDArray[np.bool_], factor: int, power: float
) -> NDArray[np.float32]:
    """Shrink by ``factor``, a strip at a time: the source grid is gigabytes."""
    rows, cols = a.shape[0] // factor, a.shape[1] // factor
    out = np.empty((rows, cols), np.float32)
    for top in range(0, rows, 128):
        strip = a[top * factor : min(top + 128, rows) * factor]
        blocks = strip.reshape(-1, factor, cols, factor).astype(np.float64)
        out[top : top + 128] = (blocks**power).mean(axis=(1, 3)) ** (1 / power)
    return out


def load_shapes(path: Path) -> list[dict]:
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as fh:
        return [f["geometry"] for f in json.load(fh)["features"]]


def land_mask(
    shape: tuple[int, int], transform: Affine, land: list[dict], lakes: list[dict]
) -> NDArray[np.bool_]:
    mask = rasterize(land, out_shape=shape, transform=transform, dtype="uint8")
    if lakes:
        water = rasterize(lakes, out_shape=shape, transform=transform, dtype="uint8")
        mask[water == 1] = 0
    return mask.astype(bool)


def to_world_grid(
    data: NDArray[np.float32], transform: Affine
) -> tuple[NDArray[np.float32], Affine]:
    """Pad a global raster to exactly 360 by 180 degrees of cells.

    GHS-POP stops short of the poles, starts a fraction of a cell west of the
    antimeridian and has one column too many. Cells are never resampled: the
    fraction stays in the returned transform.
    """
    per_degree = round(1 / transform.a)
    rows, cols = WORLD_LAT * per_degree, WORLD_LON * per_degree
    top = round((90 - transform.f) * per_degree)
    if top < 0 or abs(transform.c + WORLD_LON / 2) * per_degree > 1.5:
        raise ValueError("expected a global raster starting at the antimeridian")
    out = np.zeros((rows, cols), np.float32)
    height = min(data.shape[0], rows - top)
    width = min(data.shape[1], cols)
    out[top : top + height, :width] = np.nan_to_num(data[:height, :width], nan=0.0)
    return out, Affine(transform.a, 0, transform.c, 0, transform.e, transform.f - top * transform.e)


def write_png(path: Path, pixels: NDArray[np.uint8]) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(pixels, mode="L").save(path, compress_level=9)
    return path.stat().st_size


@numba.njit(cache=True)
def _find(uf, x):
    while uf[x] != x:
        uf[x] = uf[uf[x]]
        x = uf[x]
    return x


@numba.njit(cache=True)
def _hypsometry(h, w, order, kept_cell, levels):
    nrows, ncols = h.shape
    comp = np.full(nrows * ncols, -1, np.int32)
    uf = np.empty(order.shape[0], np.int32)
    mass = np.zeros(order.shape[0], np.float64)
    kept = np.full(order.shape[0], -1, np.int32)
    out = np.zeros((kept_cell.shape[0], levels.shape[0]), np.float64)
    n = 0
    next_kept = 0
    k = levels.shape[0] - 1
    for i in range(order.shape[0] + 1):
        idx = order[i] if i < order.shape[0] else -1
        v = h[idx // ncols, idx % ncols] if idx >= 0 else np.float32(-1)
        while k >= 0 and v <= levels[k]:
            for p in range(n):
                if uf[p] == p and kept[p] >= 0:
                    out[kept[p], k] = mass[p]
            k -= 1
        if idx < 0 or k < 0:
            break
        r, c = idx // ncols, idx % ncols
        root = -1
        for dr in range(-1, 2):
            for dc in range(-1, 2):
                rr, cc = r + dr, c + dc
                if rr < 0 or rr >= nrows or cc < 0 or cc >= ncols:
                    continue
                q = comp[rr * ncols + cc]
                if q < 0:
                    continue
                q = _find(uf, q)
                if root < 0:
                    root = q
                elif q != root:
                    lo, hi = min(q, root), max(q, root)
                    uf[hi] = lo
                    mass[lo] += mass[hi]
                    root = lo
        if root < 0:
            root = n
            uf[n] = n
            if next_kept < kept_cell.shape[0] and kept_cell[next_kept] == idx:
                kept[n] = next_kept
                next_kept += 1
            n += 1
        comp[idx] = root
        mass[root] += w[r, c]
    return out, next_kept


def hypsometry(
    height: NDArray[np.float32],
    weight: NDArray[np.float32],
    tree: DivideTree,
    levels: NDArray[np.float64],
) -> NDArray[np.float64]:
    """People on each peak's island with the sea at each of ``levels``.

    Row ``p``, column ``k`` is the population of the landmass whose highest
    point is peak ``p`` when everything at or below ``levels[k]`` is under
    water, or 0 if ``p`` is submerged or only a shoulder of a higher peak.
    """
    h = np.ascontiguousarray(np.nan_to_num(height, nan=0.0), np.float32)
    active = np.flatnonzero(h.reshape(-1) > np.float32(levels[0]))
    order = active[np.argsort(-h.reshape(-1)[active], kind="stable")]
    cells = tree.peak_row.astype(np.int64) * h.shape[1] + tree.peak_col
    # Peaks at or below the lowest level never surface.
    cells = cells[tree.peak_height > levels[0]]
    out, found = _hypsometry(
        h,
        np.ascontiguousarray(weight, np.float32),
        order,
        cells,
        np.asarray(levels, np.float32),
    )
    if found != len(cells):
        raise ValueError("the tree was not built from this height grid")
    full = np.zeros((len(tree), len(levels)))
    full[: len(cells)] = out
    return full


def export_web(
    density_path: Path,
    count_path: Path,
    tree: DivideTree,
    names: PeakNames,
    transform: Affine,
    land_path: Path,
    lakes_path: Path | None,
    out_dir: Path,
    *,
    epoch: int,
    floor: float,
    min_prominence: float,
) -> dict:
    density, raster_transform = read_density(density_path)
    if raster_transform != transform:
        raise ValueError("tree and density grid do not line up")
    with rasterio.open(count_path) as src:
        count = src.read(1, out_dtype="float32")
        if src.nodata is not None:
            count[count == src.nodata] = 0

    keep = tree.prominence >= min_prominence
    tree, names = tree.prune(min_prominence), names[keep]
    levels = np.geomspace(max(floor, 1.0), 100_000, 61)
    people = hypsometry(density, count, tree, levels)
    del count

    grid, grid_transform = to_world_grid(density, transform)
    del density
    lakes = load_shapes(lakes_path) if lakes_path else []
    land = land_mask(grid.shape, grid_transform, load_shapes(land_path), lakes)
    pixels = encode(grid, land)

    f = WORLD_FACTOR
    per_degree = grid.shape[0] // WORLD_LAT
    coarse_land = power_mean(land, f, 1) >= 0.5
    world = encode(power_mean(grid, f, WORLD_POWER), coarse_land)
    sizes = {"world": write_png(out_dir / "world.png", world)}
    del grid, land

    n = REGION_DEG * per_degree
    # One cell of border on every side, so neighbouring regions meet without a seam.
    padded = np.pad(np.pad(pixels, ((0, 0), (1, 1)), mode="wrap"), ((1, 1), (0, 0)), mode="edge")
    regions = []
    for r in range(WORLD_LAT // REGION_DEG):
        for c in range(WORLD_LON // REGION_DEG):
            tile = padded[r * n : (r + 1) * n + 2, c * n : (c + 1) * n + 2]
            if (tile >= 2).any():
                regions.append(f"{r}-{c}")
                sizes[regions[-1]] = write_png(out_dir / "regions" / f"{r}-{c}.png", tile)

    lon, lat = xy(transform, tree.peak_row, tree.peak_col)
    col_lon, col_lat = xy(transform, tree.col_row, tree.col_col)
    has_col = tree.parent != NO_PEAK
    manifest = {
        "epoch": epoch,
        "maxDensity": MAX_DENSITY,
        "west": grid_transform.c,
        "north": grid_transform.f,
        "cellsPerDegree": per_degree,
        "worldFactor": f,
        "regionDeg": REGION_DEG,
        "regions": regions,
        "floor": floor,
        "minProminence": min_prominence,
        "levels": [round(float(v), 2) for v in levels],
        "lat": np.round(lat, 3).tolist(),
        "lon": np.round(lon, 3).tolist(),
        "height": np.rint(tree.peak_height).astype(int).tolist(),
        "colHeight": [round(float(v), 1) for v in tree.col_height],
        "colLat": np.where(has_col, np.round(col_lat, 3), 0).tolist(),
        "colLon": np.where(has_col, np.round(col_lon, 3), 0).tolist(),
        "parent": tree.parent.tolist(),
        "name": names.name.tolist(),
        "country": names.country.tolist(),
        "contained": names.contains.astype(int).tolist(),
        # Zeros on either side of a peak's own range are implied: [first level, values].
        "people": [_trim(row) for row in people],
    }
    with (out_dir / "peaks.json").open("w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, separators=(",", ":"))
    sizes["peaks"] = (out_dir / "peaks.json").stat().st_size
    return {"peaks": len(tree), "regions": len(regions), "bytes": sum(sizes.values())}


def _trim(row: NDArray[np.float64]) -> list:
    nonzero = np.flatnonzero(row)
    if not len(nonzero):
        return []
    a, b = nonzero[0], nonzero[-1] + 1
    return [int(a), np.rint(row[a:b]).astype(np.int64).tolist()]
