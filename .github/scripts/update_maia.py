#!/usr/bin/env python3
"""Refresh missions/proves-maia/tracker/maia.js(on) for the static tracker page.

Runs in GitHub Actions every 2 hours (CelesTrak's update cadence). Standard
library only. On any network failure the last good data is kept, so the page
never breaks because an upstream service was down.

Writes two copies of the same data:
  missions/proves-maia/tracker/maia.js   - loaded by the page (a <script>, so it also works from file://)
  missions/proves-maia/tracker/maia.json - the same data for anyone else who wants it

Orbit source: the freshest element set (latest epoch) among
  * CelesTrak GP data for config.norad_id
  * config.preliminary_tle (a TLE you pasted in)
  * whatever maia.json held last time
Only if none of those exist: CelesTrak data for config.stand_in_norad_id (the ISS).
"""
from __future__ import annotations

import json
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PAGE_DIR = ROOT / "missions" / "proves-maia" / "tracker"
CONFIG = PAGE_DIR / "config.json"
OUT = PAGE_DIR / "maia.json"
OUT_JS = PAGE_DIR / "maia.js"

UA = "txstspacelab.org PROVES-Maia tracker (GitHub Actions; +https://txstspacelab.org/)"
CELESTRAK_GP = "https://celestrak.org/NORAD/elements/gp.php?CATNR={id}&FORMAT=JSON"
SATNOGS_OBS = "https://network.satnogs.org/api/observations/?satellite__norad_cat_id={id}&format=json"
SATNOGS_MAX_PAGES = 8   # 25 observations per page


def log(msg: str) -> None:
    print(f"[update_maia] {msg}", file=sys.stderr)


def http_get(url: str, timeout: int = 30) -> tuple[bytes, dict]:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(), dict(r.headers)


def fetch_json(url: str):
    body, headers = http_get(url)
    return json.loads(body.decode("utf-8")), headers


# ---------------------------------------------------------------- orbit
def celestrak_omm(norad_id: int) -> dict | None:
    """Return the OMM (JSON) element set for a catalog number, or None if CelesTrak has none."""
    try:
        body, _ = http_get(CELESTRAK_GP.format(id=int(norad_id)))
    except (urllib.error.URLError, TimeoutError) as e:
        log(f"CelesTrak request for {norad_id} failed: {e}")
        return None
    text = body.decode("utf-8", "replace").strip()
    if not text.startswith("["):          # e.g. "No GP data found"
        log(f"CelesTrak has no GP data for {norad_id}: {text[:80]!r}")
        return None
    arr = json.loads(text)
    return arr[0] if arr else None


def valid_tle(lines) -> bool:
    return (isinstance(lines, list) and len(lines) == 2
            and str(lines[0]).startswith("1 ") and str(lines[1]).startswith("2 ")
            and len(lines[0].rstrip()) >= 68 and len(lines[1].rstrip()) >= 68)


def tle_epoch(line1: str) -> datetime:
    yy, doy = int(line1[18:20]), float(line1[20:32])
    year = 2000 + yy if yy < 57 else 1900 + yy
    return datetime(year, 1, 1, tzinfo=timezone.utc) + timedelta(days=doy - 1)


def orbit_epoch(o: dict) -> datetime:
    if o.get("omm"):
        return datetime.fromisoformat(o["omm"]["EPOCH"].rstrip("Z")).replace(tzinfo=timezone.utc)
    return tle_epoch(o["tle"][0])


def get_orbit(cfg: dict, old: dict) -> dict | None:
    nid = cfg.get("norad_id")
    candidates = []
    if nid:
        omm = celestrak_omm(nid)
        if omm:
            candidates.append({"omm": omm, "norad_id": int(nid),
                               "source": {"kind": "official", "label": f"CelesTrak GP, NORAD {nid}"}})
    if valid_tle(cfg.get("preliminary_tle")):
        label = f"TLE for NORAD {nid} entered in config.json" if nid else "Preliminary TLE (pre-catalog)"
        candidates.append({"tle": [l.rstrip() for l in cfg["preliminary_tle"]], "norad_id": int(nid) if nid else None,
                           "source": {"kind": "manual" if nid else "preliminary", "label": label}})
    if (old.get("omm") or old.get("tle")) and old.get("source", {}).get("kind") != "standin" \
            and old.get("norad_id") == (int(nid) if nid else None):
        candidates.append({k: old[k] for k in ("omm", "tle", "norad_id", "source") if k in old})
    if candidates:
        return max(candidates, key=orbit_epoch)

    sid = cfg.get("stand_in_norad_id")
    if sid:
        omm = celestrak_omm(sid)
        if omm:
            name = cfg.get("stand_in_name") or omm.get("OBJECT_NAME", f"NORAD {sid}")
            return {"omm": omm, "norad_id": None,
                    "source": {"kind": "standin", "stand_in_name": name,
                               "label": f"Stand-in: {name} (NORAD {sid}) via CelesTrak"}}
    return None


# ---------------------------------------------------------------- SatNOGS
def next_link(headers: dict) -> str | None:
    link = headers.get("Link") or headers.get("link") or ""
    m = re.search(r'<([^>]+)>;\s*rel="next"', link)
    return m.group(1) if m else None


def satnogs_stats(norad_id: int) -> dict | None:
    url = SATNOGS_OBS.format(id=int(norad_id))
    obs: list[dict] = []
    truncated = False
    try:
        for page in range(SATNOGS_MAX_PAGES):
            batch, headers = fetch_json(url)
            if not isinstance(batch, list):
                break
            obs.extend(batch)
            url = next_link(headers)
            if not url:
                break
            if page == SATNOGS_MAX_PAGES - 1:
                truncated = True
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        log(f"SatNOGS request failed: {e}")
        return None

    done = [o for o in obs if o.get("status") not in ("future", None)]
    good = [o for o in done if o.get("status") == "good"]
    stations: dict[str, dict] = {}
    for o in good:
        key = str(o.get("ground_station") or o.get("station_name"))
        s = stations.setdefault(key, {
            "name": o.get("station_name") or f"Station {key}",
            "lat": round(float(o.get("station_lat") or 0), 1),
            "lon": round(float(o.get("station_lng") or 0), 1),
            "good": 0,
        })
        s["good"] += 1
    last = max(good, key=lambda o: o.get("start") or "", default=None)
    return {
        "norad_id": int(norad_id),
        "observations_total": len(done),
        "observations_good": len(good),
        "observations_truncated": truncated,
        "stations_heard": len(stations),
        "last_good_utc": last.get("start") if last else None,
        "last_good_station": last.get("station_name") if last else None,
        "stations": sorted(stations.values(), key=lambda s: -s["good"]),
    }


# ---------------------------------------------------------------- main
def main() -> int:
    cfg = json.loads(CONFIG.read_text())
    old = json.loads(OUT.read_text()) if OUT.exists() else {}

    orbit = get_orbit(cfg, old)
    if orbit is None:
        if old.get("omm") or old.get("tle"):
            log("No orbit source reachable; keeping previous maia.json orbit.")
            orbit = {k: old[k] for k in ("omm", "tle", "norad_id", "source") if k in old}
        else:
            log("No orbit data available and no previous file. Nothing written.")
            return 1

    new = {
        "name": cfg.get("name", "PROVES Maia"),
        **orbit,
        "deployed_utc": cfg.get("deployed_utc"),
        "notice": cfg.get("notice"),
        "ground_station": cfg.get("ground_station"),
    }

    if cfg.get("satnogs_norad_id"):
        stats = satnogs_stats(cfg["satnogs_norad_id"])
        new["satnogs"] = stats if stats is not None else old.get("satnogs")

    # Only bump the timestamp when something actually changed, to avoid empty commits.
    comparable_old = {k: v for k, v in old.items() if k != "updated_utc"}
    if comparable_old == new and OUT_JS.exists():
        log("No changes.")
        return 0
    new["updated_utc"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    OUT.write_text(json.dumps(new, indent=2) + "\n")
    OUT_JS.write_text("// Generated by .github/scripts/update_maia.py. Do not edit.\n"
                      "window.MAIA_DATA = " + json.dumps(new, indent=2) + ";\n")
    log(f"Wrote {OUT.relative_to(ROOT)} (source: {new['source']['label']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
