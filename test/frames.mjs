// Point Mode inside iframes — the real extension, in a real browser.
//
// cdp.mjs runs content.js against a stubbed `chrome`, which cannot have frames:
// everything the iframe round added travels between frames through the
// extension's own service worker. So this suite builds the extension, loads it
// unpacked into Chrome for Testing (branded Chrome ignores --load-extension),
// and drives a top page on one origin holding an iframe on another — the shape
// of a claude.ai artifact — with real mouse and keyboard input.
//
// It checks the five ideas the round shipped:
//   1  the pointer goes straight into the iframe, no extra step
//   8  the frame's chrome is drawn by the top page, uncut by the iframe's edge,
//      and its screenshot studio opens over the whole tab
//   9  the card names the way down, and each step selects
//   10 Copy Code from inside the frame says which <iframe> to look in
//   11 a frame Pointee cannot enter is hatched and says so
//
// Run: node test/frames.mjs   (exit 1 on any failure)
//      node test/frames.mjs --headful   to watch it happen

import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, rmSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir, homedir } from "node:os";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HEADFUL = process.argv.includes("--headful");
const TOP_PORT = 8795;
const INNER_PORT = 8796;
const DEBUG_PORT = 9335;
const PROFILE = join(tmpdir(), "pnt-frames-profile");
const RM_PROFILE = { recursive: true, force: true, maxRetries: 20, retryDelay: 100 };

// Chrome for Testing: the build Playwright installs is the easiest to find.
function findBrowser() {
  if (process.env.PNT_CFT) return process.env.PNT_CFT;
  const base = join(homedir(), "Library/Caches/ms-playwright");
  if (existsSync(base)) {
    for (const dir of readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
      for (const arch of ["chrome-mac-arm64", "chrome-mac", "chrome-mac-x64"]) {
        const p = join(base, dir, arch, "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
        if (existsSync(p)) return p;
        const q = join(base, dir, arch, "Chromium.app/Contents/MacOS/Chromium");
        if (existsSync(q)) return q;
      }
    }
  }
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser"]) if (existsSync(p)) return p;
  return null;
}

// ===== the two origins =====
// 127.0.0.1 and localhost are different origins, so the iframe is as
// cross-origin to the top page as an artifact is to claude.ai.

const TOP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Top</title>
<style>
  body { margin: 0; font: 14px system-ui, sans-serif; background: #f4f2ef; }
  header { height: 48px; display: flex; align-items: center; gap: 12px; padding: 0 16px; background: #fff; border-bottom: 1px solid #ddd; }
  header .title { font-weight: 600; }
  #frame { display: block; width: 100%; height: 620px; border: 0; }
  #locked { position: absolute; right: 24px; bottom: 24px; width: 220px; height: 90px; border: 1px solid #999; }
</style></head><body>
<header><span class="title">Pocket City Atlas</span><button id="share">Share</button></header>
<iframe id="frame" title="Pocket City Atlas" src="http://localhost:${INNER_PORT}/inner.html"></iframe>
<iframe id="locked" title="Locked" src="http://127.0.0.1:9/"></iframe>
</body></html>`;

const INNER_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Inner</title>
<style>
  body { margin: 0; font: 14px Georgia, serif; background: #f6f3e9; color: #263c35; }
  nav.city-nav { height: 40px; display: flex; align-items: center; gap: 16px; padding: 0 24px; background: #fbf9f0; border-bottom: 1px solid #ccc; }
  nav.city-nav a { color: #36594b; text-decoration: none; font-weight: 600; }
  main { padding: 24px; }
  section.paper { background: #fffcf3; border: 1px solid #c8cbba; border-radius: 10px; padding: 16px; width: 280px; }
  h1 { margin: 0 0 6px; font-size: 40px; font-weight: normal; }
  .key-body { margin-top: 12px; }
  button.row { display: block; width: 100%; text-align: left; padding: 8px; border: 0; background: transparent; font: inherit; }
  button.row strong { font-weight: 600; }
  #swatch { width: 160px; height: 100px; margin-top: 16px; background: rgb(18, 171, 52); border-radius: 8px; }
</style></head><body>
<nav class="city-nav"><a href="#roosevelt-island" aria-current="page">Roosevelt Island</a><a href="#toronto">Toronto</a></nav>
<main>
  <section class="paper">
    <h1>The Octagon</h1>
    <div class="key-body">
      <button class="row" type="button"><span class="row-label"><strong>Octagon rotunda</strong></span></button>
      <button class="row" type="button"><span class="row-label"><strong>Residential wings</strong></span></button>
    </div>
  </section>
  <div id="swatch"></div>
</main>
</body></html>`;

function serve(port, html, path) {
  const server = createServer((req, res) => {
    if (new URL(req.url, "http://x").pathname === path) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    } else {
      res.writeHead(404).end("not found");
    }
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

// ===== CDP, flat sessions =====

let nextId = 1;
const pending = new Map();
const listeners = [];

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => resolve(ws));
    ws.addEventListener("error", reject);
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const w = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) w.reject(new Error(msg.error.message));
        else w.resolve(msg.result);
        return;
      }
      for (const l of listeners) l(msg);
    });
  });
}

let ws;
function send(method, params = {}, sessionId) {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, timeout = 6000) {
  const started = Date.now();
  let last;
  for (;;) {
    try { last = await fn(); } catch (e) { last = e; }
    if (last && !(last instanceof Error)) return last;
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}${last instanceof Error ? ": " + last.message : ""}`);
    await sleep(80);
  }
}

// ===== the run =====

const results = [];
let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    results.push(["ok", name]);
  } catch (err) {
    failures++;
    results.push(["FAIL", name + " — " + err.message]);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

async function main() {
  const browserPath = findBrowser();
  if (!browserPath) {
    console.log("frames: skipped — no Chrome for Testing or Chromium found (set PNT_CFT)");
    return;
  }
  execFileSync(join(ROOT, "build.sh"), { cwd: ROOT, stdio: "ignore" });
  const EXT = join(ROOT, "dist/chrome");

  const servers = [await serve(TOP_PORT, TOP_HTML, "/top.html"), await serve(INNER_PORT, INNER_HTML, "/inner.html")];
  rmSync(PROFILE, RM_PROFILE);
  const browser = spawn(browserPath, [
    ...(HEADFUL ? [] : ["--headless=new"]),
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE}`,
    `--load-extension=${EXT}`,
    `--disable-extensions-except=${EXT}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,800",
    // One renderer for both origins, so the frame's main world is reachable
    // from the page's session. Site isolation changes nothing the extension
    // does: its messages go through the service worker either way.
    "--disable-site-isolation-trials",
    "--disable-features=IsolateOrigins,site-per-process",
    "about:blank",
  ], { stdio: "ignore" });

  try {
    const version = await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      return r.ok ? r.json() : null;
    }, "the browser");
    ws = await connect(version.webSocketDebuggerUrl);

    // The extension's worker: Chrome runs a few component extensions of its
    // own, so the one that calls itself Pointee.
    const sessions = new Map();
    const sw = await waitFor(async () => {
      const { targetInfos } = await send("Target.getTargets");
      for (const t of targetInfos) {
        if (t.type !== "service_worker" || !t.url.startsWith("chrome-extension://")) continue;
        if (!sessions.has(t.targetId)) sessions.set(t.targetId, (await send("Target.attachToTarget", { targetId: t.targetId, flatten: true })).sessionId);
        const sessionId = sessions.get(t.targetId);
        const r = await send("Runtime.evaluate", { expression: "chrome.runtime.getManifest().name", returnByValue: true }, sessionId).catch(() => null);
        if (r && r.result && r.result.value === "Pointee") return sessionId;
      }
      return null;
    }, "Pointee's service worker", 20000);
    await send("Runtime.enable", {}, sw);

    // The page.
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const page = (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    const contexts = new Map(); // frameId -> main-world contextId
    // frameId -> the extension's own world, the only one that can open the
    // mirror's closed shadow root.
    const extContexts = new Map();
    listeners.push((msg) => {
      if (msg.sessionId !== page) return;
      if (msg.method === "Runtime.executionContextCreated") {
        const c = msg.params.context;
        if (c.auxData && c.auxData.isDefault) contexts.set(c.auxData.frameId, c.id);
        else if (c.auxData && c.auxData.type === "isolated" && /^chrome-extension:/.test(c.origin || "")) extContexts.set(c.auxData.frameId, c.id);
      }
    });
    await send("Page.enable", {}, page);
    await send("Runtime.enable", {}, page);
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }, page);
    await send("Browser.grantPermissions", {
      origin: `http://127.0.0.1:${TOP_PORT}`,
      permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    });
    await send("Page.navigate", { url: `http://127.0.0.1:${TOP_PORT}/top.html` }, page);

    const tree = await waitFor(async () => {
      const { frameTree } = await send("Page.getFrameTree", {}, page);
      const inner = (frameTree.childFrames || []).find((f) => f.frame.url.includes(`localhost:${INNER_PORT}`));
      return inner && contexts.has(inner.frame.id) && contexts.has(frameTree.frame.id) ? { top: frameTree.frame.id, inner: inner.frame.id } : null;
    }, "both frames");

    const evalIn = async (frame, expression, ext) => {
      const r = await send("Runtime.evaluate", {
        expression: `(async () => { ${expression} })()`,
        contextId: (ext ? extContexts : contexts).get(frame),
        awaitPromise: true,
        returnByValue: true,
      }, page);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const top = (x) => evalIn(tree.top, x);
    // In the top frame, as the extension: for the mirror's closed shadow root.
    const topExt = (x) => evalIn(tree.top, x, true);
    const inner = (x) => evalIn(tree.inner, x);

    // The point in the tab of an element inside the frame.
    const frameBox = () => top(`const r = document.getElementById("frame").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height };`);
    const innerPoint = async (sel, fx = 0.5, fy = 0.5) => {
      const f = await frameBox();
      const r = await inner(`const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width * ${fx}, y: r.top + r.height * ${fy} };`);
      return { x: f.x + r.x, y: f.y + r.y };
    };
    const topPoint = (sel) => top(`const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
    const move = (p) => send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y }, page);
    const click = async (p) => {
      await move(p);
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", clickCount: 1 }, page);
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", clickCount: 1 }, page);
    };
    const key = async (k) => {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: k === "Escape" ? 27 : 0 }, page);
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: k === "Escape" ? 27 : 0 }, page);
    };
    // The top page's copy of the frame's chrome.
    const MIRROR = `const host = document.getElementById("pnt-mirror"); const sr = host && chrome.dom.openOrClosedShadowRoot(host);`;
    const mirrorRect = (sel) => topExt(`${MIRROR} const el = sr && sr.querySelector(${JSON.stringify(sel)}); if (!el) return null; const cs = getComputedStyle(el); if (cs.display === "none" || cs.visibility === "hidden") return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top, left: r.left, right: r.right, bottom: r.bottom, text: el.textContent };`);

    // Switch Point Mode on the way the toolbar icon does.
    await send("Runtime.evaluate", {
      expression: `chrome.tabs.query({}).then(async (ts) => { const t = ts.find((t) => (t.url || "").includes("top.html")); if (!t) return "no tab: " + JSON.stringify({ ts: ts.map((x) => [x.id, x.url, x.pendingUrl, x.title, x.active]), perms: await chrome.permissions.getAll() }); await togglePoint(t); return "ok"; })`,
      awaitPromise: true,
      returnByValue: true,
    }, sw);

    await check("Point Mode reaches the cross-origin frame", async () => {
      await waitFor(() => inner(`return document.documentElement.classList.contains("pnt-point-active")`), "the frame to switch on");
      await waitFor(() => inner(`return document.documentElement.classList.contains("pnt-mirrored")`), "the frame to hear from its parent");
    });

    await check("1 · hovering inside the frame needs no extra step", async () => {
      await move(await topPoint("header .title"));
      await sleep(150);
      await move(await innerPoint("button.row strong"));
      const label = await waitFor(() => mirrorRect("#pnt-label"), "the frame's card on the top page");
      assert(/strong/.test(label.text), "the card names " + JSON.stringify(label.text.slice(0, 60)));
      const topIdle = await top(`const l = document.getElementById("pnt-label"); return !l || l.style.display === "none" || l.classList.contains("pnt-idle");`);
      assert(topIdle, "the top page still shows its own hover card");
    });

    await check("1 · and back out again", async () => {
      await move(await topPoint("#share"));
      await waitFor(() => top(`const l = document.getElementById("pnt-label"); return l && !l.classList.contains("pnt-idle") && /button/.test(l.textContent);`), "the top page's card on Share");
      await waitFor(async () => !(await mirrorRect("#pnt-label")), "the frame's card to go quiet");
    });

    await check("8 · the chrome of a selection at the frame's top edge is not cut", async () => {
      await click(await innerPoint("nav.city-nav a"));
      const bar = await waitFor(() => mirrorRect("#pnt-toolbar"), "the frame's toolbar on the top page");
      const f = await frameBox();
      const label = await mirrorRect("#pnt-label");
      // Drawn on the top page, so the cluster may sit over the header above the
      // frame — it is never squeezed inside it.
      assert(bar.top >= 0 && bar.bottom <= 800, "toolbar off the tab: " + JSON.stringify(bar));
      assert(label && (label.top < f.y || bar.top < f.y || bar.bottom > f.y), "chrome placed: " + JSON.stringify({ bar, label, f }));
      const innerToolbarHidden = await inner(`const t = document.getElementById("pnt-toolbar"); return t && getComputedStyle(t).visibility === "hidden";`);
      assert(innerToolbarHidden, "the frame shows its own toolbar too");
    });

    await check("9 · the card names the way down, and a crumb selects", async () => {
      await key("Escape"); // let go of the link first: its card sits over the row
      await sleep(200);
      await click(await innerPoint("button.row strong"));
      const crumb = await waitFor(() => mirrorRect("#pnt-label .pnt-crumb"), "the crumb");
      assert(crumb.text.includes(`127.0.0.1:${TOP_PORT}`), "no host: " + crumb.text);
      assert(crumb.text.includes(`iframe[title="Pocket City Atlas"]`), "no frame: " + crumb.text);
      assert(crumb.text.includes("button.row"), "no ancestors: " + crumb.text);
      await sleep(500); // the card glides into place, as it does on any page
      // Click the nearest ancestor crumb: the selection steps up to it.
      const b = await topExt(`${MIRROR} const bs = [...sr.querySelectorAll("#pnt-label .pnt-crumb button")]; const el = bs[bs.length - 1]; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: el.textContent };`);
      await click(b);
      await waitFor(async () => {
        const l = await mirrorRect("#pnt-label .pnt-label-head");
        return l && l.text.includes(b.text.split(/[.#]/)[0]) && !/strong/.test(l.text);
      }, "the selection to step up to " + b.text);
    });

    await check("10 · Copy Code from inside the frame names the <iframe>", async () => {
      await top(`await navigator.clipboard.writeText("before");`);
      const btn = await waitFor(() => mirrorRect('#pnt-toolbar button[data-action="copy"]'), "Copy Code");
      await click(btn);
      const text = await waitFor(async () => {
        const t = await top(`return await navigator.clipboard.readText();`);
        return t !== "before" ? t : null;
      }, "the clipboard");
      assert(/# frame: iframe\[title="Pocket City Atlas"\]/.test(text), "no frame line:\n" + text.slice(0, 300));
      assert(text.includes(`on http://127.0.0.1:${TOP_PORT}/top.html`), "no top page in the frame field");
    });

    await check("8 · a frame's screenshot is cropped right and its studio opens over the tab", async () => {
      await click(await innerPoint("#swatch"));
      const shot = await waitFor(() => mirrorRect('#pnt-toolbar button[data-action="shot"]'), "Screenshot");
      await click(shot);
      const name = await waitFor(() => top(`const h = document.getElementById("pnt-shot-studio"); const n = h && h.shadowRoot && h.shadowRoot.querySelector(".pnt-ss-name"); return n && n.textContent;`), "the studio on the top page", 10000);
      assert(name.includes(`iframe[title="Pocket City Atlas"]`) && name.includes("swatch"), "studio title: " + name);
      const innerStudio = await inner(`return Boolean(document.getElementById("pnt-shot-studio"));`);
      assert(!innerStudio, "a studio opened inside the frame too");
      // The clipboard holds the framed shot; its middle is the swatch's green.
      const px = await top(`
        const items = await navigator.clipboard.read();
        const item = items.find((i) => i.types.includes("image/png"));
        if (!item) return null;
        const bmp = await createImageBitmap(await item.getType("image/png"));
        const c = new OffscreenCanvas(bmp.width, bmp.height); const g = c.getContext("2d"); g.drawImage(bmp, 0, 0);
        const d = g.getImageData(Math.floor(bmp.width / 2), Math.floor(bmp.height / 2), 1, 1).data;
        return [d[0], d[1], d[2]];`);
      assert(px, "no image on the clipboard");
      assert(Math.abs(px[0] - 18) < 12 && Math.abs(px[1] - 171) < 12 && Math.abs(px[2] - 52) < 12, "the middle of the shot is " + px.join(",") + ", not the swatch");
      await key("Escape"); // closes the studio
      await waitFor(() => top(`return !document.getElementById("pnt-shot-studio");`), "the studio to close");
    });

    await check("9 · Select Parent climbs out of the frame onto its <iframe>", async () => {
      await click(await innerPoint("main"));
      for (let i = 0; i < 4; i++) {
        const onTop = await top(`const t = document.getElementById("pnt-toolbar"); return Boolean(t);`);
        if (onTop) break;
        const p = await waitFor(() => mirrorRect('#pnt-toolbar button[data-action="parent"]'), "Select Parent");
        await click(p);
        await sleep(300);
      }
      await waitFor(() => top(`const l = document.getElementById("pnt-label"); return l && /iframe/.test(l.textContent) && document.getElementById("pnt-toolbar");`), "the <iframe> selected on the top page");
      await waitFor(async () => !(await mirrorRect("#pnt-toolbar")), "the frame's toolbar to go");
    });

    await check("11 · a frame Pointee cannot enter is hatched and says so", async () => {
      await key("Escape"); // let go of the <iframe>
      await sleep(1600); // the frame's chance to answer
      await move(await topPoint("#share"));
      await sleep(100);
      await move(await topPoint("#locked"));
      await waitFor(() => top(`return document.getElementById("pnt-overlay-container").classList.contains("pnt-frame-locked") && /can't reach inside/.test(document.getElementById("pnt-label").textContent);`), "the locked frame's hatch and line");
      await click(await topPoint("#locked"));
      const editOff = await waitFor(() => top(`const b = document.querySelector('#pnt-toolbar button[data-action="edit"]'); return b && b.disabled;`), "Edit disabled");
      assert(editOff, "Edit is on for a locked frame");
    });

    await check("Escape twice switches every frame off", async () => {
      await key("Escape");
      await key("Escape");
      await waitFor(() => inner(`return !document.documentElement.classList.contains("pnt-point-active")`), "the frame to switch off");
      await waitFor(() => top(`return !document.getElementById("pnt-mirror")`), "the mirror to go");
    });
  } finally {
    browser.kill();
    for (const s of servers) s.close();
    await sleep(300);
    rmSync(PROFILE, RM_PROFILE);
  }

  for (const [r, name] of results) console.log(`${r === "ok" ? "ok  " : "FAIL"}  ${name}`);
  console.log(failures ? `\nframes: ${failures} FAILURE${failures > 1 ? "S" : ""}` : "\nframes: all checks passed");
  process.exitCode = failures ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
