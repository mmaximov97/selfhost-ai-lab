#!/usr/bin/env node
// Capture documentation screenshots (Grafana dashboard + the built-in /docs site)
// with a headless browser. Intended to be run via scripts/capture-screenshots.sh,
// which provisions Playwright + Chromium on demand (nothing added to package.json).
//
// Usage:
//   scripts/capture-screenshots.sh [grafana|docs|all]   (default: all)
//
// Environment overrides:
//   OUT_DIR          output directory               (default: docs/images)
//   GRAFANA_URL      Grafana base URL               (default: http://localhost:3000)
//   GRAFANA_USER     Grafana user                   (default: admin)
//   GRAFANA_PASS     Grafana password               (default: admin)
//   GRAFANA_DASHBOARD  dashboard title to capture   (default: "AI Lab Overview")
//   DOCS_URL         gateway /docs base URL         (default: http://localhost:8080/docs)
//
// Requires the relevant stack to be running, e.g.:
//   docker compose --profile observability up -d     # for Grafana
//   docker compose up -d gateway                      # for the /docs site
import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const OUT_DIR = process.env.OUT_DIR ?? "docs/images";
const GRAFANA_URL = (process.env.GRAFANA_URL ?? "http://localhost:3000").replace(/\/$/, "");
const GRAFANA_USER = process.env.GRAFANA_USER ?? "admin";
const GRAFANA_PASS = process.env.GRAFANA_PASS ?? "admin";
const GRAFANA_DASHBOARD = process.env.GRAFANA_DASHBOARD ?? "AI Lab Overview";
const DOCS_URL = (process.env.DOCS_URL ?? "http://localhost:8080/docs").replace(/\/$/, "");

const target = (process.argv[2] ?? "all").toLowerCase();

async function captureGrafana(browser) {
  // Grafana's UI needs a session cookie (basic auth only works for /api/*), so we
  // log in via POST /login on the context's request client — it shares the cookie
  // jar with pages in the same context.
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1015 }, deviceScaleFactor: 2 });
  try {
    const login = await ctx.request.post(`${GRAFANA_URL}/login`, {
      data: { user: GRAFANA_USER, password: GRAFANA_PASS },
      timeout: 60000,
    });
    if (!login.ok()) throw new Error(`login HTTP ${login.status()} (check GRAFANA_USER/GRAFANA_PASS)`);

    // Resolve the provisioned dashboard's URL (its uid is generated at provision time).
    const res = await ctx.request.get(
      `${GRAFANA_URL}/api/search?query=${encodeURIComponent(GRAFANA_DASHBOARD)}`,
      { timeout: 60000 },
    );
    if (!res.ok()) throw new Error(`search HTTP ${res.status()}`);
    const items = await res.json();
    const dash = items.find((i) => i.title === GRAFANA_DASHBOARD) ?? items[0];
    if (!dash) throw new Error(`dashboard "${GRAFANA_DASHBOARD}" not found`);

    const page = await ctx.newPage();
    const url = `${GRAFANA_URL}${dash.url}?kiosk&from=now-24h&to=now`;
    // Grafana auto-refreshes, so "networkidle" never settles; "commit" returns as
    // soon as navigation starts and we wait for the panels explicitly below.
    await page.goto(url, { waitUntil: "commit", timeout: 60000 });
    // Grafana renders panels lazily — wait for the panel grid + visualizations.
    await page.waitForSelector(".react-grid-item", { timeout: 30000 }).catch(() => {});
    await page.waitForFunction(
      () => document.querySelectorAll(".react-grid-item canvas, .react-grid-item svg").length > 0,
      { timeout: 30000 },
    ).catch(() => {});
    // Nudge a resize so the uPlot canvases actually paint, then let them settle.
    // NOTE: a fullPage screenshot re-triggers layout and captures blank panels,
    // so we use a viewport tall enough to hold the whole dashboard instead.
    await page.setViewportSize({ width: 1600, height: 1016 });
    await page.setViewportSize({ width: 1600, height: 1015 });
    await page.waitForTimeout(4000);
    const out = join(OUT_DIR, "grafana-overview.png");
    await page.screenshot({ path: out, fullPage: false });
    console.log(`✓ ${out}`);
    return true;
  } catch (err) {
    console.error(`✗ Grafana: ${err.message}`);
    console.error(`  Is the observability stack up? (docker compose --profile observability up -d)`);
    return false;
  } finally {
    await ctx.close();
  }
}

async function captureDocs(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  try {
    await page.goto(`${DOCS_URL}/index.html`, { waitUntil: "networkidle", timeout: 20000 });
    await page.screenshot({ path: join(OUT_DIR, "docs-guide.png"), fullPage: true });
    console.log(`✓ ${join(OUT_DIR, "docs-guide.png")}`);

    await page.goto(`${DOCS_URL}/reference.html`, { waitUntil: "networkidle", timeout: 20000 });
    await page.waitForTimeout(3000); // Scalar render
    await page.screenshot({ path: join(OUT_DIR, "api-reference.png"), fullPage: false });
    console.log(`✓ ${join(OUT_DIR, "api-reference.png")}`);
  } catch (err) {
    console.error(`✗ docs site: ${err.message}`);
    console.error(`  Is the gateway up and serving ${DOCS_URL}? (docker compose up -d gateway)`);
    await ctx.close();
    return false;
  }
  await ctx.close();
  return true;
}

await mkdir(OUT_DIR, { recursive: true });
const browser = await chromium.launch();
let ok = true;
try {
  if (target === "grafana" || target === "all") ok = (await captureGrafana(browser)) && ok;
  if (target === "docs" || target === "all") ok = (await captureDocs(browser)) && ok;
} finally {
  await browser.close();
}
process.exit(ok ? 0 : 1);
