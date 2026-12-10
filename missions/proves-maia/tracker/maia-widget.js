/*
 * Live strip for the PROVES-Maia mission page.
 * Fills elements marked data-maia="..." inside [data-maia-strip].
 * Needs vendor/satellite.min.js and maia-core.js loaded first.
 */
(async function () {
  "use strict";
  const root = document.querySelector("[data-maia-strip]");
  if (!root || !window.MaiaCore || !window.satellite) return;
  const { fmt } = window.MaiaCore;
  const set = (key, html) => root.querySelectorAll(`[data-maia="${key}"]`).forEach(el => { el.innerHTML = html; });

  let orbit;
  try {
    orbit = MaiaCore.create(await MaiaCore.load(root.dataset.src || "/missions/proves-maia/tracker/maia.js"));
  } catch (e) {
    root.classList.add("is-offline");
    return;
  }
  root.classList.add("is-live");
  const gs = orbit.groundStation;
  const deployed = orbit.data.deployed_utc ? new Date(orbit.data.deployed_utc) : null;
  let passes = [];

  function tick() {
    const now = new Date();
    const st = orbit.stateAt(now);
    if (!st) return;
    set("position", `${fmt.lat(st.lat)}, ${fmt.lon(st.lon)}`);
    set("altitude", `${fmt.num(st.alt, 0)} km`);
    set("altitude-mi", `${fmt.num(st.alt * 0.621371, 0)} miles up`);
    set("speed", `${fmt.num(st.speed * 2236.94, 0)} mph`);
    set("sunlight", orbit.sunlit(st, now) ? "In sunlight" : "In Earth&rsquo;s shadow");
    if (deployed) {
      const ms = now - deployed;
      set("age", fmt.dur(ms));
      set("orbits", `about ${fmt.num(ms / 60e3 / orbit.periodMin, 0)} orbits`);
    }

    if (!passes.length || now.getTime() > passes[0].los) passes = orbit.passes(now.getTime(), 48, 1, 5);
    const p = passes[0];
    if (orbit.look(st).el >= 0) {
      set("pass", "Overhead now");
      set("pass-detail", `visible from ${gs.name}`);
    } else if (p) {
      set("pass", `in ${fmt.dur(p.aos - now)}`);
      set("pass-detail", `${fmt.time(new Date(p.aos))}, up to ${fmt.elev(p.maxEl)} high`);
    } else {
      set("pass", "None in 48 h");
      set("pass-detail", "");
    }
  }
  tick();
  setInterval(tick, 1000);
})();
