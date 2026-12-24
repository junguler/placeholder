#!/usr/bin/env node
// Set the first-visit defaults of file_viewer.html, radio-player.html and mini.html.
// Usage: node set-default-theme.js [dir]   (default: this script's folder). Zero dependencies.
//
// Each page gets one marked block in its boot script holding {storageKey: value}.
// A default applies only while the visitor has not changed that setting. The "siteDefaults"
// storage entry remembers what was seeded, so later edits here still reach those visitors.
// Pages on one origin share localStorage; this lets each page keep its own defaults.
"use strict";
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const readline = require("node:readline/promises");

const ON = ["1", "0"];
const hex = v => /^#[0-9a-f]{6}$/i.test(v);
const range = (a, b) => v => /^\d+$/.test(v) && +v >= a && +v <= b;

// [storage key, description, allowed values (list) or validator, hint]
const SHARED = [
  ["theme", "Theme", "themes"],
  ["themeMode", "Dark/light switch", ["dark", "light"]],
  ["themeCustomColor", "Custom colour", hex, "#rrggbb"],
  ["themeRandomColor", "Random colour every visit (1 = on)", ON],
  ["themeColorIntensity", "Colour intensity", range(0, 100), "0-100"],
  ["fontSize", "Interface text size", range(10, 28), "px"],
  ["playerBtnStyle", "Player button style", ["icons", "mixed", "labels", "full"]],
  ["waveform", "Seek bar (0 bar, 1 wave, 2 visualizer, 3 random)", ["0", "1", "2", "3"]],
  ["levelMode2", "Volume leveling", ["off", "level", "smooth", "night", "speech"]],
  ["uiDepth", "Depth", range(1, 5), "1-5"],
  ["skipDeadStreams", "Skip dead streams", ON],
  ["closeOnOutsideClick", "Close windows on outside click", ON],
];

const PAGES = {
  "file_viewer.html": {
    anchor: /var t = ls\.getItem\("theme"\), de\b/,
    fresh: "!hasSavedState || resetDefaults",
    options: [...SHARED,
      ["viewMode", "View", ["grid", "tree"]],
      ["sortBy", "Sort", ["name-asc", "name-desc", "ext-asc", "ext-desc", "size-asc", "size-desc", "date-asc", "date-desc", "type"]],
      ["thumbSize", "Thumbnail size", ["s", "m", "l"]],
      ["treeHidden", "Hide folder tree", ON],
      ["compactDensity", "Compact rows", ON],
      ["zebraStriping", "Zebra rows", ON],
      ["extColors", "Extension colours", ON],
      ["playlistToPlayer", "Open playlists straight in player", ON],
    ],
  },
  "radio-player.html": {
    anchor: /var t=localStorage\.getItem\("theme"\)/,
    fresh: "false",
    options: SHARED,
  },
  "mini.html": {
    anchor: /var savedTheme = ls\.getItem\("theme"\);/,
    fresh: "false",
    options: [
      ["theme", "Theme", ["auto", "dark", "light", "hc-dark", "hc-light", "vivid"]],
      ["customColor", "Custom colour", hex, "#rrggbb"],
      ["miniRandomColor", "Random colour every visit (1 = on)", ON],
      ["pvSize", "Preview text size", ["s", "m", "l"]],
      ["sortKey", "Sort by", ["name", "date", "size"]],
      ["sortDir", "Sort direction", ["asc", "desc"]],
      ["closeOutside", "Close windows on outside click", ON],
      ["npEnabled", "Now-playing titles", ON],
      ["recSplitHourly", "Split recordings hourly", ON],
    ],
  },
};

const BLOCK = /\/\*site-defaults\*\/[\s\S]*?\/\*end-site-defaults\*\/\s*/;
const DATA = /\/\*site-defaults\*\/[\s\S]*?\}\)\((\{.*?\}),/;

function themesIn(src) {
  const set = new Set(["auto", "vivid"]);
  for (const m of src.matchAll(/data-(?:dark|light)="([a-z0-9-]+)"/g)) set.add(m[1]);
  return [...set];
}

function block(values, fresh) {
  return `/*site-defaults*/(function(d,fresh){try{var s=localStorage,m=JSON.parse(s.getItem("siteDefaults")||"{}"),k,v;` +
    `for(k in m)if(!(k in d)&&s.getItem(k)===m[k]){s.removeItem(k);delete m[k]}` +
    `for(k in d){v=s.getItem(k);if(fresh||v===null||v===m[k]){s.setItem(k,d[k]);m[k]=d[k]}}` +
    `s.setItem("siteDefaults",JSON.stringify(m))}catch(e){}})(${JSON.stringify(values)},${fresh});/*end-site-defaults*/\n`;
}

function patch(src, page, values) {
  const code = block(values, page.fresh);
  new vm.Script(`var hasSavedState,resetDefaults;${code}`);
  if (BLOCK.test(src)) return src.replace(BLOCK, () => code);
  if (!page.anchor.test(src)) throw new Error("boot script not found, file left unchanged");
  return src.replace(page.anchor, found => code + found);
}

function save(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { flag: "wx" });
  try { fs.renameSync(tmp, file); } catch (e) { fs.unlinkSync(tmp); throw e; }
}

async function main() {
  const dir = path.resolve(process.argv[2] || __dirname);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async q => {
    process.stdout.write(q);
    const next = await lines.next();
    return next.done ? null : next.value.trim();
  };

  let found = 0;
  for (const [name, page] of Object.entries(PAGES)) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) { console.log(`${name}: not found, skipped`); continue; }
    found++;
    const src = fs.readFileSync(file, "utf8");
    const saved = DATA.exec(src);
    const values = saved ? JSON.parse(saved[1]) : {};
    let changed = false;

    for (;;) {
      console.log(`\n== ${name} ==`);
      page.options.forEach(([key, label], i) =>
        console.log(`${String(i + 1).padStart(3)}) ${label.padEnd(48)} ${values[key] ?? "(app default)"}`));
      const pick = await ask("Number to change, r = clear all, Enter = done: ");
      if (!pick) break;
      if (pick.toLowerCase() === "r") {
        for (const key of Object.keys(values)) delete values[key];
        changed = true;
        continue;
      }
      const option = page.options[Number(pick) - 1];
      if (!option) { console.log("No such option."); continue; }
      const [key, label, rule, hint] = option;
      const list = rule === "themes" ? themesIn(src) : Array.isArray(rule) ? rule : null;
      if (list) console.log(list.map((v, i) => `${i + 1}=${v}`).join("  "));
      const raw = await ask(`${label}${hint ? ` [${hint}]` : ""} (${list ? "list number" : "value"}, - = app default, Enter = keep): `);
      if (!raw) continue;
      if (raw === "-") { delete values[key]; changed = true; continue; }
      // A list is chosen by position, or by typing a non-numeric value.
      const value = !list ? raw : /^\d+$/.test(raw) ? list[raw - 1] : list.find(v => v === raw);
      if (value === undefined || (!list && !rule(value))) { console.log("Invalid value."); continue; }
      values[key] = value;
      changed = true;
    }

    if (!changed) continue;
    try {
      save(file, patch(src, page, values));
      console.log(`${name}: saved`);
    } catch (e) {
      console.error(`${name}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  rl.close();
  if (!found) { console.error(`No target pages in ${dir}`); process.exitCode = 1; }
}

main().catch(e => { console.error(e); process.exit(1); });
