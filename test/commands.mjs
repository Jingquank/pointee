// The toggle shortcut's wiring.
//
// Ctrl+Shift+P (by default) toggles Point Mode from the keyboard. The
// combination is recorded on the settings page and stored as one string
// ("ctrl+shift+KeyP", or "" when off); a capture-phase listener that is
// always registered in content.js compares each keydown against it exactly
// — code and every modifier — and asks the service worker to flip, which
// keeps the worker's activeTabs the single authority on the state.
//
// Page-side rather than a manifest command, on evidence from Brave: a
// suggested_key default registers with an empty shortcut on unpacked
// installs, so the "default" would silently not exist for anyone loading
// the extension by hand. Recording on the settings page binds instantly on
// every install kind, at the cost of one always-on listener whose only job
// is that comparison — and which stays out of text fields, where typing
// wins.
//
// What happens once flipped — frames, badge, broadcast — is covered by the
// browser suites. This file guards the seams between the three places that
// must agree: the default in content.js and settings.js, the stored format
// the recorder writes and the handler parses, and the message the handler
// sends and the worker routes.
//
// Run: node test/commands.mjs   (exit 1 on any failure)

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const content = readFileSync(join(root, "content.js"), "utf8");
const worker = readFileSync(join(root, "background.js"), "utf8");
const settingsJs = readFileSync(join(root, "settings/settings.js"), "utf8");
const settingsPage = readFileSync(join(root, "settings/index.html"), "utf8");

// ===== Harness =====

const rows = [];
let failures = 0;

function check(name, fn) {
  const errs = [];
  fn((msg) => errs.push(msg));
  failures += errs.length;
  rows.push({ case: name, result: errs.length ? "FAIL" : "ok", detail: errs.slice(0, 4).join("; ") });
}

const defaultIn = (src) => src.match(/DEFAULT_POINT_SHORTCUT = "([^"]+)"/)?.[1];

// ===== The default, agreed in both places =====

check("content.js and settings.js carry the same default combination", (fail) => {
  const fromContent = defaultIn(content);
  const fromSettings = defaultIn(settingsJs);
  if (!fromContent) return fail("content.js declares no DEFAULT_POINT_SHORTCUT");
  if (!fromSettings) return fail("settings.js declares no DEFAULT_POINT_SHORTCUT");
  if (fromContent !== fromSettings) {
    fail(`defaults differ: content.js ${JSON.stringify(fromContent)} vs settings.js ${JSON.stringify(fromSettings)}`);
  }
  // The stored shape: held modifiers, then the KeyboardEvent.code — and at
  // least one of Ctrl/Meta/Alt, or the default would swallow ordinary typing.
  const parts = fromContent.split("+");
  const mods = parts.slice(0, -1).map((m) => m.toLowerCase());
  if (!mods.some((m) => ["ctrl", "meta", "alt"].includes(m))) {
    fail(`default ${JSON.stringify(fromContent)} carries no Ctrl/Meta/Alt modifier`);
  }
  if (!/^[A-Z][A-Za-z0-9]*$/.test(parts[parts.length - 1])) {
    fail(`default ${JSON.stringify(fromContent)} does not end in a KeyboardEvent.code`);
  }
});

// ===== The page-side listener =====

const HANDLER_RE = /function onToggleShortcutKeyDown\(e\) \{([\s\S]*?)\n  \}/;

check("content.js listens always, compares exactly, and asks the worker", (fail) => {
  if (!content.includes('document.addEventListener("keydown", onToggleShortcutKeyDown, true)')) {
    fail("the toggle listener is not registered (capture) at load");
  }
  const body = content.match(HANDLER_RE)?.[1];
  if (!body) return fail("onToggleShortcutKeyDown is not defined in the expected shape");
  for (const needle of ["e.repeat", "isTextEntry(e.target)", "preventDefault", "stopImmediatePropagation"]) {
    if (!body.includes(needle)) fail(`the handler never checks ${needle}`);
  }
  // Exact modifiers: each of the four is compared against the stored
  // combination, so Ctrl+P and Ctrl+Shift+P remain different shortcuts.
  for (const mod of ["ctrl", "meta", "alt", "shift"]) {
    if (!body.includes(`e.${mod}Key !== s.${mod}`)) fail(`modifier ${mod} is not compared exactly`);
  }
  if (!/e\.code !== s\.code/.test(body)) fail("the key code is not compared");
  if (!/"PNT_TOGGLE_POINT"/.test(body)) fail("the handler does not ask the worker to flip");
});

check("the worker flips on the shortcut's message, from the sender's tab", (fail) => {
  if (!/"PNT_TOGGLE_POINT"/.test(worker)) fail("background.js never handles PNT_TOGGLE_POINT");
  if (!/PNT_TOGGLE_POINT[\s\S]{0,300}togglePoint\(\{\s*id:\s*sender\.tab\.id\s*\}\)/.test(worker)) {
    fail("the message does not route to togglePoint for the sender's tab");
  }
});

// ===== One mechanism only =====
// A manifest command with the same default would double-toggle (browser
// flips, page flips back) wherever both landed. The recorder is the only
// binder; keep the manifest out of it.

check("no manifest command competes with the recorded shortcut", (fail) => {
  if (manifest.commands && "toggle-point-mode" in manifest.commands) {
    fail("manifest.json declares toggle-point-mode again — two mechanisms, one key, double toggle");
  }
});

// ===== The recorder =====

check("the settings sheet records, shows and clears the combination", (fail) => {
  for (const id of ["shortcut-value", "shortcut-record", "shortcut-clear"]) {
    if (!settingsPage.includes(`id="${id}"`)) fail(`settings/index.html has no #${id}`);
  }
  if (!/store\.set\(\{\s*pointShortcut/.test(settingsJs)) {
    fail("settings.js never writes pointShortcut to storage");
  }
  if (!settingsJs.includes('"pointShortcut"')) {
    fail("settings.js never reads pointShortcut back");
  }
  // A bare key must not bind: the recorder requires a non-Shift modifier.
  if (!/e\.ctrlKey && !e\.metaKey && !e\.altKey/.test(settingsJs)) {
    fail("the recorder does not require Ctrl/Meta/Alt");
  }
});

// ===== The patterns actually pattern =====

check("the default extractor detects a drifted copy", (fail) => {
  const sample = 'const DEFAULT_POINT_SHORTCUT = "alt+KeyX"; // Mirror — change both';
  if (!/DEFAULT_POINT_SHORTCUT = "([^"]+)"/.test(sample)) fail("pattern missed a conventional declaration");
  if (defaultIn('let pointShortcut = "ctrl+shift+KeyP";') !== undefined) {
    fail("pattern matched a use, not the declaration — a changed default would pass vacuously");
  }
});

// ===== Report =====

for (const r of rows) {
  console.log(`${r.result.padEnd(5)} ${r.case}${r.detail ? " — " + r.detail : ""}`);
}
console.log(failures === 0 ? "\ncommands: all checks passed" : `\ncommands: ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
