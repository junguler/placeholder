#!/usr/bin/env node
// set-default-theme.js — interactively set the default (first-visit) theme of the three
// standalone apps: file_viewer.html, then radio-player.html, then mini.html.
//
// Plain CommonJS, zero dependencies (node built-ins only): run with `node set-default-theme.js [targetDir]`.
// Patch sites are located by code patterns, never by line numbers, so the files may be
// edited/reformatted and the script keeps working.
//
// How the "default theme" works in these apps:
//   - A pre-paint boot script in <head> reads localStorage["theme"] and applies data-theme
//     attributes; when nothing is stored, each app has a built-in fallback (radio-player:
//     auto/follow-OS, file_viewer: seeds "vivid" for fresh visitors, mini: seeds "vivid").
//   - Later, loadSettings() re-applies the theme from storage at app init (radio/fv), the
//     theme bar UI reads store.getItem("theme") || "auto" (radio/fv), and mini's themePref()
//     has its own "vivid" default.
// A choice is only the real default if ALL of those agree, so this script patches every site
// it can find per file, and restores them all with "r".
//
// Usage:  node set-default-theme.js [targetDir]
//         (targetDir defaults to the directory containing this script)

const { readFileSync, writeFileSync, renameSync, unlinkSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const path = require("node:path");

const TARGETS = ["file_viewer.html", "radio-player.html", "mini.html"]; // order as requested
const NAME_RE = /^[a-z0-9-]+$/; // every theme name in these apps is lowercase/numeric/dash

// ---------------------------------------------------------------------------
// Per-file specifications. Each has:
//   original  — the theme the app ships with (what "r" restores)
//   discover  — builds the theme menu from the file's own CSS/JS (no hardcoded list)
//   detect    — reads the currently effective default back from the file
//   steps(C)  — ordered surgical replacements for chosen theme C; each step declares
//               exactly how many matches it must have (a silent miss aborts the file)
// ---------------------------------------------------------------------------
const SPECS = {
    "file_viewer.html": {
        original: "vivid",
        originalNote: "vivid (original: seeded on first visit)",
        detect(src) {
            const m = /if \(!hasSavedState \|\| resetDefaults\) \{\s*ls\.setItem\("theme", "([a-z0-9-]+)"/.exec(src);
            return m ? m[1] : null;
        },
        steps(C) {
            // Concrete themes need the read-side fallbacks; "auto" and "vivid" are handled
            // by the seed alone (missing-key users keep the stock auto behaviour).
            const fb = C === "auto" || C === "vivid" ? "" : ` || "${C}"`;
            const ui = C === "auto" || C === "vivid" ? "auto" : C;
            return [
                { label: "first-visit seed", count: 1,
                  re: /(if \(!hasSavedState \|\| resetDefaults\) \{\s*ls\.setItem\("theme", )"(?:vivid|[a-z0-9-]+)"/,
                  to: (m) => m[1] + `"${C}"` },
                { label: "boot-script read fallback", count: 1,
                  re: /(var t = ls\.getItem\("theme"\))( \|\| "[a-z0-9-]+")?/,
                  to: (m) => m[1] + fb },
                { label: "loadSettings() fallback", count: 1,
                  re: /(function loadSettings\(\) \{\s*\n\s*const e = store\.getItem\("theme"\))( \|\| "[a-z0-9-]+")?/,
                  to: (m) => m[1] + fb },
                { label: "theme bar mode read", count: 1,
                  re: /(const mode = b\.dataset\.variant, cur = store\.getItem\("theme"\))( \|\| "(?:auto|[a-z0-9-]+)")?/,
                  to: (m) => m[1] + (ui === "auto" ? ` || "auto"` : ` || "${ui}"`) },
                { label: "updateThemeButtons() read", count: 1,
                  re: /(function updateThemeButtons\(\) \{\s*\n\s*const e = store\.getItem\("theme"\))( \|\| "(?:auto|[a-z0-9-]+)")?/,
                  to: (m) => m[1] + (ui === "auto" ? ` || "auto"` : ` || "${ui}"`) },
            ];
        },
    },

    "radio-player.html": {
        original: "auto",
        originalNote: "auto (original: follows the OS setting)",
        detect(src) {
            const m = /localStorage\.getItem\("theme"\)(?: \|\| "([a-z0-9-]+)")?/.exec(src);
            return m && m[1] ? m[1] : "auto";
        },
        steps(C) {
            const fb = C === "auto" ? "" : ` || "${C}"`;
            const ui = C === "auto" ? "auto" : C;
            return [
                { label: "pre-paint boot fallback", count: 1,
                  re: /(localStorage\.getItem\("theme"\))( \|\| "[a-z0-9-]+")?/,
                  to: (m) => m[1] + fb },
                { label: "loadSettings() fallback", count: 1,
                  re: /(function loadSettings\(\) \{\s*\n\s*const t = store\.getItem\("theme"\))( \|\| "[a-z0-9-]+")?/,
                  to: (m) => m[1] + fb },
                { label: "theme bar mode read", count: 1,
                  re: /(const mode = b\.dataset\.variant, cur = store\.getItem\("theme"\))( \|\| "(?:auto|[a-z0-9-]+)")?/,
                  to: (m) => m[1] + (ui === "auto" ? ` || "auto"` : ` || "${ui}"`) },
                { label: "updateThemeButtons() read", count: 1,
                  re: /(function updateThemeButtons\(\) \{\s*\n\s*const e = store\.getItem\("theme"\))( \|\| "(?:auto|[a-z0-9-]+)")?/,
                  to: (m) => m[1] + (ui === "auto" ? ` || "auto"` : ` || "${ui}"`) },
            ];
        },
    },

    "mini.html": {
        original: "vivid",
        originalNote: "vivid (original: seeded on first visit)",
        detect(src) {
            const m = /savedTheme === null && !hasManualColor \? "([a-z0-9-]+)"/.exec(src);
            return m ? m[1] : null;
        },
        steps(C) {
            return [
                { label: "boot preference default", count: 1,
                  re: /(savedTheme === null && !hasManualColor \? )"([a-z0-9-]+)"/,
                  to: (m) => m[1] + `"${C}"` },
                { label: "first-visit seed", count: 1,
                  re: /(if \(savedTheme === null && !hasManualColor\) ls\.setItem\("theme", )"([a-z0-9-]+)"/,
                  to: (m) => m[1] + `"${C}"` },
                { label: "themePref() UI default", count: 1,
                  re: /(store\.setItem\("theme", "dark"\); \/\/ Migrate[^\n]*\n\s*return "dark";\s*\}\s*return )"([a-z0-9-]+)"/,
                  to: (m) => m[1] + `"${C}"` },
            ];
        },
    },
};

// Menu discovery: only names the app itself offers — its picker buttons (data-dark /
// data-light pairs in radio/fv), mini's themeNames/THEME_LIST arrays, and the boot script's
// -light variant list — plus "auto" and "vivid", which all three boots handle.
function discoverThemes(src) {
    const names = new Set();
    for (const m of src.matchAll(/data-(?:dark|light|theme-pick|themepick)="([a-z0-9-]+)"/g)) names.add(m[1]);
    for (const m of src.matchAll(/var themeNames = \[([^\]]+)\]/g)) {
        for (const q of m[1].matchAll(/"([a-z0-9-]+)"/g)) names.add(q[1]);
    }
    for (const m of src.matchAll(/\^\(([a-z|]+)\)\$\/\.test\(m\[1\]\)/g)) {
        for (const b of m[1].split("|")) { names.add(b); names.add(b + "-light"); }
    }
    if (names.size && /"vivid"/.test(src)) names.add("vivid");
    names.add("auto");
    const order = ["auto", "dark", "light", "hc-dark", "hc-light", "vivid",
        "concrete", "phosphor", "dialup", "dither", "pivot", "neonchalk"];
    return [...names].filter((n) => NAME_RE.test(n))
        .sort((a, b) => ((order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99)) || a.localeCompare(b));
}

// Apply all steps; abort (throw) unless every pattern matches exactly its expected count.
function applySteps(src, steps) {
    let out = src;
    for (const st of steps) {
        let n = 0;
        out = out.replace(st.re, (...a) => { n++; return st.to(a); });
        if (n !== st.count) {
            throw new Error(`pattern "${st.label}" matched ${n}x, expected ${st.count}x — file layout changed?`);
        }
    }
    return out;
}

// Syntax-check every <script> block the patch touched: node --check on the block body.
function checkModifiedScriptBlocks(original, patched, filePath) {
    const failures = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
    let m;
    while ((m = re.exec(patched))) {
        const body = m[2];
        if (original.includes(body)) continue; // untouched block
        const isModule = /type\s*=\s*["']module["']/.test(m[1]);
        const tmp = `${filePath}.syntmp.${isModule ? "mjs" : "js"}`;
        try {
            writeFileSync(tmp, body);
            const r = spawnSync(process.execPath, ["--check", tmp], { encoding: "utf8" });
            if (r.status !== 0) failures.push(`script block #${re.lastIndex}: ${(r.stderr || "").trim()}`);
        } finally {
            try { unlinkSync(tmp); } catch {}
        }
    }
    return failures;
}

// ---------------------------------------------------------------------------
async function main() {
    const dir = path.resolve(process.argv[2] || __dirname);
    console.log(`Default-theme setter`);
    console.log(`Target directory: ${dir}\n`);

    // Line queue on top of readline: answers that arrive while no question is pending (e.g.
    // piped/burst input) are buffered instead of lost, and EOF resolves the pending ask as "".
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const lineQueue = [];
    let lineWaiter = null;
    let inputClosed = false;
    rl.on("line", (l) => {
        if (lineWaiter) { const w = lineWaiter; lineWaiter = null; w(l); }
        else lineQueue.push(l);
    });
    rl.on("close", () => {
        inputClosed = true;
        if (lineWaiter) { const w = lineWaiter; lineWaiter = null; w(""); }
    });
    const ask = async (q) => {
        process.stdout.write(q);
        if (lineQueue.length) return lineQueue.shift();
        if (inputClosed) return "";
        return new Promise((res) => { lineWaiter = res; });
    };

    function parseChoice(raw, list, spec) {
        const s = String(raw).trim().toLowerCase();
        if (!s) return { keep: true };
        if (s === "r" || s === "restore") return { value: spec.original };
        if (/^\d+$/.test(s) && list[+s - 1]) return { value: list[+s - 1] };
        if (list.includes(s)) return { value: s };
        return null;
    }

    let hadError = false;
    for (let fi = 0; fi < TARGETS.length; fi++) {
        const name = TARGETS[fi];
        const spec = SPECS[name];
        const file = path.join(dir, name);
        console.log(`── ${fi + 1}/${TARGETS.length}  ${name} ──`);
        let src;
        try {
            src = readFileSync(file, "utf8");
        } catch {
            console.log(`   not found — skipped\n`);
            continue;
        }

        const list = discoverThemes(src);
        if (!spec.detect(src) || !list.length) {
            console.log(`   ✖ could not locate the theme code in this file — left unmodified\n`);
            hadError = true;
            continue;
        }
        const current = spec.detect(src);
        console.log(`   Current default: ${current === spec.original ? spec.originalNote : current}`);

        list.forEach((n, i) => {
            const note = n === spec.original ? "  ← original default"
                : n === current ? "  ← current" : n === "auto" ? "  (follow OS light/dark)" : "";
            console.log(`     ${String(i + 1).padStart(2)}) ${n}${note}`);
        });

        let choice = null;
        while (!choice) {
            const raw = await ask(`   Choose theme (number or name, Enter = keep, r = restore original): `);
            const parsed = parseChoice(raw, list, spec);
            if (!parsed) { console.log(`     ? not a theme in this file — try again`); continue; }
            if (parsed.keep) { console.log(`   kept: ${current === spec.original ? spec.originalNote : current}\n`); break; }
            choice = parsed.value;
        }
        if (!choice) continue;
        if (choice === current) { console.log(`   already the default: ${choice}\n`); continue; }

        try {
            const patched = applySteps(src, spec.steps(choice));
            if (spec.detect(patched) !== choice) throw new Error("post-patch check read back an unexpected value");
            const errs = checkModifiedScriptBlocks(src, patched, file);
            if (errs.length) throw new Error("patched script block(s) failed a syntax check:\n     " + errs.join("\n     "));
            const tmp = file + ".tmp";
            writeFileSync(tmp, patched);
            renameSync(tmp, file);
            console.log(`   ✔ default set to ${choice}\n`);
        } catch (e) {
            console.error(`   ✖ ${name} was NOT modified — ${e.message}\n`);
            hadError = true;
        }
    }
    rl.close();
    return hadError ? 1 : 0;
}

main()
    .then((code) => process.exit(code))
    .catch((e) => { console.error(e); process.exit(1); });
