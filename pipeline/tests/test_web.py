import numpy as np
import pytest
from rasterio.transform import Affine

from prominence.divide_tree import NO_PEAK, build_divide_tree
from prominence.web import EMPTY, WATER, decode, encode, hypsometry, power_mean, to_world_grid


def _terrain(seed, shape=(30, 40)):
    rng = np.random.default_rng(seed)
    return np.exp(rng.normal(3, 2, shape)).astype(np.float32)


def test_encode_keeps_water_empty_land_and_order():
    density = np.array([0, 0, 1, 10, 1500, 1e9, np.nan], np.float32)
    land = np.array([False, True, True, False, True, True, True])
    out = encode(density, land)
    assert out[0] == WATER
    assert out[1] == EMPTY
    assert out[6] == EMPTY
    assert (np.diff(out[1:6].astype(int)) > 0).all()
    assert out[5] == 255


def test_encode_rounds_down_by_less_than_one_step():
    density = np.geomspace(1, 200_000, 5000).astype(np.float32)
    back = decode(encode(density, np.ones(5000, bool)))
    assert (back <= density * 1.0001).all()
    assert (back >= density / 1.051).all()


def _flood_mass(h, w, start, level):
    """Brute force: weight of everything above ``level`` connected to ``start``."""
    seen, stack, total = {start}, [start], 0.0
    while stack:
        r, c = stack.pop()
        total += w[r, c]
        for rr in range(max(r - 1, 0), min(r + 2, h.shape[0])):
            for cc in range(max(c - 1, 0), min(c + 2, h.shape[1])):
                if (rr, cc) not in seen and h[rr, cc] > level:
                    seen.add((rr, cc))
                    stack.append((rr, cc))
    return total


@pytest.mark.parametrize("seed", range(5))
def test_hypsometry_matches_a_flood_from_every_summit(seed):
    h = _terrain(seed)
    w = np.random.default_rng(seed + 100).random(h.shape).astype(np.float32)
    levels = np.geomspace(1, h.max() * 0.9, 9)
    tree = build_divide_tree(h, floor=1.0, weight=w).prune(5.0)
    out = hypsometry(h, w, tree, levels)
    for p in range(len(tree)):
        for k, level in enumerate(levels):
            island = tree.peak_height[p] > level and (
                tree.parent[p] == NO_PEAK or tree.col_height[p] <= level
            )
            start = (int(tree.peak_row[p]), int(tree.peak_col[p]))
            expected = _flood_mass(h, w, start, level) if island else 0.0
            assert out[p, k] == pytest.approx(expected, rel=1e-5)


def test_hypsometry_rejects_a_foreign_grid():
    tree = build_divide_tree(_terrain(1), floor=1.0)
    with pytest.raises(ValueError, match="not built from"):
        hypsometry(_terrain(2), _terrain(2), tree, np.array([1.0, 10.0]))


def test_power_mean_strips_agree_with_a_whole_grid():
    a = _terrain(3, (8 * 200, 16))
    whole = (a.reshape(200, 8, 2, 8).astype(float) ** 3).mean(axis=(1, 3)) ** (1 / 3)
    np.testing.assert_allclose(power_mean(a, 8, 3), whole, rtol=1e-5)


def test_world_grid_keeps_cells_where_they_were():
    cell = 0.5
    t = Affine(cell, 0, -180.1, 0, -cell, 80.1)
    data = np.zeros((300, 721), np.float32)
    data[10, 20] = 7
    grid, moved = to_world_grid(data, t)
    assert grid.shape == (360, 720)
    r, c = np.argwhere(grid == 7)[0]
    assert moved * (c, r) == pytest.approx(t * (20, 10))
