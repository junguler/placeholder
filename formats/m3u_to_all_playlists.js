#!/usr/bin/env node
"use strict";
/*
 * m3u-to-all-playlists — convert an M3U/M3U8 playlist into every playlist format
 * supported by the File Viewer page: PLS, XSPF, WPL, ASX, CSV, JSON and plain text.
 *
 * Self-contained: Node.js built-ins only (fs, path). No dependencies, no build step.
 * Works on Node 10 and newer. CommonJS, so it runs from any directory.
 *
 * Usage:
 *   node m3u_to_all_playlists.js                      # generates a demo sample.m3u and converts it
 *   node m3u_to_all_playlists.js mylist.m3u           # converts mylist.m3u next to it
 *   node m3u_to_all_playlists.js mylist.m3u -o out/   # write the 7 outputs into out/
 *   node m3u_to_all_playlists.js list.m3u --base http://example.com/media/
 *                                                     # rewrite relative entries as absolute URLs
 *   node m3u_to_all_playlists.js list.m3u --name "Road trip"
 *                                                     # override the playlist title
 *
 * What it reads (input M3U):
 *   #EXTM3U, #PLAYLIST:name, #EXTINF:seconds,title (with or without a comma,
 *   VLC attribute form ok), #EXTGRP:name; every other line is an entry.
 *
 * Every generated file is read back with a built-in checker (round-trip) and the
 * result is compared against the source list before the script reports success.
 */

const fs = require("fs");
const path = require("path");

const FORMATS = [
    { ext: "pls", label: "PLS (Winamp / Shoutcast)" },
    { ext: "xspf", label: "XSPF (XML Shareable Playlist)" },
    { ext: "wpl", label: "WPL (Windows Media Player)" },
    { ext: "asx", label: "ASX (Windows Media)" },
    { ext: "csv", label: "CSV (title,url)" },
    { ext: "json", label: "JSON (array of tracks)" },
    { ext: "txt", label: "Plain text (one link per line)" },
];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function stripBom(s) { return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s; }
function oneLine(s) { return String(s).replace(/[\r\n]+/g, " ").trim(); }

// True for http(s), rtsp, file, ... — anything with a scheme.
function hasScheme(s) { return /^[a-z][a-z0-9+.-]*:/i.test(s); }

// Display title of last resort: file name from the URL/path, query stripped.
function fallbackTitle(url) {
    let base = String(url).split("#")[0].split("?")[0].split("/").pop() || String(url);
    try { base = decodeURIComponent(base); } catch (err) { /* keep raw */ }
    return base || String(url);
}

function xmlEsc(s, forAttr) {
    let out = String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    if (forAttr) out = out.replace(/"/g, "&quot;").replace(/'/g, "&apos;");
    return out;
}

function xmlUnesc(s) {
    return String(s)
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function csvField(s) {
    s = String(s);
    return /["\r\n,]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// Quote-aware CSV/TSV line splitter ("a,b" is one field; "" is a literal quote).
function splitCsvLine(line, delim) {
    const out = [];
    let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (q) {
            if (c === '"') {
                if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
            } else cur += c;
        } else if (c === '"') q = true;
        else if (c === delim) { out.push(cur); cur = ""; }
        else cur += c;
    }
    out.push(cur);
    return out;
}

function asxDuration(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const p2 = (n) => (n < 10 ? "0" + n : "" + n);
    return h + ":" + p2(m) + ":" + p2(s) + ".000";
}

// ---------------------------------------------------------------------------
// Read the source playlist (M3U / M3U8)
// ---------------------------------------------------------------------------

function parseM3u(text) {
    const lines = stripBom(String(text)).split(/\r?\n/);
    const items = [];
    let name = "";
    let title = null, dur = null, group = null;
    for (let raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.charAt(0) === "#") {
            if (/^#EXTM3U\b/i.test(line)) continue;
            if (/^#PLAYLIST:/i.test(line)) { name = line.slice(10).trim(); continue; }
            if (/^#EXTINF:/i.test(line)) {
                const rest = line.slice(8);
                const comma = rest.indexOf(",");
                const meta = comma >= 0 ? rest.slice(0, comma) : rest;
                title = comma >= 0 ? rest.slice(comma + 1).trim() : null;
                const dm = /^\s*(-?\d+)/.exec(meta);
                dur = dm ? parseInt(dm[1], 10) : null;
                if (title === "") title = null;
                continue;
            }
            if (/^#EXTGRP:/i.test(line)) { group = line.slice(8).trim(); continue; }
            continue; // any other directive (e.g. #EXTVLCOPT) is input-only
        }
        items.push({
            url: line,
            title: title !== null ? title : fallbackTitle(line),
            dur: typeof dur === "number" ? dur : null,
            group: group !== null ? group : null,
        });
        title = null; dur = null; group = null;
    }
    return { name, items };
}

// Resolve entries once, shared by all writers: --base prefixing for relative
// paths, and %20 for any whitespace so every output stays one clean token.
function resolveEntries(items, base) {
    return items.map(function (it) {
        let url = it.url;
        if (base && !hasScheme(url)) url = base.replace(/\/+$/, "/") + url.replace(/^\.\//, "");
        if (/\s/.test(url)) {
            // Keep every output one clean token: %20-encode whitespace in the path part, keep any fragment.
            const hash = url.indexOf("#");
            const pathPart = (hash >= 0 ? url.slice(0, hash) : url).replace(/\s/g, "%20");
            url = pathPart + (hash >= 0 ? url.slice(hash) : "");
        }
        return {
            url: url,
            title: it.title || fallbackTitle(url),
            dur: it.dur,
            group: it.group,
        };
    });
}

// ---------------------------------------------------------------------------
// Writers (one per output format)
// ---------------------------------------------------------------------------

function writePls(name, items) {
    const out = ["[playlist]"];
    items.forEach(function (it, i) {
        const n = i + 1;
        out.push("File" + n + "=" + oneLine(it.url));
        out.push("Title" + n + "=" + oneLine(it.title));
        out.push("Length" + n + "=" + (typeof it.dur === "number" && it.dur > 0 ? it.dur : -1));
    });
    out.push("NumberOfEntries=" + items.length);
    out.push("Version=2");
    return out.join("\n") + "\n";
}

function writeXspf(name, items) {
    const out = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<playlist version="1" xmlns="http://xspf.org/ns/0/">',
        "  <title>" + xmlEsc(name) + "</title>",
        "  <trackList>",
    ];
    items.forEach(function (it, i) {
        out.push("    <track>");
        out.push("      <location>" + xmlEsc(oneLine(it.url)) + "</location>");
        out.push("      <title>" + xmlEsc(oneLine(it.title)) + "</title>");
        if (it.group) out.push("      <annotation>" + xmlEsc(oneLine(it.group)) + "</annotation>");
        if (typeof it.dur === "number" && it.dur > 0) out.push("      <duration>" + it.dur * 1000 + "</duration>");
        out.push("      <trackNum>" + (i + 1) + "</trackNum>");
        out.push("    </track>");
    });
    out.push("  </trackList>");
    out.push("</playlist>");
    return out.join("\n") + "\n";
}

function writeWpl(name, items) {
    const out = [
        '<?wpl version="1.0"?>',
        "<smil>",
        "  <head>",
        '    <meta name="Generator" content="m3u-to-all-playlists"/>',
        '    <meta name="ItemCount" content="' + items.length + '"/>',
        "    <title>" + xmlEsc(name) + "</title>",
        "  </head>",
        "  <body>",
        "    <seq>",
    ];
    items.forEach(function (it) {
        out.push('      <media src="' + xmlEsc(oneLine(it.url), true) + '"/>');
    });
    out.push("    </seq>");
    out.push("  </body>");
    out.push("</smil>");
    return out.join("\n") + "\n";
}

function writeAsx(name, items) {
    const out = ['<asx version="3.0">', "  <title>" + xmlEsc(name) + "</title>"];
    items.forEach(function (it) {
        out.push("  <entry>");
        out.push("    <title>" + xmlEsc(oneLine(it.title)) + "</title>");
        out.push('    <ref href="' + xmlEsc(oneLine(it.url), true) + '"/>');
        if (typeof it.dur === "number" && it.dur > 0) out.push('    <duration value="' + asxDuration(it.dur) + '"/>');
        out.push("  </entry>");
    });
    out.push("</asx>");
    return out.join("\n") + "\n";
}

function writeCsv(name, items) {
    const out = ["title,url"];
    items.forEach(function (it) {
        out.push(csvField(oneLine(it.title)) + "," + csvField(oneLine(it.url)));
    });
    return out.join("\n") + "\n";
}

function writeJson(name, items) {
    const arr = items.map(function (it) {
        const o = { title: oneLine(it.title), url: oneLine(it.url) };
        if (typeof it.dur === "number" && it.dur > 0) o.duration = it.dur;
        if (it.group) o.group = oneLine(it.group);
        return o;
    });
    return JSON.stringify(arr, null, 2) + "\n";
}

function writeTxt(name, items) {
    const out = ["# " + name, "# Converted from M3U — one link per line.", ""];
    items.forEach(function (it) { out.push(oneLine(it.url)); });
    return out.join("\n") + "\n";
}

const WRITERS = { pls: writePls, xspf: writeXspf, wpl: writeWpl, asx: writeAsx, csv: writeCsv, json: writeJson, txt: writeTxt };

// ---------------------------------------------------------------------------
// Built-in round-trip checkers (read each written file back, compare to source)
// ---------------------------------------------------------------------------

function readPls(text) {
    const files = [], titles = [];
    const re = /^\s*(File|Title)(\d+)\s*=\s*(.*)$/gim;
    let m;
    while ((m = re.exec(text))) {
        const n = parseInt(m[2], 10) - 1;
        if (/^file$/i.test(m[1])) files[n] = m[3].trim();
        else titles[n] = m[3].trim();
    }
    const entries = [];
    files.forEach(function (u, i) { if (u) entries.push({ url: u, title: titles[i] || "" }); });
    return entries;
}

function readXspf(text) {
    const entries = [];
    const trackRe = /<track(?:\s[^>]*)?>([\s\S]*?)<\/track>/gi;
    let tm;
    while ((tm = trackRe.exec(text))) {
        const block = tm[1];
        const loc = /<(?:\w+:)?location(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?location>/i.exec(block);
        const tit = /<(?:\w+:)?title(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?title>/i.exec(block);
        if (loc) entries.push({ url: xmlUnesc(loc[1]).trim(), title: tit ? xmlUnesc(tit[1]).trim() : "" });
    }
    return entries;
}

function readWpl(text) {
    const entries = [];
    const re = /<(?:\w+:)?media\s[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
    let m;
    while ((m = re.exec(text))) entries.push({ url: xmlUnesc(m[1]).trim(), title: "" });
    return entries;
}

function readAsx(text) {
    const entries = [];
    const entryRe = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
    let em;
    while ((em = entryRe.exec(text))) {
        const block = em[1];
        const href = /<ref\s[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(block);
        const tit = /<(?:\w+:)?title(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?title>/i.exec(block);
        if (href) entries.push({ url: xmlUnesc(href[1]).trim(), title: tit ? xmlUnesc(tit[1]).trim() : "" });
    }
    return entries;
}

function readCsv(text) {
    const lines = text.split(/\r?\n/).filter(function (l) { return l.trim() && !/^title,url\s*$/i.test(l.trim()); });
    const entries = [];
    for (let line of lines) {
        const cells = splitCsvLine(line, ",");
        let url = "", title = "";
        for (let c of cells) {
            c = c.trim();
            if (!c) continue;
            if (!url && hasScheme(c)) url = c;
            else if (!url && !title && /\.[A-Za-z0-9]{1,5}$/.test(c) && !/\s/.test(c)) url = c;
            else if (!title) title = c;
        }
        if (url) entries.push({ url: url, title: title });
    }
    return entries;
}

function readJson(text) {
    const data = JSON.parse(text);
    const list = Array.isArray(data) ? data : [data];
    return list.map(function (it) {
        if (typeof it === "string") return { url: it, title: "" };
        return { url: String(it.url || it.src || it.file || it.href || ""), title: String(it.title || it.name || "") };
    }).filter(function (it) { return it.url; });
}

function readTxt(text) {
    return text.split(/\r?\n/)
        .map(function (l) { return l.trim(); })
        .filter(function (l) { return l && l.charAt(0) !== "#"; })
        .map(function (l) { return { url: l, title: "" }; });
}

const READERS = { pls: readPls, xspf: readXspf, wpl: readWpl, asx: readAsx, csv: readCsv, json: readJson, txt: readTxt };

// The title each writer emits — the exact string the checkers must see back.
function expectedTitle(it) { return oneLine(it.title); }

function validateFormat(ext, text, items) {
    const got = READERS[ext](text);
    const problems = [];
    if (got.length !== items.length) {
        problems.push("entry count " + got.length + " != expected " + items.length);
    }
    for (let i = 0; i < Math.min(got.length, items.length); i++) {
        if (got[i].url !== oneLine(items[i].url)) problems.push("entry " + (i + 1) + " url mismatch: " + JSON.stringify(got[i].url) + " != " + JSON.stringify(oneLine(items[i].url)));
        // Formats without per-entry titles (wpl, txt) are checked on URLs only.
        if (ext !== "wpl" && ext !== "txt" && got[i].title !== expectedTitle(items[i])) {
            problems.push("entry " + (i + 1) + " title mismatch: " + JSON.stringify(got[i].title) + " != " + JSON.stringify(expectedTitle(items[i])));
        }
    }
    return problems;
}

// ---------------------------------------------------------------------------
// Demo playlist, used when the script runs without an input file
// ---------------------------------------------------------------------------

const SAMPLE_M3U = [
    "#EXTM3U",
    "#PLAYLIST:Conversion test pack",
    "#EXTINF:312,SoundHelix - Song One",
    "https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3",
    "#EXTGRP:Demo group",
    "#EXTINF:248,SoundHelix - Song Two",
    "https://www.soundhelix.com/examples/mp3/SoundHelix-Song-2.mp3",
    "#EXTINF:-1,MDN CC0 audio - T-Rex Roar",
    "https://interactive-examples.mdn.mozilla.net/media/cc0-audio/t-rex-roar.mp3",
    "#EXTINF:321,SoundHelix - Song Three",
    "https://www.soundhelix.com/examples/mp3/SoundHelix-Song-3.mp3",
    "#EXTINF:154,Codeskulptor - Epoq, Lepidoptera (title, with commas)",
    "https://commondatastorage.googleapis.com/codeskulptor-assets/Epoq-Lepidoptera.ogg",
    "",
].join("\n");

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function usage() {
    console.log("Usage: node m3u_to_all_playlists.js [input.m3u] [-o outdir] [--base URL] [--name NAME]");
    console.log("  With no input, a demo sample.m3u is created in the current directory and converted.");
    console.log("  Output: one .pls, .xspf, .wpl, .asx, .csv, .json and .txt file per input playlist.");
}

function main() {
    const argv = process.argv.slice(2);
    let input = null, outDir = null, base = null, nameOpt = null, showHelp = false;
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "-o" || a === "--out") outDir = argv[++i];
        else if (a === "--base") base = argv[++i];
        else if (a === "--name") nameOpt = argv[++i];
        else if (a === "-h" || a === "--help") showHelp = true;
        else if (a.charAt(0) === "-") { console.error("Unknown option: " + a); usage(); process.exit(1); }
        else if (input === null) input = a;
        else { console.error("Unexpected extra argument: " + a); usage(); process.exit(1); }
    }
    if (showHelp) { usage(); return 0; }

    // No input: create (or reuse) the demo sample next to the current directory.
    if (input === null) {
        input = path.join(process.cwd(), "sample.m3u");
        if (!fs.existsSync(input)) {
            fs.writeFileSync(input, SAMPLE_M3U, "utf8");
            console.log("Created demo playlist: " + input);
        }
    }

    input = path.resolve(input);
    let text;
    try {
        text = fs.readFileSync(input, "utf8");
    } catch (err) {
        console.error("Cannot read " + input + ": " + err.message);
        return 1;
    }

    const parsed = parseM3u(text);
    const name = nameOpt || parsed.name || path.basename(input).replace(/\.[^.]+$/, "") || "Playlist";
    if (!parsed.items.length) {
        console.error("No entries found in " + input + " — is it really an M3U playlist?");
        return 1;
    }
    const items = resolveEntries(parsed.items, base);

    const targetDir = outDir ? path.resolve(outDir) : path.dirname(input);
    try { fs.mkdirSync(targetDir, { recursive: true }); } catch (err) { /* already there */ }
    const stem = path.basename(input).replace(/\.[^.]+$/, "") || "playlist";

    console.log("\nConverting " + parsed.items.length + " entries from " + path.basename(input) + " (\"" + name + "\")");
    if (base) console.log("Relative entries resolved against: " + base);

    let failures = 0;
    for (const fmt of FORMATS) {
        const file = path.join(targetDir, stem + "." + fmt.ext);
        const content = WRITERS[fmt.ext](name, items);
        fs.writeFileSync(file, content, "utf8");
        const problems = validateFormat(fmt.ext, content, items);
        const pad = fmt.ext.length === 4 ? " " : ""; // align the column
        if (problems.length) {
            failures++;
            console.log("  FAIL " + path.basename(file) + "   " + fmt.label);
            problems.forEach(function (p) { console.log("        - " + p); });
        } else {
            console.log("  ok   " + path.basename(file) + pad + "   " + fmt.label + " — " + items.length + " entries, round-trip check passed");
        }
    }

    console.log("");
    if (failures) {
        console.error(failures + " file(s) failed the round-trip check.");
        return 1;
    }
    console.log("All " + FORMATS.length + " formats written to " + targetDir + " and verified.");
    console.log("Test them in the File Viewer: open this folder (Open a local folder) and click any");
    console.log("playlist file, or paste its URL via \"Load extra source\".");
    return 0;
}

process.exitCode = main();
