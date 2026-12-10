/*
 * PROVES-Maia orbit core: shared by the tracker page and the mission-page live strip.
 * Needs vendor/satellite.min.js loaded first. Exposes window.MaiaCore.
 *
 * Positions are SGP4 predictions from the latest orbital elements in maia.js
 * (written every 2 h by .github/scripts/update_maia.py). Nothing here talks to the spacecraft.
 */
(function () {
  "use strict";
  const RE = 6378.137;                 // Earth equatorial radius, km
  const DEG = 180 / Math.PI, RAD = Math.PI / 180;
  const DEFAULT_GS = { name: "San Marcos, TX", lat: 29.8884, lon: -97.9384, alt_m: 180 };

  // Load maia.js with a <script> tag (works on GitHub Pages and from file://).
  function load(src) {
    if (window.MAIA_DATA) return Promise.resolve(window.MAIA_DATA);
    return new Promise(resolve => {
      const el = document.createElement("script");
      el.src = `${src}?t=${Math.floor(Date.now() / 600e3)}`;   // refresh at most every 10 min
      el.onload = () => resolve(window.MAIA_DATA || null);
      el.onerror = () => resolve(null);
      document.head.appendChild(el);
    });
  }

  function create(data) {
    if (!window.satellite) throw new Error("satellite.js not loaded");
    if (!data || !(data.omm || data.tle)) throw new Error("no orbit data");
    const sat = window.satellite;
    const satrec = data.omm ? sat.json2satrec(data.omm) : sat.twoline2satrec(data.tle[0], data.tle[1]);
    const epoch = new Date((satrec.jdsatepoch + (satrec.jdsatepochF || 0) - 2440587.5) * 86400e3);
    const periodMin = 2 * Math.PI / satrec.no;                 // satrec.no is rad/min
    const aKm = satrec.a * 6378.135;                           // satrec.a is in Earth radii (WGS-72)
    const gs = data.ground_station || DEFAULT_GS;
    const observer = { latitude: gs.lat * RAD, longitude: gs.lon * RAD, height: (gs.alt_m || 0) / 1000 };

    function stateAt(date) {
      const pv = sat.propagate(satrec, date);
      if (!pv || !pv.position || satrec.error) return null;
      const gmst = sat.gstime(date);
      const gd = sat.eciToGeodetic(pv.position, gmst);
      const v = pv.velocity;
      return {
        eci: pv.position,
        ecf: sat.eciToEcf(pv.position, gmst),
        lat: sat.degreesLat(gd.latitude),
        lon: sat.degreesLong(gd.longitude),
        alt: gd.height,
        speed: Math.hypot(v.x, v.y, v.z),
      };
    }

    function sunInfo(date) {
      const s = sat.sunPos(sat.jday(date));                    // rsun (AU, ECI), rtasc/decl (rad)
      const n = Math.hypot(s.rsun[0], s.rsun[1], s.rsun[2]);
      const subLon = (((s.rtasc - sat.gstime(date)) * DEG) + 540) % 360 - 180;
      return { dir: { x: s.rsun[0] / n, y: s.rsun[1] / n, z: s.rsun[2] / n }, decl: s.decl, subLon };
    }

    // Cylindrical Earth-shadow model: good enough for "in sunlight" vs "in eclipse".
    function sunlit(st, date) {
      const d = sunInfo(date).dir, e = st.eci;
      const dot = e.x * d.x + e.y * d.y + e.z * d.z;
      if (dot > 0) return true;
      return Math.hypot(e.x - dot * d.x, e.y - dot * d.y, e.z - dot * d.z) > RE;
    }

    function look(st) {
      const la = sat.ecfToLookAngles(observer, st.ecf);
      return { az: la.azimuth * DEG, el: la.elevation * DEG, range: la.rangeSat };
    }

    function elevationAt(t) {
      const st = stateAt(new Date(t));
      return st ? look(st).el : -90;
    }

    function refine(t0, t1, rising) {                          // bisection to ~1 s
      for (let i = 0; i < 20 && t1 - t0 > 1000; i++) {
        const mid = (t0 + t1) / 2;
        if ((elevationAt(mid) >= 0) === rising) t1 = mid; else t0 = mid;
      }
      return t1;
    }

    // Passes above the horizon at the ground station.
    function passes(fromMs = Date.now(), hours = 48, maxCount = 4, minMaxEl = 0) {
      const out = [], step = 20000;
      let prevT = fromMs, prevEl = elevationAt(fromMs);
      let cur = prevEl >= 0 ? { aos: fromMs, inProgress: true, maxEl: prevEl } : null;
      for (let t = fromMs + step; t <= fromMs + hours * 3600e3 && out.length < maxCount; t += step) {
        const el = elevationAt(t);
        if (!cur && prevEl < 0 && el >= 0) cur = { aos: refine(prevT, t, true), maxEl: el };
        else if (cur && el > cur.maxEl) cur.maxEl = el;
        else if (cur && prevEl >= 0 && el < 0) {
          cur.los = refine(prevT, t, false);
          if (cur.maxEl >= minMaxEl) out.push(cur);
          cur = null;
        }
        prevT = t; prevEl = el;
      }
      return out;
    }

    // Ground track as [[lat, lon], ...] segments split at the antimeridian.
    function track(fromMs, toMs, stepMs = 30e3) {
      const segs = [[]];
      let prev = null;
      for (let t = fromMs; t <= toMs; t += stepMs) {
        const st = stateAt(new Date(t));
        if (!st) continue;
        if (prev !== null && Math.abs(st.lon - prev) > 180) segs.push([]);
        segs[segs.length - 1].push([st.lat, st.lon]);
        prev = st.lon;
      }
      return segs;
    }

    // Night-side polygon for a Leaflet map.
    function nightPolygon(date) {
      const { decl, subLon } = sunInfo(date);
      const tanD = Math.tan(Math.abs(decl) < 1e-4 ? 1e-4 : decl);
      const pts = [];
      for (let lon = -220; lon <= 220; lon += 2) {
        const lat = Math.atan(-Math.cos((lon - subLon) * RAD) / tanD) * DEG;
        pts.push([Math.max(-85, Math.min(85, lat)), lon]);
      }
      const pole = decl > 0 ? -88 : 88;                        // the pole tilted away from the sun is dark
      return [[pole, -220], ...pts, [pole, 220]];
    }

    // Ground distance (m) to the edge of the radio footprint (satellite above the horizon).
    const footprintRadius = st => RE * Math.acos(RE / (RE + st.alt)) * 1000;

    return {
      data, satrec, epoch, periodMin, groundStation: gs,
      inclination: satrec.inclo * DEG,
      perigee: aKm * (1 - satrec.ecco) - 6378.135,
      apogee: aKm * (1 + satrec.ecco) - 6378.135,
      stateAt, sunlit, look, passes, track, nightPolygon, footprintRadius,
    };
  }

  // ---------- formatting helpers ----------
  const nf = (n, d = 0) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmt = {
    num: nf,
    lat: v => `${nf(Math.abs(v), 2)}° ${v >= 0 ? "N" : "S"}`,
    lon: v => `${nf(Math.abs(v), 2)}° ${v >= 0 ? "E" : "W"}`,
    dur(ms) {
      const s = Math.max(0, Math.round(ms / 1000));
      const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
      if (d) return `${d}d ${h}h ${m}m`;
      if (h) return `${h}h ${m}m`;
      if (m) return `${m}m ${String(sec).padStart(2, "0")}s`;
      return `${sec}s`;
    },
    // Times shown in Central Time (the lab's time zone) so everyone sees San Marcos pass times.
    time: d => d.toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " CT",
    clock: d => d.toLocaleString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" }) + " CT",
    utc: d => new Date(Math.round(d / 1000) * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC",
    elev: e => (e < 1 ? "<1" : nf(e, 0)) + "°",
  };

  window.MaiaCore = { load, create, fmt };
})();
