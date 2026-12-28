"""Command line entry point: ``prominence --help``."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated

import typer

from prominence import density, peaks, sources, web

app = typer.Typer(help="Build the population-as-terrain dataset.", no_args_is_help=True)

DataDir = Annotated[Path, typer.Option(help="Root of raw and derived data.")]
Epoch = Annotated[int, typer.Option(help="GHS-POP epoch year.")]

BASEMAP = Path(__file__).parents[2] / "basemap"


def _paths(data_dir: Path, epoch: int) -> dict[str, Path]:
    source = sources.GhsPop(epoch=epoch)
    return {
        "raw": data_dir / "raw",
        "count": data_dir / "raw" / f"{source.stem}.tif",
        "density": data_dir / "derived" / f"density_{epoch}_30ss.tif",
        "tree": data_dir / "derived" / f"tree_{epoch}.npz",
        "peaks": data_dir / "derived" / f"peaks_{epoch}.json",
        "web": data_dir / "derived" / "web",
    }


@app.command()
def fetch(data_dir: DataDir = Path("data"), epoch: Epoch = 2025) -> None:
    """Download GHS-POP and GeoNames into the raw data directory."""
    p = _paths(data_dir, epoch)
    typer.echo(sources.fetch_ghs_pop(sources.GhsPop(epoch=epoch), p["raw"]))
    typer.echo(sources.fetch_geonames_cities(p["raw"]))


@app.command("density")
def density_cmd(data_dir: DataDir = Path("data"), epoch: Epoch = 2025) -> None:
    """Convert population counts to people per km² with averaged overviews."""
    p = _paths(data_dir, epoch)
    typer.echo(density.count_to_density(p["count"], p["density"]))


MinProminence = Annotated[float, typer.Option(help="Keep peaks at least this prominent.")]


@app.command("peaks")
def peaks_cmd(
    data_dir: DataDir = Path("data"),
    epoch: Epoch = 2025,
    floor: Annotated[float, typer.Option(help="Sea level, people per km².")] = 1.0,
    min_prominence: MinProminence = 100.0,
    export_prominence: Annotated[
        float, typer.Option(help="Prominence threshold for the JSON export.")
    ] = 3000.0,
) -> None:
    """Compute and name the divide tree, save it, and export peaks as JSON."""
    p = _paths(data_dir, epoch)
    tree, transform = peaks.compute_tree(
        p["density"], p["count"], floor=floor, min_prominence=min_prominence
    )
    cities = peaks.load_geonames_cities(p["raw"] / "cities15000.txt")
    names = peaks.name_peaks(tree, transform, cities)
    peaks.save_tree(tree, names, transform, floor, p["tree"])
    typer.echo(f"{len(tree)} peaks with prominence >= {min_prominence} -> {p['tree']}")
    export(data_dir, epoch, export_prominence)


@app.command()
def export(
    data_dir: DataDir = Path("data"),
    epoch: Epoch = 2025,
    min_prominence: MinProminence = 3000.0,
) -> None:
    """Export peaks from a saved tree as JSON, at a chosen prominence threshold."""
    p = _paths(data_dir, epoch)
    tree, names, transform, floor = peaks.load_tree(p["tree"])
    n = peaks.export_peaks(
        tree, names, transform, p["peaks"], floor=floor, min_prominence=min_prominence
    )
    typer.echo(f"{n} peaks with prominence >= {min_prominence} -> {p['peaks']}")


@app.command("web")
def web_cmd(
    data_dir: DataDir = Path("data"),
    epoch: Epoch = 2025,
    min_prominence: MinProminence = 2000.0,
) -> None:
    """Write the rasters and peaks that the web map loads."""
    p = _paths(data_dir, epoch)
    tree, names, transform, floor = peaks.load_tree(p["tree"])
    done = web.export_web(
        p["density"],
        p["count"],
        tree,
        names,
        transform,
        BASEMAP / "ne_10m_land.geojson.gz",
        BASEMAP / "ne_50m_lakes.geojson.gz",
        p["web"],
        epoch=epoch,
        floor=floor,
        min_prominence=min_prominence,
    )
    megabytes = done["bytes"] / 1e6
    typer.echo(f"{done['peaks']} peaks, {done['regions']} regions, {megabytes:.1f} MB")


@app.command()
def build(data_dir: DataDir = Path("data"), epoch: Epoch = 2025) -> None:
    """Run every step: fetch, density, peaks, web."""
    fetch(data_dir, epoch)
    density_cmd(data_dir, epoch)
    peaks_cmd(data_dir, epoch)
    web_cmd(data_dir, epoch)
