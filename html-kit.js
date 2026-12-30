#!/usr/bin/env node
'use strict';

/*
 * html-kit.js — split inline CSS/JavaScript out of HTML, or inline local
 * stylesheet/script files back into one HTML document.
 *
 * Dependencies: Node.js built-ins only. Designed for Node.js 18+; tested on Node.js 22.
 *
 * Safety principles:
 * - Does not fetch network URLs.
 * - Refuses to overwrite existing outputs unless --force is supplied.
 * - Creates a non-overwriting backup before an in-place edit by default.
 * - Keeps script/style placement in the HTML, rather than concatenating
 *   blocks and accidentally changing execution/cascade order.
 * - Leaves constructs alone when moving them would predictably change meaning.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');
const { pathToFileURL, fileURLToPath } = require('node:url');

const VERSION = '1.3.0';
const JS_MIME_TYPES = new Set([
  'application/ecmascript', 'application/javascript', 'application/x-ecmascript',
  'application/x-javascript', 'text/ecmascript', 'text/javascript',
  'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2',
  'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5',
  'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript',
]);
const RAW_TEXT_TAGS = new Set([
  'script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed',
  'noframes', 'noscript', 'plaintext',
]);
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr',
]);

class CliError extends Error {}

function warn(message) {
  process.stderr.write(`Warning: ${message}\n`);
}
function info(message) {
  process.stdout.write(`${message}\n`);
}
function fail(message) {
  throw new CliError(message);
}
function isPathInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}
function samePath(a, b) {
  const aa = path.resolve(a);
  const bb = path.resolve(b);
  return process.platform === 'win32' ? aa.toLowerCase() === bb.toLowerCase() : aa === bb;
}
function decodeUtf8Buffer(buffer, label) {
  if (buffer.length >= 2 && ((buffer[0] === 0xFF && buffer[1] === 0xFE) || (buffer[0] === 0xFE && buffer[1] === 0xFF))) {
    fail(`${label} is UTF-16 encoded. Convert it to UTF-8 before using html-kit; this tool will not silently rewrite its character encoding.`);
  }
  const bom = buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const text = decoder.decode(bom ? buffer.subarray(3) : buffer);
    return { text, bom };
  } catch (_) {
    fail(`${label} is not valid UTF-8. Convert it to UTF-8 before using html-kit; the original file has not been changed.`);
  }
}
function readUtf8(file) {
  return decodeUtf8Buffer(fs.readFileSync(file), file);
}
function assertHtmlDocument(tags, source, file) {
  const root = tags.find((tag) => !tag.closing && tag.name === 'html');
  const xmlns = root && getAttr(root, 'xmlns');
  const xhtmlDoctype = /<!doctype\s+html[^>]*xhtml/i.test(source.slice(0, 2048));
  const xmlDeclaration = /^\s*<\?xml\b/i.test(source);
  if (xmlDeclaration || (xmlns && xmlns.value.trim() === 'http://www.w3.org/1999/xhtml') || xhtmlDoctype) {
    fail(`${file} appears to be XHTML/XML. html-kit targets text/html documents; convert it to HTML5 serialization first.`);
  }
}
function validateDeclaredCharset(tags, source, file) {
  const allowed = isUtf8Charset;
  for (const tag of tags) {
    if (tag.closing || tag.insideSvg || tag.insideMath || tag.insideTemplate || tag.name !== 'meta') continue;
    const charset = getAttr(tag, 'charset');
    if (charset && !allowed(charset.value)) {
      fail(`${file} declares charset="${charset.value}". html-kit safely supports UTF-8 only; convert the file and update its charset declaration first.`);
    }
    const equiv = getAttr(tag, 'http-equiv');
    const content = getAttr(tag, 'content');
    if (equiv && content && equiv.value.trim().toLowerCase() === 'content-type') {
      const match = content.value.match(/charset\s*=\s*["']?([^\s;"']+)/i);
      if (match && !allowed(match[1])) {
        fail(`${file} declares charset="${match[1]}". html-kit safely supports UTF-8 only; convert the file and update its charset declaration first.`);
      }
    }
  }
  const xml = source.match(/^\s*<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/i);
  if (xml && !allowed(xml[1])) {
    fail(`${file} declares XML encoding "${xml[1]}". html-kit safely supports UTF-8 only.`);
  }
}
function isUtf8Charset(value) {
  return /^(?:utf-?8)$/i.test(String(value || '').trim());
}
function hasCurrentScriptReference(source) {
  // Deliberately broad: bracket notation and optional chaining are common too.
  return /\bcurrentScript\b/.test(source);
}
function hasDynamicImport(source) {
  // Comments are legal between `import` and `(`, not just whitespace.
  return /\bimport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*(?:\r?\n|$))*\(/.test(source);
}
function hasImportMeta(source) {
  return /\bimport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*(?:\r?\n|$))*\.\s*meta\b/.test(source);
}
function hasRelativeStringImageSetSource(css) {
  const imageSet = /(?:-webkit-)?image-set\s*\(/ig;
  let match;
  while ((match = imageSet.exec(css))) {
    let i = imageSet.lastIndex;
    let depth = 1;
    while (i < css.length && depth > 0) {
      if (css.startsWith('/*', i)) {
        const end = css.indexOf('*/', i + 2);
        i = end === -1 ? css.length : end + 2;
        continue;
      }
      const ch = css[i];
      if (ch === '\"' || ch === "'") {
        const quote = ch;
        const start = ++i;
        while (i < css.length) {
          if (css[i] === '\\') { i += 2; continue; }
          if (css[i] === quote) break;
          i++;
        }
        if (depth === 1) {
          const value = decodeCssEscapes(css.slice(start, i).trim());
          if (value && !value.startsWith('#') && !value.startsWith('/') &&
              !value.startsWith('\\') && !(/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//'))) return true;
        }
        if (i < css.length) i++;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    imageSet.lastIndex = Math.max(imageSet.lastIndex, i);
  }
  return false;
}
function hasCspMeta(tags) {
  return tags.some((tag) => {
    if (tag.closing || tag.insideSvg || tag.insideMath || tag.insideTemplate || tag.name !== 'meta') return false;
    const equiv = getAttr(tag, 'http-equiv');
    return !!equiv && equiv.value.trim().toLowerCase() === 'content-security-policy';
  });
}
function verifyIntegrity(buffer, integrity) {
  if (!integrity) return true;
  const strength = { sha256: 1, sha384: 2, sha512: 3 };
  const candidates = [];
  for (const token of integrity.trim().split(/\s+/)) {
    const match = token.match(/^(sha256|sha384|sha512)-([^?]+)(?:\?.*)?$/i);
    if (match) candidates.push({ algorithm: match[1].toLowerCase(), digest: match[2] });
  }
  if (!candidates.length) return false;
  const strongest = Math.max(...candidates.map((item) => strength[item.algorithm]));
  return candidates.filter((item) => strength[item.algorithm] === strongest).some((item) => {
    try {
      const expected = Buffer.from(item.digest, 'base64');
      const actual = crypto.createHash(item.algorithm).update(buffer).digest();
      return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    } catch (_) { return false; }
  });
}
function writeUtf8(file, text, bom = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = (bom ? '\uFEFF' : '') + text;
  const temp = `${file}.htmlkit-tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(temp, data, { encoding: 'utf8', flag: 'wx' });
    if (fs.existsSync(file)) {
      try {
        fs.chmodSync(temp, fs.statSync(file).mode);
      } catch (_) {
        // Permissions are best-effort; the content write is what matters.
      }
    }
    fs.renameSync(temp, file);
  } catch (error) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (_) {}
    throw error;
  }
}
function makeBackup(file) {
  let candidate = `${file}.bak`;
  let n = 1;
  while (fs.existsSync(candidate)) candidate = `${file}.bak.${n++}`;
  fs.copyFileSync(file, candidate, fs.constants.COPYFILE_EXCL);
  return candidate;
}
function htmlEscapeAttribute(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}
function escapeAttributeValue(value, quote) {
  let escaped = String(value).replace(/&/g, '&amp;');
  if (quote === "'") escaped = escaped.replace(/'/g, '&#39;');
  else escaped = escaped.replace(/"/g, '&quot;');
  return escaped;
}
function decodeHtmlAttribute(value) {
  return String(value).replace(/&(#(?:x[0-9a-f]+|[0-9]+)|amp|quot|apos|lt|gt);/gi, (whole, entity) => {
    if (entity[0] === '#') {
      const hex = entity[1] && entity[1].toLowerCase() === 'x';
      const number = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(number) || number <= 0 || number > 0x10FFFF || (number >= 0xD800 && number <= 0xDFFF)) return '\uFFFD';
      try { return String.fromCodePoint(number); } catch (_) { return '\uFFFD'; }
    }
    return ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' })[entity.toLowerCase()] || whole;
  });
}

/*
 * A small quote-aware HTML tokenizer. It is intentionally not a complete
 * HTML5 tree builder, but it handles comments, declarations, quoted `>`
 * characters, raw-text elements, case-insensitive tag names, and malformed
 * EOF safely. It follows the browser's important raw-text rule: a literal
 * closing </script> or </style> ends that element even inside a JS/CSS string.
 */
function findTagEnd(source, start) {
  let quote = null;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i + 1;
    }
  }
  return -1;
}
function isHtmlTagBoundary(ch) {
  return ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}
function findRawClose(source, from, tagName) {
  const lower = source.toLowerCase();
  const closeNeedle = `</${tagName}`;
  if (tagName !== 'script') {
    let at = from;
    while ((at = lower.indexOf(closeNeedle, at)) !== -1) {
      if (isHtmlTagBoundary(source[at + closeNeedle.length])) {
        const end = findTagEnd(source, at);
        if (end !== -1) return { start: at, end };
        return null;
      }
      at += closeNeedle.length;
    }
    return null;
  }

  // The HTML tokenizer has escaped and double-escaped states for script data.
  // Handling them avoids mistaking </script> inside legacy <!-- <script> ...
  // wrappers for the actual closing tag.
  const openNeedle = '<script';
  let state = 0; // 0=data, 1=escaped, 2=double escaped
  for (let i = from; i < source.length; i++) {
    if (state === 0 && lower.startsWith('<!--', i)) {
      state = 1; i += 3; continue;
    }
    if (state === 1 && lower.startsWith('-->', i)) {
      state = 0; i += 2; continue;
    }
    if (state === 1 && lower.startsWith(openNeedle, i) && isHtmlTagBoundary(source[i + openNeedle.length])) {
      state = 2; i += openNeedle.length - 1; continue;
    }
    if (state === 2 && lower.startsWith(closeNeedle, i) && isHtmlTagBoundary(source[i + closeNeedle.length])) {
      state = 1; i += closeNeedle.length - 1; continue;
    }
    if (state !== 2 && lower.startsWith(closeNeedle, i) && isHtmlTagBoundary(source[i + closeNeedle.length])) {
      const end = findTagEnd(source, i);
      if (end !== -1) return { start: i, end };
      return null;
    }
  }
  return null;
}
function parseTag(raw, absoluteStart) {
  let i = 1;
  const closing = raw[i] === '/';
  if (closing) i++;
  while (/\s/.test(raw[i] || '')) i++;
  const nameStart = i;
  while (i < raw.length && !/[\s/>]/.test(raw[i])) i++;
  const name = raw.slice(nameStart, i).toLowerCase();
  if (!name) return null;
  const attrs = [];
  if (!closing) {
    while (i < raw.length - 1) {
      while (i < raw.length - 1 && /[\s/]/.test(raw[i])) i++;
      if (i >= raw.length - 1 || raw[i] === '>') break;
      const attrStart = i;
      while (i < raw.length - 1 && !/[\s=/>]/.test(raw[i])) i++;
      if (i === attrStart) { i++; continue; }
      const rawName = raw.slice(attrStart, i);
      const lowerName = rawName.toLowerCase();
      while (i < raw.length - 1 && /\s/.test(raw[i])) i++;
      let value = '';
      let hasValue = false;
      let valueStart = -1;
      let valueEnd = -1;
      let quote = null;
      if (raw[i] === '=') {
        hasValue = true;
        i++;
        while (i < raw.length - 1 && /\s/.test(raw[i])) i++;
        if (raw[i] === '"' || raw[i] === "'") {
          quote = raw[i++];
          valueStart = i;
          while (i < raw.length - 1 && raw[i] !== quote) i++;
          valueEnd = i;
          value = raw.slice(valueStart, valueEnd);
          if (raw[i] === quote) i++;
        } else {
          valueStart = i;
          while (i < raw.length - 1 && !/[\s>]/.test(raw[i])) i++;
          valueEnd = i;
          value = raw.slice(valueStart, valueEnd);
        }
      }
      attrs.push({
        name: lowerName, rawName, value: decodeHtmlAttribute(value), rawValue: value,
        hasValue, valueStart, valueEnd, quote,
      });
    }
  }
  return { name, closing, attrs, absoluteStart, raw };
}
function getAttr(tag, name) {
  if (!tag) return null;
  const found = tag.attrs.find((a) => a.name === name.toLowerCase());
  return found || null;
}
function hasAttr(tag, name) {
  return !!getAttr(tag, name);
}
function isSelfClosingSyntax(raw) {
  return /\/\s*>$/.test(raw);
}
function scanHtml(source) {
  const elements = [];
  const tags = [];
  let i = 0;
  let svgDepth = 0;
  let mathDepth = 0;
  let templateDepth = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) break;
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (source.startsWith('<!', lt) || source.startsWith('<?', lt)) {
      const end = findTagEnd(source, lt + 2);
      if (end === -1) break;
      i = end;
      continue;
    }
    const end = findTagEnd(source, lt + 1);
    if (end === -1) break;
    const raw = source.slice(lt, end);
    const tag = parseTag(raw, lt);
    if (!tag) { i = end; continue; }
    tag.insideSvg = svgDepth > 0;
    tag.insideMath = mathDepth > 0;
    tag.insideTemplate = templateDepth > 0;
    tags.push(tag);

    if (tag.closing) {
      if (tag.name === 'svg' && svgDepth > 0) svgDepth--;
      if (tag.name === 'math' && mathDepth > 0) mathDepth--;
      if (tag.name === 'template' && templateDepth > 0) templateDepth--;
      i = end;
      continue;
    }
    const insideSvg = svgDepth > 0;
    if (tag.name === 'svg') svgDepth++;
    if (tag.name === 'math') mathDepth++;
    if (tag.name === 'template') templateDepth++;

    if (RAW_TEXT_TAGS.has(tag.name)) {
      if (tag.name === 'plaintext') break;
      const close = findRawClose(source, end, tag.name);
      if (!close) {
        elements.push({ tag, insideSvg, insideMath: tag.insideMath, insideTemplate: tag.insideTemplate, contentStart: end, contentEnd: source.length, closeStart: -1, closeEnd: -1, unclosed: true });
        break;
      }
      elements.push({ tag, insideSvg, insideMath: tag.insideMath, insideTemplate: tag.insideTemplate, contentStart: end, contentEnd: close.start, closeStart: close.start, closeEnd: close.end, unclosed: false });
      i = close.end;
      continue;
    }
    if (!VOID_TAGS.has(tag.name) && !isSelfClosingSyntax(raw)) {
      // For non-raw elements, the tokenizer continues normally. This is not
      // a DOM stack: only SVG namespace context is tracked conservatively.
    }
    i = end;
  }
  return { elements, tags };
}
function hasBaseHref(tags) {
  for (const tag of tags) {
    if (!tag.closing && !tag.insideSvg && !tag.insideMath && !tag.insideTemplate && tag.name === 'base' && getAttr(tag, 'href')) return true;
  }
  return false;
}
// Moving a block empties its textContent (and a <style> turns into a <link>), so a page that
// reads its own blocks must keep them. Deliberately over-cautious: a false hit only stays inline.
function pageReadsBlock(source, tag) {
  const kind = tag.name;
  const query = new RegExp(`getElementsByTagName\\(\\s*["'\`]${kind}["'\`]|querySelector(?:All)?\\(\\s*(["'\`])(?:(?!\\1)[^\\n])*?(?<![\\w.#=-])${kind}(?![\\w-])`, 'i');
  if (query.test(source)) return true;
  if (kind === 'script' ? /\bdocument\s*\.\s*scripts\b/.test(source) : /\bstyleSheets\b/.test(source)) return true;
  const id = getAttr(tag, 'id');
  if (!id || !id.value) return false;
  const escaped = id.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rest = source.slice(0, tag.absoluteStart) + source.slice(tag.absoluteStart + tag.raw.length);
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(rest);
}
function tagIsJavaScript(tag) {
  const type = getAttr(tag, 'type');
  if (!type || !type.value.trim()) {
    const language = getAttr(tag, 'language');
    return !language || /^(?:javascript|ecmascript|jscript)(?:[0-9]+(?:\.[0-9]+)?)?$/i.test(language.value.trim());
  }
  const normalized = type.value.trim().toLowerCase().split(';')[0].trim();
  if (normalized === 'module') return true;
  if (/^text\/javascript[0-9]+(?:\.[0-9]+)?$/.test(normalized)) return true;
  return JS_MIME_TYPES.has(normalized);
}
function tagIsModule(tag) {
  const type = getAttr(tag, 'type');
  return !!type && type.value.trim().toLowerCase() === 'module';
}
function tagIsCss(tag) {
  const type = getAttr(tag, 'type');
  return !type || !type.value.trim() || type.value.trim().toLowerCase() === 'text/css';
}
function attrRawParts(tag, omitNames = new Set()) {
  const raw = tag.raw;
  const start = 1 + (tag.closing ? 1 : 0) + tag.name.length;
  const end = raw.length - 1;
  const parts = [];
  let i = start;
  while (i < end) {
    const whitespaceStart = i;
    while (i < end && /\s/.test(raw[i])) i++;
    const attrStart = i;
    if (i >= end || raw[i] === '/') break;
    while (i < end && !/[\s=/>]/.test(raw[i])) i++;
    if (i === attrStart) { i++; continue; }
    const name = raw.slice(attrStart, i).toLowerCase();
    while (i < end && /\s/.test(raw[i])) i++;
    if (raw[i] === '=') {
      i++;
      while (i < end && /\s/.test(raw[i])) i++;
      if (raw[i] === '"' || raw[i] === "'") {
        const q = raw[i++];
        while (i < end && raw[i] !== q) i++;
        if (raw[i] === q) i++;
      } else {
        while (i < end && !/[\s>]/.test(raw[i])) i++;
      }
    }
    if (!omitNames.has(name)) parts.push(raw.slice(whitespaceStart, i));
  }
  return parts.join('');
}
function addAttributeToOpeningTag(tag, name, value, omitNames = new Set()) {
  const kept = attrRawParts(tag, omitNames);
  const open = `<${tag.name}${kept} ${name}="${htmlEscapeAttribute(value)}">`;
  return open;
}
function makeLinkFromStyle(tag, href) {
  const attrs = attrRawParts(tag, new Set(['rel', 'href', 'integrity', 'crossorigin', 'referrerpolicy', 'fetchpriority', 'charset', 'as']));
  return `<link rel="stylesheet" href="${htmlEscapeAttribute(href)}"${attrs}>`;
}
function makeStyleFromLink(tag, css) {
  const attrs = attrRawParts(tag, new Set(['rel', 'href', 'integrity', 'crossorigin', 'referrerpolicy', 'fetchpriority', 'charset', 'as']));
  return `<style${attrs}>${css}</style>`;
}
function makeScriptFromExternal(tag, js) {
  const attrs = attrRawParts(tag, new Set([
    'src', 'integrity', 'crossorigin', 'referrerpolicy', 'fetchpriority',
    'attributionsrc',
  ]));
  return `<script${attrs}>${js}</script>`;
}
function getStem(file) {
  const base = path.basename(file);
  const ext = path.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}
function ensureOutputExtension(name, extension, optionName) {
  const clean = String(name || '').trim();
  if (!clean) fail(`${optionName} cannot be empty.`);
  const current = path.extname(clean);
  if (!current) return `${clean}${extension}`;
  if (current.toLowerCase() !== extension) {
    fail(`${optionName} must use the ${extension} extension (received: ${clean}).`);
  }
  return clean;
}
function resolveNamedOutput(baseDir, name, extension, optionName) {
  const withExtension = ensureOutputExtension(name, extension, optionName);
  return path.resolve(path.isAbsolute(withExtension) ? withExtension : path.join(baseDir, withExtension));
}
function numberedAssetPath(firstPath, number) {
  if (number === 1) return firstPath;
  const extension = path.extname(firstPath);
  const stem = getStem(firstPath);
  return path.join(path.dirname(firstPath), `${stem}.${number}${extension}`);
}
function commentReplacement(comment) {
  const lineBreaks = comment.match(/\r\n|\r|\n|\u2028|\u2029/g);
  return lineBreaks ? lineBreaks.join('') : ' ';
}
function stripCssComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i++;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === quote) { i++; break; }
        i++;
      }
      out += source.slice(start, i);
      continue;
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += commentReplacement(source.slice(i, stop));
      i = stop;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}
function readJsQuotedString(source, start, quote) {
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === '\\') { i += 2; continue; }
    if (source[i] === quote) return i + 1;
    if ((quote === '"' || quote === "'") && /[\r\n\u2028\u2029]/.test(source[i])) return i;
    i++;
  }
  return i;
}
function readJsRegex(source, start) {
  let i = start + 1;
  let inCharacterClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '\r' || ch === '\n' || ch === '\u2028' || ch === '\u2029') return -1;
    if (ch === '[') inCharacterClass = true;
    else if (ch === ']') inCharacterClass = false;
    else if (ch === '/' && !inCharacterClass) {
      i++;
      while (i < source.length && /[A-Za-z]/.test(source[i])) i++;
      return i;
    }
    i++;
  }
  return -1;
}
const JS_REGEX_PREFIX_KEYWORDS = new Set([
  'await', 'case', 'catch', 'continue', 'delete', 'do', 'else', 'finally',
  'in', 'instanceof', 'new', 'of', 'return', 'throw', 'typeof', 'void',
  'yield', 'if', 'while', 'for', 'with', 'switch', 'var', 'let', 'const',
  'default', 'extends', 'import', 'export', 'as', 'from',
]);
const JS_CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const JS_BLOCK_KEYWORDS = new Set(['else', 'try', 'finally', 'do']);
function isJsIdentifierStartAt(source, index) {
  return /^[\p{ID_Start}$_]/u.test(source.slice(index));
}
function jsIdentifierEnd(source, index) {
  const match = source.slice(index).match(/^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*/u);
  return match ? index + match[0].length : index + 1;
}
function stripJavaScriptComments(source) {
  function scanCode(start, stopAtTemplateBrace) {
    let out = '';
    let i = start;
    let braceDepth = 0;
    let canStartRegex = true;
    let lastToken = 'start';
    let lastClosedParenKind = '';
    let pendingFunction = false;
    let pendingClass = false;
    const parenStack = [];
    const braceStack = [];
    const punctuators = [
      '>>>=', '===', '!==', '**=', '&&=', '||=', '??=', '>>>', '...', '=>',
      '?.', '++', '--', '==', '!=', '<=', '>=', '+=', '-=', '*=', '/=',
      '%=', '&=', '|=', '^=', '<<', '>>', '&&', '||', '??', '**', '<<=', '>>=',
    ];
    while (i < source.length) {
      const ch = source[i];
      if (stopAtTemplateBrace && ch === '}' && braceDepth === 0) {
        return { text: out, index: i + 1 };
      }
      if (/\s/.test(ch)) { out += ch; i++; continue; }

      // ECMAScript line/block comments, plus legacy HTML-like script comments.
      if (source.startsWith('//', i) || source.startsWith('/*', i)) {
        if (source.startsWith('//', i)) {
          let end = i + 2;
          while (end < source.length && !/[\r\n\u2028\u2029]/.test(source[end])) end++;
          out += commentReplacement(source.slice(i, end));
          i = end;
        } else {
          const close = source.indexOf('*/', i + 2);
          const end = close === -1 ? source.length : close + 2;
          out += commentReplacement(source.slice(i, end));
          i = end;
        }
        continue;
      }
      if (source.startsWith('<!--', i) || (ch === '-' && source.startsWith('-->', i))) {
        const previousLineBreak = Math.max(
          source.lastIndexOf('\n', i - 1), source.lastIndexOf('\r', i - 1),
          source.lastIndexOf('\u2028', i - 1), source.lastIndexOf('\u2029', i - 1),
        );
        const atLineStart = /^[\t\f\v ]*$/.test(source.slice(previousLineBreak + 1, i));
        if (source.startsWith('<!--', i) || atLineStart) {
          let end = i + (source.startsWith('<!--', i) ? 4 : 3);
          while (end < source.length && !/[\r\n\u2028\u2029]/.test(source[end])) end++;
          out += commentReplacement(source.slice(i, end));
          i = end;
          continue;
        }
      }

      if (ch === '"' || ch === "'") {
        const end = readJsQuotedString(source, i, ch);
        out += source.slice(i, end);
        i = end;
        canStartRegex = false;
        lastToken = 'value';
        continue;
      }
      if (ch === '`') {
        out += '`';
        i++;
        while (i < source.length) {
          if (source[i] === '\\') {
            out += source.slice(i, Math.min(i + 2, source.length));
            i += 2;
            continue;
          }
          if (source[i] === '`') { out += '`'; i++; break; }
          if (source.startsWith('${', i)) {
            out += '${';
            const nested = scanCode(i + 2, true);
            out += nested.text + '}';
            i = nested.index;
            continue;
          }
          out += source[i++];
        }
        canStartRegex = false;
        lastToken = 'value';
        continue;
      }
      if (ch === '/' && canStartRegex) {
        const end = readJsRegex(source, i);
        if (end !== -1) {
          out += source.slice(i, end);
          i = end;
          canStartRegex = false;
          lastToken = 'value';
          continue;
        }
      }
      if (isJsIdentifierStartAt(source, i)) {
        const end = jsIdentifierEnd(source, i);
        const word = source.slice(i, end);
        out += word;
        i = end;
        if (lastToken === '.' || lastToken === '?.') canStartRegex = false;
        else canStartRegex = JS_REGEX_PREFIX_KEYWORDS.has(word);
        if (word === 'function') pendingFunction = true;
        if (word === 'class') pendingClass = true;
        lastToken = word;
        continue;
      }
      if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] || ''))) {
        const match = source.slice(i).match(/^(?:0[xX][\da-fA-F](?:_?[\da-fA-F])*n?|0[bB][01](?:_?[01])*n?|0[oO][0-7](?:_?[0-7])*n?|(?:\d(?:_?\d)*)?\.\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?n?|\d(?:_?\d)*(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?n?)/);
        const token = match ? match[0] : ch;
        out += token;
        i += token.length;
        canStartRegex = false;
        lastToken = 'value';
        continue;
      }

      let punctuator = punctuators.find((item) => source.startsWith(item, i));
      if (!punctuator) punctuator = ch;
      out += punctuator;
      i += punctuator.length;
      if (punctuator === '(') {
        const kind = JS_CONTROL_PAREN_KEYWORDS.has(lastToken) ? 'control' : (pendingFunction ? 'function' : '');
        parenStack.push(kind);
        pendingFunction = false;
        canStartRegex = true;
        lastToken = '(';
      } else if (punctuator === ')') {
        lastClosedParenKind = parenStack.pop() || '';
        canStartRegex = lastClosedParenKind === 'control';
        lastToken = ')';
      } else if (punctuator === '{') {
        const isBlock = pendingClass || lastToken === '=>' || JS_BLOCK_KEYWORDS.has(lastToken) ||
          lastClosedParenKind === 'control' || lastClosedParenKind === 'function' ||
          lastToken === 'start' || lastToken === ';';
        braceStack.push(isBlock);
        braceDepth++;
        pendingClass = false;
        lastClosedParenKind = '';
        canStartRegex = true;
        lastToken = '{';
      } else if (punctuator === '}') {
        const wasBlock = braceStack.pop() || false;
        if (braceDepth > 0) braceDepth--;
        canStartRegex = wasBlock;
        lastToken = '}';
      } else if (punctuator === ']' ) {
        canStartRegex = false;
        lastToken = ']';
      } else if (punctuator === '++' || punctuator === '--' || punctuator === '.' || punctuator === '?.') {
        canStartRegex = false;
        lastToken = punctuator;
      } else if (punctuator === '/') {
        canStartRegex = true;
        lastToken = '/';
      } else if (punctuator === '/=') {
        canStartRegex = true;
        lastToken = '/=';
      } else if (punctuator === '(' || punctuator === '[') {
        canStartRegex = true;
        lastToken = punctuator;
      } else if (punctuator === '}' || punctuator === ')') {
        // handled above
      } else if (punctuator === ':') {
        canStartRegex = true;
        lastToken = ':';
      } else if (punctuator === ',') {
        canStartRegex = true;
        lastToken = ',';
      } else if (punctuator === ';') {
        canStartRegex = true;
        lastToken = ';';
      } else if (punctuator === '=>') {
        canStartRegex = true;
        lastToken = '=>';
      } else if (/^(?:=|==|===|!=|!==|<|>|<=|>=|\+|-|\*|%|&|\||\^|!|~|\?|&&|\|\||\?\?|\*\*|<<|>>|>>>|\+=|-=|\*=|%=|&=|\|=|\^=|<<=|>>=|>>>=|&&=|\|\|=|\?\?=)$/.test(punctuator)) {
        canStartRegex = true;
        lastToken = punctuator;
      } else {
        canStartRegex = false;
        lastToken = punctuator;
      }
    }
    return { text: out, index: i };
  }
  return scanCode(0, false).text;
}
function stripHtmlComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) { out += source.slice(i); break; }
    out += source.slice(i, lt);
    if (source.startsWith('<!--', lt)) {
      const normalClose = source.indexOf('-->', lt + 4);
      const bangClose = source.indexOf('--!>', lt + 4);
      let close = normalClose;
      let closeLength = 3;
      if (bangClose !== -1 && (close === -1 || bangClose < close)) {
        close = bangClose;
        closeLength = 4;
      }
      i = close === -1 ? source.length : close + closeLength;
      continue;
    }
    const next = source[lt + 1] || '';
    if (!(next === '!' || next === '?' || next === '/' || /[A-Za-z]/.test(next))) {
      out += '<';
      i = lt + 1;
      continue;
    }
    const tagEnd = findTagEnd(source, lt + 1);
    if (tagEnd === -1) { out += source.slice(lt); break; }
    const raw = source.slice(lt, tagEnd);
    const tag = raw[0] === '<' && !raw.startsWith('<!') && !raw.startsWith('<?') ? parseTag(raw, lt) : null;
    out += raw;
    i = tagEnd;
    if (!tag || tag.closing || !RAW_TEXT_TAGS.has(tag.name)) continue;
    if (tag.name === 'plaintext') { out += source.slice(i); break; }
    const close = findRawClose(source, i, tag.name);
    if (!close) { out += source.slice(i); break; }
    out += source.slice(i, close.end);
    i = close.end;
  }
  return out;
}
function stripCommentsFromHtml(source) {
  const withoutHtmlComments = stripHtmlComments(source);
  const { elements, tags } = scanHtml(withoutHtmlComments);
  const edits = [];
  const hasMetaCsp = hasCspMeta(tags);
  let retainedInlineComments = false;
  for (const element of elements) {
    if (element.unclosed) continue;
    const tag = element.tag;
    const content = withoutHtmlComments.slice(element.contentStart, element.contentEnd);
    let cleaned = content;
    if (tag.name === 'style' && tagIsCss(tag)) cleaned = stripCssComments(content);
    else if (tag.name === 'script' && !hasAttr(tag, 'src') && tagIsJavaScript(tag)) cleaned = stripJavaScriptComments(content);
    if (cleaned !== content) {
      if (hasMetaCsp) retainedInlineComments = true;
      else edits.push({ start: element.contentStart, end: element.contentEnd, text: cleaned });
    }
  }
  for (const tag of tags) {
    if (tag.closing) continue;
    for (const attr of tag.attrs) {
      if (!attr.hasValue || attr.valueStart < 0 || attr.valueEnd < attr.valueStart) continue;
      let cleaned = attr.value;
      if (attr.name === 'style') cleaned = stripCssComments(attr.value);
      else if (/^on[a-z]/i.test(attr.name)) cleaned = stripJavaScriptComments(attr.value);
      else if ((attr.name === 'href' || attr.name === 'xlink:href') && /^\s*javascript:/i.test(attr.value)) {
        const scheme = attr.value.match(/^\s*javascript:/i)[0];
        cleaned = scheme + stripJavaScriptComments(attr.value.slice(scheme.length));
      }
      if (cleaned === attr.value) continue;
      if (hasMetaCsp) { retainedInlineComments = true; continue; }
      const escaped = escapeAttributeValue(cleaned, attr.quote);
      const replacement = attr.quote ? escaped : `"${escaped}"`;
      edits.push({
        start: tag.absoluteStart + attr.valueStart,
        end: tag.absoluteStart + attr.valueEnd,
        text: replacement,
      });
    }
  }
  if (retainedInlineComments) {
    warn('Inline CSS/JavaScript comments were retained because a meta Content-Security-Policy may use content hashes that comment removal would invalidate.');
  }
  edits.sort((a, b) => b.start - a.start);
  let result = withoutHtmlComments;
  for (const edit of edits) result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  return result;
}
function encodeRelativePath(relative) {
  return relative.split(/[\\/]/).map((part) => {
    if (part === '.' || part === '..' || part === '') return part;
    return encodeURIComponent(part).replace(/%2F/gi, '/');
  }).join('/');
}
function relativeHref(fromDir, targetFile) {
  const nativeRelative = path.relative(fromDir, targetFile);
  if (path.isAbsolute(nativeRelative)) {
    fail(`Cannot create a relative asset URL between different drives/shares: ${fromDir} -> ${targetFile}. Keep the HTML and assets on the same drive/share.`);
  }
  let rel = nativeRelative.split(path.sep).join('/');
  if (!rel.startsWith('.') && !rel.startsWith('/')) rel = `./${rel}`;
  return encodeRelativePath(rel);
}
const FULL_MINIFY_OPTIONS = {
  collapseWhitespace: true,
  conservativeCollapse: false,
  preserveLineBreaks: false,
  removeOptionalTags: false,
  removeComments: true,
  removeAttributeQuotes: true,
  collapseBooleanAttributes: true,
  normalizeAttributeValues: false,
  removeRedundantAttributes: false, // input[type=text] selectors need the attribute
  removeScriptTypeAttributes: true,
  removeStyleLinkTypeAttributes: true,
  minifyCSS: { level: 2 },
  minifyJS: {
    compress: { passes: 2 },
    mangle: true,
    // Keep top-level names stable: separate classic script blocks share the
    // same global environment and may refer to one another's declarations.
    format: { comments: false, beautify: false },
  },
};

const INSTALL_COMMAND = 'npm install --no-save --package-lock=false --ignore-scripts --no-audit --no-fund ' +
  'html-minifier-terser@7.2.0 terser@5.31.6 clean-css@5.3.3';

function loadFullMinifier() {
  const paths = [process.cwd(), __dirname];
  function load(name) {
    try { return require(require.resolve(name, { paths })); }
    catch (_) { return null; }
  }
  const html = load('html-minifier-terser');
  const terser = load('terser');
  const CleanCSS = load('clean-css');
  const missing = [];
  if (!html) missing.push('html-minifier-terser');
  if (!terser) missing.push('terser');
  if (!CleanCSS) missing.push('clean-css');
  if (missing.length) {
    fail(`--minify needs optional packages that are not installed: ${missing.join(', ')}.\n` +
      `Install them in this folder with:\n` +
      `  ${INSTALL_COMMAND}\n` +
      `Normal split/merge use still has no external dependencies.`);
  }
  return { html, terser, CleanCSS };
}

function assertMinifyCspSafe(source, file) {
  const { elements, tags } = scanHtml(source);
  if (!hasCspMeta(tags)) return;
  const inlineCode = elements.some((element) => {
    const tag = element.tag;
    if (element.unclosed || element.insideSvg || element.insideMath || element.insideTemplate) return false;
    if (tag.name === 'style' && tagIsCss(tag)) return true;
    return tag.name === 'script' && !hasAttr(tag, 'src') && tagIsJavaScript(tag) &&
      source.slice(element.contentStart, element.contentEnd).trim();
  }) || tags.some((tag) => !tag.closing && tag.attrs.some((attr) =>
    attr.name === 'style' || /^on[a-z]/i.test(attr.name) ||
    ((attr.name === 'href' || attr.name === 'xlink:href') && /^\s*javascript:/i.test(attr.value))));
  if (inlineCode) {
    fail(`${file}: --minify was stopped because a meta Content-Security-Policy may use hashes for inline code. Minifying it could invalidate the policy.`);
  }
}

function compactJsonScriptData(source, file) {
  const { elements } = scanHtml(source);
  const edits = [];
  for (const element of elements) {
    const tag = element.tag;
    if (tag.name !== 'script' || element.unclosed || element.insideSvg || element.insideMath || element.insideTemplate) continue;
    const typeAttr = getAttr(tag, 'type');
    const type = typeAttr ? typeAttr.value.trim().toLowerCase().split(';')[0] : '';
    if (!['application/json', 'application/ld+json', 'importmap', 'speculationrules'].includes(type)) continue;
    const raw = source.slice(element.contentStart, element.contentEnd);
    if (!raw.trim()) continue;
    let compact;
    try { compact = JSON.stringify(JSON.parse(raw)); }
    catch (error) { fail(`${file}: invalid JSON in <script type="${type}">: ${error.message}`); }
    edits.push({ start: element.contentStart, end: element.contentEnd, text: compact });
  }
  edits.sort((a, b) => b.start - a.start);
  for (const edit of edits) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
  return source;
}

async function minifyHtml(source, tools, file) {
  assertMinifyCspSafe(source, file);
  source = compactJsonScriptData(source, file);
  let result;
  try { result = await tools.html.minify(source, FULL_MINIFY_OPTIONS); }
  catch (error) { fail(`${file}: HTML minification failed: ${error.message}`); }
  if (typeof result !== 'string' || !result.trim()) fail(`${file}: minification produced empty HTML.`);
  return result;
}

async function minifyAsset(asset, tools) {
  const extension = path.extname(asset.file).toLowerCase();
  if (extension === '.css') {
    const result = new tools.CleanCSS({ level: 2, rebase: false, inline: false }).minify(asset.content);
    if (result.errors && result.errors.length) fail(`${asset.file}: CSS minification failed: ${result.errors[0]}`);
    if (result.warnings && result.warnings.length) {
      for (const warning of result.warnings) warn(`${asset.file}: ${warning}`);
    }
    return result.styles;
  }
  const result = await tools.terser.minify(asset.content, {
    compress: { passes: 2 },
    mangle: true,
    module: !!asset.module,
    format: { comments: false, beautify: false },
  });
  if (!result || typeof result.code !== 'string') fail(`${asset.file}: JavaScript minification produced no output.`);
  return result.code;
}

function parseArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  const options = {
    out: null,
    assetsDir: null,
    htmlName: null,
    jsName: null,
    cssName: null,
    noComments: false,
    minify: false,
    force: false,
    dryRun: false,
    backup: true,
    allowOutside: false,
    splitModules: false,
    help: false,
    version: false,
    files: [],
  };
  let positionalOnly = false;
  while (args.length) {
    const item = args.shift();
    if (positionalOnly) { options.files.push(item); continue; }
    if (item === '--') { positionalOnly = true; continue; }
    if (item === '--help' || item === '-h') options.help = true;
    else if (item === '--version' || item === '-v') options.version = true;
    else if (item === '--out' || item === '-o') {
      if (!args.length) fail(`${item} needs a path.`);
      options.out = args.shift();
    } else if (item === '--assets-dir') {
      if (!args.length) fail('--assets-dir needs a path.');
      options.assetsDir = args.shift();
    } else if (item === '--html-name') {
      if (!args.length) fail('--html-name needs a file name or path.');
      options.htmlName = args.shift();
    } else if (item === '--js-name') {
      if (!args.length) fail('--js-name needs a file name or path.');
      options.jsName = args.shift();
    } else if (item === '--css-name') {
      if (!args.length) fail('--css-name needs a file name or path.');
      options.cssName = args.shift();
    } else if (item === '--no-comments' || item === '--no-comment') options.noComments = true;
    else if (item === '--minify') options.minify = true;
    else if (item === '--force' || item === '-f') options.force = true;
    else if (item === '--dry-run' || item === '-n') options.dryRun = true;
    else if (item === '--no-backup') options.backup = false;
    else if (item === '--allow-outside') options.allowOutside = true;
    else if (item === '--split-modules') options.splitModules = true;
    else if (item.startsWith('-')) fail(`Unknown option: ${item}`);
    else options.files.push(item);
  }
  return { command, options };
}
function globSegmentRegex(segment) {
  let source = '^';
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else if (ch === '[') {
      const close = segment.indexOf(']', i + 1);
      if (close !== -1) {
        let body = segment.slice(i + 1, close);
        if (body[0] === '!') body = `^${body.slice(1)}`;
        source += `[${body.replace(/\\/g, '\\\\')}]`;
        i = close;
      } else source += '\\[';
    } else source += ch.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  source += '$';
  return new RegExp(source, process.platform === 'win32' ? 'i' : '');
}
function expandOneGlob(pattern) {
  const absolute = path.resolve(pattern);
  const parsed = path.parse(absolute);
  const segments = absolute.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  if (!segments.some((part) => /[*?[]/.test(part))) return [];
  const matches = [];
  const seenDirs = new Set();
  function visit(directory, index) {
    if (index >= segments.length) {
      try { if (fs.statSync(directory).isFile()) matches.push(directory); } catch (_) {}
      return;
    }
    const segment = segments[index];
    if (segment === '**') {
      visit(directory, index + 1); // Zero directory levels.
      let entries;
      try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (_) { return; }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue; // Do not follow symlink directories.
        const child = path.join(directory, entry.name);
        let real;
        try { real = fs.realpathSync(child); } catch (_) { continue; }
        if (seenDirs.has(real)) continue;
        seenDirs.add(real);
        visit(child, index);
      }
      return;
    }
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (_) { return; }
    const matcher = globSegmentRegex(segment);
    for (const entry of entries) {
      if (!matcher.test(entry.name)) continue;
      const candidate = path.join(directory, entry.name);
      if (index === segments.length - 1) {
        try { if (fs.statSync(candidate).isFile()) matches.push(candidate); } catch (_) {}
      } else if (entry.isDirectory()) {
        visit(candidate, index + 1);
      }
    }
  }
  visit(parsed.root, 0);
  return matches;
}
function expandInputGlobs(files) {
  const seen = new Set();
  const expanded = [];
  for (const file of files) {
    let matches = [];
    try { matches = expandOneGlob(file); } catch (_) { /* Keep it as a literal path for a useful error. */ }
    const candidates = matches.length ? matches : [file];
    for (const candidate of candidates) {
      const absolute = path.resolve(candidate);
      const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
      if (!seen.has(key)) { seen.add(key); expanded.push(candidate); }
    }
  }
  return expanded;
}

function printHelp() {
  process.stdout.write(`html-kit ${VERSION} — split and recombine HTML, CSS and JavaScript\n\n` +
`Usage:\n` +
`  node html-kit.js split <page.html> [more.html ...] [options]\n` +
`  node html-kit.js merge <page.html> [more.html ...] [options]\n` +
`  node html-kit.js help\n\n` +
`Split options:\n` +
`  -o, --out <file>       HTML output path (default: edit the input in place)\n` +
`      --html-name <file> HTML output name/path, relative to input folder\n` +
`      --js-name <file>   Name/path for the first generated JS file\n` +
`      --css-name <file>  Name/path for the first generated CSS file\n` +
`      --assets-dir <dir> Put generated .css/.js files in this directory\n` +
`      --no-comments      Remove HTML, CSS and JavaScript comments (not minification)\n` +
`      --minify           Full HTML/CSS/JS minification (optional packages required)\n` +
`      --split-modules    Also extract module scripts (they will not run over file://)\n` +
`  -f, --force            Overwrite colliding output/assets (old copies are backed up)\n` +
`  -n, --dry-run          Show what would change without writing files\n` +
`      --no-backup        Do not back up files before overwriting them (not recommended)\n\n` +
`Merge options:\n` +
`  -o, --out <file>       Output path (default: <name>.single.html)\n` +
`      --no-comments      Remove HTML, CSS and JavaScript comments (not minification)\n` +
`      --minify           Full HTML/CSS/JS minification (optional packages required)\n` +
`  -f, --force            Overwrite the output file (the old copy is backed up)\n` +
`      --no-backup        Do not back up files before overwriting them\n` +
`  -n, --dry-run          Show what would change without writing files\n` +
`      --allow-outside    Permit local references outside the HTML folder\n\n` +
`Examples:\n` +
`  node html-kit.js split "my page.html"\n` +
`  node html-kit.js split index.html --js-name app.js --css-name theme.css\n` +
`  node html-kit.js split page.html --html-name build/page.html --assets-dir build/assets\n` +
`  node html-kit.js split *.html --no-comments\n` +
`  node html-kit.js split index.html --minify\n` +
`  node html-kit.js merge "my page.html"\n` +
`  node html-kit.js merge app.html -o release/app.html --no-comments\n` +
`  node html-kit.js merge app.html --minify\n\n` +
`Notes:\n` +
`  • You can pass multiple files; common patterns like *.html and **/*.html are expanded too.\n` +
`  • Default split names are page.html, page.js and page.css.\n` +
`  • Multiple blocks remain separate to preserve execution/cascade order; later files\n` +
`    are named page.2.js, page.3.js, page.2.css, and so on.\n` +
`  • --js-name/--css-name set the first file name; numbered siblings use the same stem.\n` +
`  • Relative custom JS/CSS paths are resolved from --assets-dir (or the HTML folder).\n` +
`  • --html-name and --out are alternatives; do not use both.\n` +
`  • Split extracts <style> blocks and executable <script> blocks; style= attributes stay put.\n` +
`  • Merge inlines local stylesheet links and executable script src references.\n` +
`  • Remote/root-relative resources, JSON/import maps and non-JS script types stay put.\n` +
`    Merge only reads local files; it never downloads.\n` +
`  • --minify uses html-minifier-terser, Terser and Clean-CSS for aggressive\n` +
`    HTML/CSS/JS compression. They are optional and only needed with --minify.\n` +
`    Install with this one line:\n` +
`      ${INSTALL_COMMAND}\n` +
`    It also minifies extracted .js/.css assets; top-level names stay stable.\n` +
`  • --no-comments removes HTML comments, CSS/JS comments in inline blocks and\n` +
`    style/event-handler attributes, plus local CSS/JS as merge inlines them.\n` +
`    It preserves other whitespace and line breaks; it does not minify or reformat.\n` +
`  • For safety, inline CSS/JS comments are retained when a meta CSP is present,\n` +
`    because removing them can invalidate a content-hash policy.\n` +
`  • Any file about to be overwritten with different content is first copied to\n` +
`    <name>.bak (or the next free .bak.N name).\n` +
`  • Blocks the page reads back (by id or tag name) stay inline.\n` +
`  • A <base href> makes safe splitting ambiguous, so affected inline blocks stay inline.\n` +
`  • Blocks inside SVG/MathML/template, with load handlers, or using document.currentScript stay put.\n` +
`  • Dynamic imports and module imports stay put when URL resolution could change.\n` +
`  • XHTML/XML documents are rejected; this tool is for text/html.\n` +
`  • Module scripts using import.meta, or whose imports could resolve differently,\n` +
`    stay inline. Async/deferred classic scripts stay external when merging.\n` +
`  • Only UTF-8 files are changed; unsupported encodings are rejected, not corrupted.\n` +
`  • Local SRI hashes are verified before merge. Meta CSP blocks are left alone.\n` +
`  • Scripts/styles containing HTML raw-text closing/parser sequences stay external.\n` +
`  • This is a conservative tokenizer, not a full HTML5 parser; --minify delegates\n` +
`    actual compression to dedicated minifier packages.\n`);
}

function prepareWrite(file, content, options, { inPlace = false, bom = false } = {}) {
  const exists = fs.existsSync(file);
  if (exists && !inPlace && !options.force && !options.dryRun) fail(`Output already exists: ${file}\nUse --force to overwrite it.`);
  if (exists && inPlace && !options.force && !options.backup && !options.dryRun) {
    fail(`Refusing to edit ${file} without a backup. Remove --no-backup or use --force to acknowledge the overwrite.`);
  }
  return { file, content, bom, exists, inPlace };
}
function assertDistinctWriteTargets(writes) {
  const seen = new Map();
  for (const item of writes) {
    const absolute = path.resolve(item.file);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    if (seen.has(key)) fail(`Two generated outputs resolve to the same file: ${absolute}`);
    seen.set(key, true);
  }
}
function commitWrites(writes, options) {
  // Validate every destination before making any change.
  for (const item of writes) {
    if (fs.existsSync(item.file) && !item.inPlace && !options.force && !options.dryRun) {
      fail(`Output already exists: ${item.file}\nUse --force to overwrite it.`);
    }
    if (fs.existsSync(item.file) && item.inPlace && !options.force && !options.backup && !options.dryRun) {
      fail(`Refusing to edit ${item.file} without a backup. Remove --no-backup or use --force.`);
    }
  }
  const backups = [];
  if (options.backup && !options.dryRun) {
    for (const item of writes) {
      if (!fs.existsSync(item.file)) continue;
      const next = Buffer.from((item.bom ? '\uFEFF' : '') + item.content, 'utf8');
      if (!fs.readFileSync(item.file).equals(next)) backups.push([item.file, makeBackup(item.file)]);
    }
  }
  for (const item of writes) writeUtf8(item.file, item.content, item.bom);
  for (const [, backup] of backups) info(`Backup: ${backup}`);
}

async function splitCommand(input, options, minifyTools) {
  const requestedInputPath = path.resolve(input);
  if (!fs.existsSync(requestedInputPath) || !fs.statSync(requestedInputPath).isFile()) fail(`HTML file not found: ${input}`);
  const inputPath = fs.realpathSync(requestedInputPath);
  const outputPath = options.htmlName
    ? resolveNamedOutput(path.dirname(inputPath), options.htmlName, '.html', '--html-name')
    : path.resolve(options.out || inputPath);
  let { text: source, bom } = readUtf8(inputPath);
  const originalSource = source;
  if (options.noComments) source = stripCommentsFromHtml(source);
  const commentsChanged = source !== originalSource;
  const { elements, tags } = scanHtml(source);
  assertHtmlDocument(tags, source, inputPath);
  validateDeclaredCharset(tags, source, inputPath);
  const cspMetaPresent = hasCspMeta(tags);
  const baseHrefPresent = hasBaseHref(tags);
  const changes = [];
  const assets = [];
  const counters = { css: 0, js: 0 };
  let skipped = 0;
  const outputDir = path.dirname(outputPath);
  const assetsDir = path.resolve(options.assetsDir || outputDir);
  if (!samePath(path.dirname(inputPath), outputDir)) {
    warn(`HTML output is in a different folder; unchanged relative URLs in the HTML will resolve from the new folder.`);
  }
  const stem = getStem(outputPath);
  const firstJsPath = options.jsName
    ? resolveNamedOutput(assetsDir, options.jsName, '.js', '--js-name')
    : path.join(assetsDir, `${stem}.js`);
  const firstCssPath = options.cssName
    ? resolveNamedOutput(assetsDir, options.cssName, '.css', '--css-name')
    : path.join(assetsDir, `${stem}.css`);
  let rewritten = source;
  const replacements = [];

  for (const element of elements) {
    const { tag } = element;
    if (element.unclosed) {
      if (tag.name === 'style' || tag.name === 'script') {
        warn(`Unclosed <${tag.name}> at byte/character offset ${tag.absoluteStart}; left it untouched.`);
      }
      continue;
    }
    if (element.insideSvg || element.insideMath || element.insideTemplate) continue;
    if ((tag.name === 'style' || tag.name === 'script') && (hasAttr(tag, 'onload') || hasAttr(tag, 'onerror') || hasAttr(tag, 'onreadystatechange'))) {
      warn(`Inline <${tag.name}> at offset ${tag.absoluteStart} left inline because moving it would change load-event behavior.`);
      skipped++;
      continue;
    }
    if (cspMetaPresent && (tag.name === 'style' || tag.name === 'script')) {
      if ((tag.name === 'style' && tagIsCss(tag)) || (tag.name === 'script' && tagIsJavaScript(tag) && !hasAttr(tag, 'src'))) {
        warn(`Inline <${tag.name}> at offset ${tag.absoluteStart} left inline because moving it could change the meta Content-Security-Policy result.`);
        skipped++;
      }
      continue;
    }
    if (baseHrefPresent && (tag.name === 'style' || tag.name === 'script')) {
      if ((tag.name === 'style' && tagIsCss(tag)) || (tag.name === 'script' && tagIsJavaScript(tag) && !hasAttr(tag, 'src'))) {
        warn(`Inline <${tag.name}> at offset ${tag.absoluteStart} left inline because the document has <base href>.`);
      }
      continue;
    }
    const content = source.slice(element.contentStart, element.contentEnd);
    if (!content.trim()) continue;
    const extractable = (tag.name === 'style' && tagIsCss(tag)) ||
      (tag.name === 'script' && !hasAttr(tag, 'src') && tagIsJavaScript(tag));
    if (extractable && pageReadsBlock(source, tag)) {
      warn(`Inline <${tag.name}> at offset ${tag.absoluteStart} left inline because the page appears to read it (by id or tag name).`);
      skipped++;
      continue;
    }

    if (tag.name === 'style' && tagIsCss(tag)) {
      if (hasAttr(tag, 'scoped')) {
        warn(`Scoped <style> at offset ${tag.absoluteStart} left inline because its scope cannot be preserved externally.`);
        skipped++;
        continue;
      }
      const nextCssNumber = counters.css + 1;
      const assetPath = numberedAssetPath(firstCssPath, nextCssNumber);
      if (!samePath(path.dirname(inputPath), path.dirname(assetPath)) && hasRelativeStringImageSetSource(content)) {
        warn(`Inline CSS at offset ${tag.absoluteStart} left inline because a relative image-set() string URL cannot be safely relocated.`);
        skipped++;
        continue;
      }
      counters.css = nextCssNumber;
      const href = relativeHref(outputDir, assetPath);
      // A style block resolves relative url()/@import references against the
      // document. Once external, those references resolve against this CSS
      // file, so adjust them when --assets-dir differs from the HTML folder.
      const extractedCss = rewriteCssUrls(content, inputPath, assetPath);
      assets.push({ file: assetPath, content: extractedCss, bom: false, exists: fs.existsSync(assetPath), inPlace: false });
      const replacement = makeLinkFromStyle(tag, href);
      replacements.push({ start: tag.absoluteStart, end: element.closeEnd, text: replacement });
      changes.push({ type: 'CSS', sourceOffset: tag.absoluteStart, file: assetPath });
      continue;
    }

    if (tag.name === 'script' && !hasAttr(tag, 'src') && tagIsJavaScript(tag)) {
      const isModule = tagIsModule(tag);
      if (isModule) {
        if (!options.splitModules) {
          warn(`Module script at offset ${tag.absoluteStart} left inline because browsers block external modules over file://. Use --split-modules if the page is served over http(s).`);
          skipped++;
          continue;
        }
        if (hasAttr(tag, 'async')) {
          warn(`Module script at offset ${tag.absoluteStart} left inline because its async timing could change when externalized.`);
          skipped++;
          continue;
        }
        if (hasDynamicImport(content)) {
          warn(`Module script at offset ${tag.absoluteStart} left inline because dynamic import() resolution could change when externalized.`);
          skipped++;
          continue;
        }
        if (!samePath(outputDir, path.dirname(inputPath)) || !samePath(assetsDir, outputDir)) {
          warn(`Module script at offset ${tag.absoluteStart} left inline because its output location could change module import resolution.`);
          skipped++;
          continue;
        }
        if (hasImportMeta(content)) {
          warn(`Module script at offset ${tag.absoluteStart} left inline because it uses import.meta.`);
          skipped++;
          continue;
        }
      }
      if (!isModule && hasCurrentScriptReference(content)) {
        warn(`Inline script at offset ${tag.absoluteStart} left inline because it inspects document.currentScript.`);
        skipped++;
        continue;
      }
      if (!isModule && hasDynamicImport(content)) {
        warn(`Inline script at offset ${tag.absoluteStart} left inline because dynamic import() resolution could change when externalized.`);
        skipped++;
        continue;
      }
      counters.js++;
      const assetPath = numberedAssetPath(firstJsPath, counters.js);
      const href = relativeHref(outputDir, assetPath);
      // `defer` and `async` have no useful effect on an inline classic script,
      // but would change its timing when an external src is introduced.
      const omit = new Set(['src', 'integrity', 'crossorigin', 'referrerpolicy', 'fetchpriority', 'attributionsrc', 'charset']);
      if (!isModule) { omit.add('async'); omit.add('defer'); }
      const opening = addAttributeToOpeningTag(tag, 'src', href, omit);
      assets.push({ file: assetPath, content, module: isModule, bom: false, exists: fs.existsSync(assetPath), inPlace: false });
      replacements.push({
        start: tag.absoluteStart,
        end: element.contentEnd,
        text: opening,
      });
      changes.push({ type: isModule ? 'module JS' : 'JS', sourceOffset: tag.absoluteStart, file: assetPath });
      continue;
    }
    if (tag.name === 'script' && !hasAttr(tag, 'src') && !tagIsJavaScript(tag)) {
      // JSON-LD, import maps, speculation rules, template data, and framework
      // script types are intentionally not treated as executable JavaScript.
      skipped++;
    }
  }

  // Apply from right to left so source offsets remain valid.
  replacements.sort((a, b) => b.start - a.start);
  for (const replacement of replacements) {
    rewritten = rewritten.slice(0, replacement.start) + replacement.text + rewritten.slice(replacement.end);
  }

  let minifyChanged = false;
  if (minifyTools) {
    for (const asset of assets) asset.content = await minifyAsset(asset, minifyTools);
    const minified = await minifyHtml(rewritten, minifyTools, outputPath);
    minifyChanged = minified !== rewritten;
    rewritten = minified;
  }

  if (!changes.length && !commentsChanged && !minifyChanged) {
    info('Nothing to split; no eligible inline CSS/JavaScript blocks were found.');
    if (skipped) info(`Left ${skipped} non-extractable or intentionally preserved block(s) unchanged.`);
    return;
  }
  if (!changes.length && (commentsChanged || minifyChanged)) {
    const htmlWrite = prepareWrite(outputPath, rewritten, options, {
      inPlace: samePath(inputPath, outputPath), bom,
    });
    if (options.dryRun) {
      if (fs.existsSync(outputPath) && !samePath(inputPath, outputPath) && !options.force) info('Would stop: HTML output already exists; use --force to overwrite it.');
      info(`Dry run: ${[commentsChanged ? 'comments' : '', minifyChanged ? 'minification' : ''].filter(Boolean).join(' and ')} would be applied to ${outputPath}; no CSS/JavaScript blocks need extraction.`);
      return;
    }
    commitWrites([htmlWrite], options);
    info(`${minifyChanged ? 'Minification' : 'Comment removal'} complete: ${outputPath}`);
    if (skipped) info(`Preserved ${skipped} non-extractable or intentionally preserved block(s), with their comments removed where supported.`);
    return;
  }

  const htmlWrite = prepareWrite(outputPath, rewritten, options, {
    inPlace: samePath(inputPath, outputPath), bom,
  });
  const allWrites = [...assets, htmlWrite];
  assertDistinctWriteTargets(allWrites);
  // Existing assets are only overwritten when --force is explicit.
  const collisions = assets.filter((a) => a.exists).map((a) => a.file);
  if (!options.force && !options.dryRun && collisions.length) {
    fail(`Generated asset name already exists:\n  ${collisions.join('\n  ')}\nUse --force to overwrite the colliding file(s), or choose --assets-dir.`);
  }
  if (options.dryRun) {
    if (collisions.length && !options.force) info(`Would stop: ${collisions.length} generated asset name(s) already exist; use --force to overwrite them.`);
    info(`Dry run: ${changes.length} block(s) would be extracted.`);
    for (const item of changes) info(`  ${item.type} at offset ${item.sourceOffset} -> ${item.file}`);
    info(`HTML output: ${outputPath}`);
    return;
  }
  fs.mkdirSync(assetsDir, { recursive: true });
  commitWrites(allWrites, options);
  info(`Split complete: ${changes.length} block(s) extracted.`);
  for (const item of changes) info(`  ${item.type} -> ${item.file}`);
  info(`HTML: ${outputPath}`);
  if (skipped) info(`Preserved ${skipped} block(s) that were not safe/eligible to extract.`);
}

function getBaseHref(tags, inputPath) {
  for (const tag of tags) {
    if (!tag.closing && !tag.insideSvg && !tag.insideMath && !tag.insideTemplate && tag.name === 'base') {
      const href = getAttr(tag, 'href');
      if (href) return href.value;
    }
  }
  return null;
}
function resolveLocalReference(rawHref, htmlPath, baseHref, allowOutside) {
  const href = decodeHtmlAttribute(rawHref).trim();
  if (!href || href.startsWith('#') || href.startsWith('/') || href.startsWith('\\')) return { skip: 'empty, fragment-only, or root-relative URL' };
  if ((/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^file:/i.test(href)) || href.startsWith('//')) return { skip: 'non-local URL' };
  let documentUrl = pathToFileURL(htmlPath).href;
  if (baseHref) {
    try { documentUrl = new URL(baseHref, documentUrl).href; }
    catch (_) { return { skip: 'invalid <base href>' }; }
  }
  let resolved;
  try { resolved = /^file:/i.test(href) ? new URL(href) : new URL(href.replace(/\\/g, '/'), documentUrl); }
  catch (_) { return { skip: 'invalid URL' }; }
  if (resolved.protocol !== 'file:' || resolved.hostname) return { skip: 'reference resolves outside the local filesystem' };
  if (resolved.search) return { skip: 'query-string URL (not safe to map to a local file)' };
  let file;
  try { file = path.resolve(fileURLToPath(resolved)); }
  catch (_) { return { skip: 'invalid local file URL' }; }
  let real;
  try { real = fs.realpathSync(file); }
  catch (_) { return { skip: 'file does not exist' }; }
  if (!fs.statSync(real).isFile()) return { skip: 'reference is not a regular file' };
  const root = fs.realpathSync(path.dirname(htmlPath));
  if (!allowOutside && !isPathInside(root, real)) return { skip: 'file is outside the HTML folder (use --allow-outside)' };
  return { file, real };
}
function isStylesheetLink(tag) {
  if (tag.name !== 'link' || tag.closing) return false;
  const rel = getAttr(tag, 'rel');
  const href = getAttr(tag, 'href');
  if (!rel || !href) return false;
  return rel.value.toLowerCase().split(/\s+/).includes('stylesheet');
}
function isExternalScript(tag) {
  return tag.name === 'script' && !tag.closing && hasAttr(tag, 'src') && tagIsJavaScript(tag);
}
function isSafeInlineScriptContent(source) {
  // Literal end tags, and the HTML parser's legacy double-escape sequence,
  // can terminate or swallow an inline script even though they are harmless
  // inside an external .js file. Refuse rather than rewrite JavaScript text.
  if (findRawClose(source, 0, 'script')) return false;
  if (/<!--[\s\S]*?<script(?=[\s/>])/i.test(source)) return false;
  return true;
}

// CSS URL token handling: ignores comments and ordinary strings, then rewrites
// url(...) and quoted @import targets when moving CSS into a sibling HTML file.
function decodeCssEscapes(value) {
  return value.replace(/\\([0-9a-fA-F]{1,6}[\t\n\f\r ]?|[\t\n\f\r]|.)/gs, (whole, escaped) => {
    if (/^[0-9a-fA-F]{1,6}/.test(escaped)) {
      const digits = escaped.match(/^[0-9a-fA-F]{1,6}/)[0];
      const codePoint = Number.parseInt(digits, 16);
      if (!codePoint || codePoint > 0x10FFFF || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) return '\uFFFD';
      return String.fromCodePoint(codePoint);
    }
    if (/^[\t\n\f\r]$/.test(escaped)) return '';
    return escaped;
  });
}
function makeCssHref(raw, cssFile, outputHtml) {
  const value = decodeCssEscapes(raw.trim());
  if (!value || value.includes('/*') || value.startsWith('#') || value.startsWith('/') || value.startsWith('\\') ||
      /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value) || /^var\s*\(/i.test(value)) return null;
  const match = value.match(/^([^?#]*)([?#].*)?$/s);
  if (!match || !match[1]) return null;
  const pathname = match[1];
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch (_) { decoded = pathname; }
  const target = path.resolve(path.dirname(cssFile), decoded);
  const relative = relativeHref(path.dirname(outputHtml), target);
  return `${relative}${match[2] || ''}`;
}
function rewriteCssUrls(css, cssFile, outputHtml) {
  let out = '';
  let i = 0;
  while (i < css.length) {
    if (css.startsWith('/*', i)) {
      const end = css.indexOf('*/', i + 2);
      const stop = end === -1 ? css.length : end + 2;
      out += css.slice(i, stop); i = stop; continue;
    }
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const q = ch; let j = i + 1;
      while (j < css.length) {
        if (css[j] === '\\') { j += 2; continue; }
        if (css[j] === q) { j++; break; }
        j++;
      }
      out += css.slice(i, j); i = j; continue;
    }
    if (css.slice(i, i + 4).toLowerCase() === 'url(') {
      let j = i + 4;
      while (j < css.length && /\s/.test(css[j])) j++;
      let quote = null;
      let rawStart = j;
      if (css[j] === '"' || css[j] === "'") { quote = css[j]; rawStart = ++j; }
      let rawEnd = j;
      while (j < css.length) {
        if (css[j] === '\\') { j += 2; rawEnd = j; continue; }
        if (quote ? css[j] === quote : css[j] === ')') { rawEnd = j; break; }
        j++; rawEnd = j;
      }
      const rawValue = css.slice(rawStart, rawEnd);
      const replacement = makeCssHref(rawValue, cssFile, outputHtml);
      if (replacement !== null) {
        const q = quote || '';
        const tokenEnd = css.indexOf(')', j);
        if (tokenEnd !== -1) {
          out += `url(${q}${replacement}${q}${css.slice(rawEnd + (quote ? 1 : 0), tokenEnd + 1)}`;
          i = tokenEnd + 1; continue;
        }
      }
    }
    if (css[i] === '@' && css.slice(i, i + 7).toLowerCase() === '@import') {
      let j = i + 7;
      while (j < css.length) {
        if (/\s/.test(css[j])) { j++; continue; }
        if (css.startsWith('/*', j)) {
          const commentEnd = css.indexOf('*/', j + 2);
          if (commentEnd === -1) { j = css.length; break; }
          j = commentEnd + 2; continue;
        }
        break;
      }
      if (css[j] === '"' || css[j] === "'") {
        const q = css[j++]; const start = j;
        while (j < css.length && css[j] !== q) {
          if (css[j] === '\\') j++;
          j++;
        }
        const rawValue = css.slice(start, j);
        const replacement = makeCssHref(rawValue, cssFile, outputHtml);
        if (replacement !== null) {
          out += css.slice(i, start) + replacement;
          if (css[j] === q) out += q;
          i = css[j] === q ? j + 1 : j;
          continue;
        }
      }
    }
    out += css[i++];
  }
  return out;
}
function moduleCanInline(js, resourcePath, outputPath, hasBase) {
  if (hasBase) return false;
  if (!samePath(path.dirname(resourcePath), path.dirname(outputPath))) return false;
  if (hasImportMeta(js)) return false;
  return true;
}
async function mergeCommand(input, options, minifyTools) {
  const requestedInputPath = path.resolve(input);
  if (!fs.existsSync(requestedInputPath) || !fs.statSync(requestedInputPath).isFile()) fail(`HTML file not found: ${input}`);
  const inputPath = fs.realpathSync(requestedInputPath);
  const outputPath = path.resolve(options.out || path.join(path.dirname(inputPath), `${getStem(inputPath)}.single.html`));
  let { text: source, bom } = readUtf8(inputPath);
  const originalSource = source;
  if (options.noComments) source = stripCommentsFromHtml(source);
  const commentsChanged = source !== originalSource;
  const { elements, tags } = scanHtml(source);
  assertHtmlDocument(tags, source, inputPath);
  validateDeclaredCharset(tags, source, inputPath);
  const cspMetaPresent = hasCspMeta(tags);
  const baseHref = getBaseHref(tags, inputPath);
  const hasBase = baseHref !== null;
  if (!samePath(path.dirname(inputPath), path.dirname(outputPath)) && !hasBase) {
    warn(`Output HTML is in a different folder; unchanged relative URLs in the HTML and classic JavaScript will resolve from the new folder.`);
  }
  const replacements = [];
  const found = [];
  let skipped = 0;

  // Stylesheet links are ordinary (non-raw-text) tags, so process them from
  // the tokenizer's tag stream. Script elements need their matching raw-text
  // closing-tag offsets, so process those from the element stream below.
  for (const tag of tags) {
    if (tag.insideSvg || tag.insideMath || tag.insideTemplate || !isStylesheetLink(tag)) continue;
    if (hasBase) {
      warn(`Stylesheet ${getAttr(tag, 'href').value} left external because <base href> changes the URL base for inline CSS resources.`);
      skipped++;
      continue;
    }
    const hrefAttr = getAttr(tag, 'href');
    const linkCharset = getAttr(tag, 'charset');
    if (linkCharset && !isUtf8Charset(linkCharset.value)) {
      warn(`Stylesheet ${hrefAttr.value} left external because its charset attribute is not UTF-8.`);
      skipped++; continue;
    }
    if (hasAttr(tag, 'onload') || hasAttr(tag, 'onerror') || hasAttr(tag, 'onreadystatechange')) {
      warn(`Stylesheet ${hrefAttr.value} left external because the link has load-event handlers.`);
      skipped++; continue;
    }
    if (cspMetaPresent) {
      warn(`Stylesheet ${hrefAttr.value} left external because inlining could change the meta Content-Security-Policy result.`);
      skipped++; continue;
    }
    const resolved = resolveLocalReference(hrefAttr.value, inputPath, baseHref, options.allowOutside);
    if (resolved.skip) { skipped++; continue; }
    let cssBuffer;
    let css;
    try { cssBuffer = fs.readFileSync(resolved.file); css = decodeUtf8Buffer(cssBuffer, resolved.file).text; }
    catch (error) { warn(`Could not read stylesheet ${resolved.file}: ${error.message}`); skipped++; continue; }
    const cssCharset = css.match(/^\s*@charset\s+["']([^"']+)["']\s*;/i);
    if (cssCharset && !isUtf8Charset(cssCharset[1])) {
      warn(`Stylesheet ${hrefAttr.value} left external because it declares @charset "${cssCharset[1]}".`);
      skipped++; continue;
    }
    const integrity = getAttr(tag, 'integrity');
    if (integrity && !verifyIntegrity(cssBuffer, integrity.value)) {
      warn(`Stylesheet ${hrefAttr.value} left external because its integrity check did not match the local file.`);
      skipped++; continue;
    }
    if (options.noComments) css = stripCssComments(css);
    if (/<\/style(?=[\s/>])/i.test(css)) {
      warn(`Stylesheet ${hrefAttr.value} left external because it contains a literal </style sequence that cannot safely be embedded.`);
      skipped++; continue;
    }
    if (!samePath(path.dirname(resolved.file), path.dirname(outputPath)) && hasRelativeStringImageSetSource(css)) {
      warn(`Stylesheet ${hrefAttr.value} left external because a relative image-set() string URL cannot be safely relocated.`);
      skipped++; continue;
    }
    css = rewriteCssUrls(css, resolved.file, outputPath);
    const replacement = makeStyleFromLink(tag, css);
    replacements.push({ start: tag.absoluteStart, end: tag.absoluteStart + tag.raw.length, text: replacement });
    found.push({ type: 'CSS', file: resolved.file });
  }

  for (const element of elements) {
    const tag = element.tag;
    if (element.unclosed || element.insideSvg || element.insideMath || element.insideTemplate || !isExternalScript(tag)) continue;
    const srcAttr = getAttr(tag, 'src');
    const scriptCharset = getAttr(tag, 'charset');
    if (scriptCharset && !isUtf8Charset(scriptCharset.value)) {
      warn(`Script ${srcAttr.value} left external because its charset attribute is not UTF-8.`);
      skipped++; continue;
    }
    if (hasAttr(tag, 'onload') || hasAttr(tag, 'onerror') || hasAttr(tag, 'onreadystatechange')) {
      warn(`Script ${srcAttr.value} left external because the script has load-event handlers.`);
      skipped++; continue;
    }
    if (cspMetaPresent) {
      warn(`Script ${srcAttr.value} left external because inlining could change the meta Content-Security-Policy result.`);
      skipped++; continue;
    }
    const resolved = resolveLocalReference(srcAttr.value, inputPath, baseHref, options.allowOutside);
    if (resolved.skip) { skipped++; continue; }
    const isModule = tagIsModule(tag);
    const asyncAttr = hasAttr(tag, 'async');
    const deferAttr = hasAttr(tag, 'defer');
    if (asyncAttr || (!isModule && deferAttr)) {
      warn(`Script ${srcAttr.value} left external because async/defer timing cannot be preserved when inlined.`);
      skipped++; continue;
    }
    let jsBuffer;
    let js;
    try { jsBuffer = fs.readFileSync(resolved.file); js = decodeUtf8Buffer(jsBuffer, resolved.file).text; }
    catch (error) { warn(`Could not read script ${resolved.file}: ${error.message}`); skipped++; continue; }
    const integrity = getAttr(tag, 'integrity');
    if (integrity && !verifyIntegrity(jsBuffer, integrity.value)) {
      warn(`Script ${srcAttr.value} left external because its integrity check did not match the local file.`);
      skipped++; continue;
    }
    if (options.noComments) js = stripJavaScriptComments(js);
    if (hasDynamicImport(js)) {
      warn(`Script ${srcAttr.value} left external because dynamic import() resolution could change when inlined.`);
      skipped++; continue;
    }
    if (!isModule && hasCurrentScriptReference(js)) {
      warn(`Script ${srcAttr.value} left external because it inspects document.currentScript.`);
      skipped++; continue;
    }
    if (!isSafeInlineScriptContent(js)) {
      warn(`Script ${srcAttr.value} left external because its text contains HTML script-parser sequences that cannot safely be embedded.`);
      skipped++; continue;
    }
    if (isModule && !moduleCanInline(js, resolved.file, outputPath, hasBase)) {
      warn(`Module script ${srcAttr.value} left external because inlining could change its import/import.meta resolution.`);
      skipped++; continue;
    }
    const closeEnd = element.closeEnd;
    if (closeEnd === -1) { skipped++; continue; }
    const replacement = makeScriptFromExternal(tag, js);
    replacements.push({ start: tag.absoluteStart, end: closeEnd, text: replacement });
    found.push({ type: isModule ? 'module JS' : 'JS', file: resolved.file });
  }

  let merged = source;
  replacements.sort((a, b) => b.start - a.start);
  for (const item of replacements) merged = merged.slice(0, item.start) + item.text + merged.slice(item.end);
  let minifyChanged = false;
  if (minifyTools) {
    const minified = await minifyHtml(merged, minifyTools, outputPath);
    minifyChanged = minified !== merged;
    merged = minified;
  }
  if (!found.length && !commentsChanged && !minifyChanged) {
    info('Nothing to merge; no eligible local CSS/JavaScript references were found.');
    if (skipped) info(`Skipped ${skipped} reference(s) that were remote, unsafe, missing, or timing-sensitive.`);
    return;
  }

  const write = prepareWrite(outputPath, merged, options, {
    inPlace: samePath(inputPath, outputPath), bom,
  });
  if (options.dryRun) {
    if (fs.existsSync(outputPath) && !samePath(inputPath, outputPath) && !options.force) info(`Would stop: output already exists; use --force to overwrite it.`);
    if (found.length) info(`Dry run: ${found.length} local resource(s) would be inlined.`);
    else info(`Dry run: ${[commentsChanged ? 'comment removal' : '', minifyChanged ? 'minification' : ''].filter(Boolean).join(' and ') || 'no content changes'}; no local resources need inlining.`);
    for (const item of found) info(`  ${item.type} <- ${item.file}`);
    info(`HTML output: ${outputPath}`);
    return;
  }
  commitWrites([write], options);
  if (found.length) info(`Merge complete: ${found.length} local resource(s) inlined.`);
  else info(`${minifyChanged ? 'Minification' : 'Comment removal'} complete.`);
  for (const item of found) info(`  ${item.type} <- ${item.file}`);
  info(`HTML: ${outputPath}`);
  if (skipped) info(`Skipped ${skipped} reference(s) that were remote, unsafe, missing, or timing-sensitive.`);
}

async function main() {
  let parsed;
  try { parsed = parseArgs(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`Error: ${error.message}\n\n`); printHelp(); process.exitCode = 2; return; }
  const { command, options } = parsed;
  options.files = expandInputGlobs(options.files);
  if (options.version || command === 'version' || command === '--version' || command === '-v') { info(`html-kit ${VERSION}`); return; }
  if (options.help || !command || command === 'help' || command === '--help' || command === '-h') { printHelp(); return; }
  if (!['split', 'merge'].includes(command)) {
    process.stderr.write(`Error: unknown command '${command}'.\n\n`);
    printHelp(); process.exitCode = 2; return;
  }
  if (command === 'merge' && (options.assetsDir || options.htmlName || options.jsName || options.cssName)) {
    process.stderr.write('Error: --assets-dir, --html-name, --js-name and --css-name are only valid with split.\n');
    process.exitCode = 2; return;
  }
  if (command === 'split' && options.out && options.htmlName) {
    process.stderr.write('Error: use either --out or --html-name, not both.\n');
    process.exitCode = 2; return;
  }
  if (command === 'split' && options.allowOutside) {
    process.stderr.write('Error: --allow-outside is only valid with merge.\n');
    process.exitCode = 2; return;
  }
  if (!options.files.length) {
    process.stderr.write(`Error: ${command} needs at least one HTML file.\n\n`);
    printHelp(); process.exitCode = 2; return;
  }
  if (options.files.length > 1 && (options.out || options.htmlName || options.jsName || options.cssName || options.assetsDir)) {
    process.stderr.write('Error: --out, --html-name, --js-name, --css-name and --assets-dir are only valid when processing one input file.\n');
    process.exitCode = 2; return;
  }
  let minifyTools = null;
  if (options.minify) {
    try { minifyTools = loadFullMinifier(); }
    catch (error) { process.stderr.write(`Error: ${error.message}\n`); process.exitCode = 2; return; }
  }
  for (const input of options.files) {
    try {
      if (command === 'split') await splitCommand(input, options, minifyTools);
      else await mergeCommand(input, options, minifyTools);
    } catch (error) {
      process.stderr.write(`Error (${input}): ${error.message}\n`);
      process.exitCode = 1;
    }
  }
}

main().catch((error) => {
  process.stderr.write(`Fatal error: ${error && error.stack ? error.stack : error}\n`);
  process.exitCode = 1;
});
