import tailwindStyles from "./tailwind.generated.css";
import { ensureAdminSchema, handleAdminRequest, isAdmin, bannerImageResponse, publicBanners } from "./admin.js";
import { renderAdminPage } from "./admin-ui.js";
import { ensurePngSchema, parsePng, prepareReportPng, preparePreviewPng, pngImageResponse, previewImageResponse } from "./png.js";
import { homeSeo, resultSeo, resultSummary, renderSeoHead, seoRobots, robotsResponse, sitemapResponse, sitemapIndexResponse, SITEMAP_PAGE_SIZE, SITEMAP_RESULTS_QUERY } from "./seo.js";
import homePreviewData from "./preview.generated.js";
import { scoreHelpStyles, renderScoreHelp } from "./score-help.js";
import reportArchiveSource from "./report-archive.js";
import reportRasterSource from "./report-raster.js";
import { ASN_PAGE_SIZE, parseAsn, readAsnSummary, listAsnReports, asnApiResponse } from "./asn.js";

const htmlCsp = "media-src 'self' https:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";
const headers = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-cache, max-age=0, must-revalidate",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": `default-src 'none'; img-src https: data:; ${htmlCsp}`,
};
const reportHeaders = {
  ...headers,
  "content-security-policy": `default-src 'none'; img-src 'self' https: data: blob:; connect-src 'self'; ${htmlCsp}`,
};

const escapeHtml = (value = "") => String(value)
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;")
  .replaceAll("'", "&#039;");

const clamp = (value) => Math.max(0, Math.min(100, Number.parseInt(value, 10) || 0));
const splitRows = (value = "") => value ? String(value).split("\n").filter(Boolean).map((line) => line.split("\x1f")) : [];
const present = (value) => value != null && !["", "—", "не раскрыт", "unknown"].includes(String(value).trim().toLowerCase());
const bytesHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

function randomHex(length = 32) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytesHex(bytes);
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message))));
}

async function serverSecret(env) {
  const existing = await env.DB.prepare("SELECT value FROM app_secrets WHERE name='attestation-v1'").first();
  if (existing?.value) return existing.value;
  const generated = randomHex(32);
  await env.DB.prepare("INSERT OR IGNORE INTO app_secrets(name,value,created_at) VALUES('attestation-v1',?,datetime('now'))").bind(generated).run();
  return (await env.DB.prepare("SELECT value FROM app_secrets WHERE name='attestation-v1'").first()).value;
}

async function ensureRuntimeSchema(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS result_terminal_reports (result_id TEXT PRIMARY KEY, content TEXT NOT NULL, FOREIGN KEY (result_id) REFERENCES results(id) ON DELETE CASCADE)").run();
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "0.0.0.0";
}

function publicOrigin(request, env) {
  return new URL(env.PUBLIC_ORIGIN || request.url).origin;
}

// The previous account forwards API requests with signed original-client data.
// Cross-account Worker subrequests replace Cloudflare's client IP header.
async function legacyClientContext(request, env) {
  const context = { ip: clientIp(request), cf: request.cf || {} };
  const timestamp = request.headers.get("x-servergrade-bridge-time");
  const metadata = request.headers.get("x-servergrade-bridge-client");
  const signature = request.headers.get("x-servergrade-bridge-signature");
  if (timestamp === null && metadata === null && signature === null) return { request, context };
  if (!/^\d{13}$/.test(timestamp || "") || Math.abs(Date.now() - Number(timestamp)) > 60_000 || !metadata || metadata.length > 4096 || !/^[a-f0-9]{64}$/.test(signature || "")) {
    return new Response("Invalid migration signature", { status: 403 });
  }

  const chunks = [];
  const bodyLimit = /^\/api\/results\/\d{8}\/assets$/.test(new URL(request.url).pathname) ? 9_000_000 : 1_500_000;
  let size = 0;
  const reader = request.body?.getReader();
  if (reader) {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > bodyLimit) {
        await reader.cancel();
        return new Response("Payload too large", { status: 413 });
      }
      chunks.push(value);
    }
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const secret = await env.DB.prepare("SELECT value FROM app_secrets WHERE name='attestation-v1'").first();
  if (!secret?.value) return new Response("Migration key unavailable", { status: 503 });
  const url = new URL(request.url);
  const digest = bytesHex(new Uint8Array(await crypto.subtle.digest("SHA-256", body)));
  const message = JSON.stringify(["servergrade-migration-v1", timestamp, request.method, url.pathname + url.search, metadata, digest]);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret.value), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signatureBytes = Uint8Array.from(signature.match(/../g), (byte) => Number.parseInt(byte, 16));
  if (!await crypto.subtle.verify("HMAC", key, signatureBytes, new TextEncoder().encode(message))) {
    return new Response("Invalid migration signature", { status: 403 });
  }
  try {
    const decoded = Uint8Array.from(atob(metadata), (character) => character.charCodeAt(0));
    const forwarded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded));
    if (typeof forwarded.ip !== "string" || !/^[0-9a-fA-F:.]{3,64}$/.test(forwarded.ip) || !forwarded.cf || typeof forwarded.cf !== "object" || Array.isArray(forwarded.cf)) {
      return new Response("Invalid migration client", { status: 403 });
    }
    return { request: new Request(request, { body }), context: forwarded };
  } catch {
    return new Response("Invalid migration client", { status: 403 });
  }
}

function numeric(value) {
  const match = String(value || "").replace(",", ".").match(/[0-9]+(?:\.[0-9]+)?/);
  return match ? Number(match[0]) : null;
}

function signalScore(label, value, state) {
  const key = String(label || "").toLowerCase();
  const raw = String(value || "").toLowerCase();
  let n = numeric(raw);
  if (key.includes("ping") || key.includes("lat avg") || key.includes("lat 95")) return n == null ? 70 : n <= 10 ? 100 : n <= 25 ? 92 : n <= 50 ? 80 : n <= 100 ? 62 : n <= 180 ? 42 : 20;
  if (key.includes("макс") || key.includes("mbps") || key.includes("скорост")) return n == null ? 70 : n >= 2000 ? 100 : n >= 1000 ? 95 : n >= 500 ? 86 : n >= 200 ? 72 : n >= 100 ? 60 : n >= 50 ? 45 : 25;
  if (key.includes("gb6 single")) return n == null ? 70 : n >= 2500 ? 100 : n >= 2000 ? 92 : n >= 1500 ? 82 : n >= 1000 ? 68 : n >= 600 ? 48 : 28;
  if (key.includes("gb6 multi")) return n == null ? 70 : n >= 10000 ? 100 : n >= 7000 ? 92 : n >= 4500 ? 82 : n >= 2500 ? 68 : n >= 1200 ? 48 : 28;
  if (key.includes("fio") || key.includes("i/o")) { if (n == null) return 70; if (raw.includes("gb/s")) n *= 1024; return n >= 1500 ? 100 : n >= 800 ? 92 : n >= 400 ? 82 : n >= 200 ? 68 : n >= 100 ? 52 : 30; }
  if (key.includes("events/s")) return n == null ? 70 : n >= 10000 ? 100 : n >= 5000 ? 90 : n >= 2500 ? 78 : n >= 1000 ? 62 : n >= 500 ? 45 : 25;
  if (key.includes("риск")) return /verylow|low/.test(raw) ? 100 : raw.includes("medium") ? 60 : raw.includes("high") ? 15 : 70;
  if (key.includes("dnsbl")) return n === 0 ? 100 : 20;
  return state === "ok" ? 100 : state === "pri" ? 85 : state === "warn" ? 55 : state === "bad" ? 10 : 72;
}

function calculateScores(statusBlob, metricsBlob, servicesBlob) {
  const statuses = new Map(splitRows(statusBlob).map(([fn, , status]) => [fn, status]));
  const metrics = splitRows(metricsBlob);
  const services = splitRows(servicesBlob);
  const groups = [
    ["run_ip_region", "run_censorcheck_geoblock", "run_censorcheck_dpi", "run_censorcheck_tlab"],
    ["run_iperf3_ru", "run_iperf3_tlab", "run_yabs", "run_bench_sh", "run_sysbench_cpu"],
    ["run_ip_check_place", "run_ip_quality"],
  ];
  const scoreTest = (fn) => {
    if (statuses.get(fn) !== "выполнен") return null;
    const signals = metrics.filter(([metricFn]) => metricFn === fn).map(([, label, value, state]) => signalScore(label, value, state));
    const serviceScores = services.filter(([serviceFn, kind, , , state]) => serviceFn === fn && kind !== "sep" && ["ok", "warn", "bad"].includes(state)).map(([, , , , state]) => state === "ok" ? 100 : state === "warn" ? 55 : 10);
    if (serviceScores.length) signals.push(Math.trunc(serviceScores.reduce((a, b) => a + b, 0) / serviceScores.length));
    return signals.length ? Math.trunc(signals.reduce((a, b) => a + b, 0) / signals.length) : 60;
  };
  const category = (members) => { const values = members.map(scoreTest).filter((v) => v != null); return values.length ? Math.trunc(values.reduce((a, b) => a + b, 0) / values.length) : 0; };
  const scores = groups.map(category);
  const weights = [30, 45, 25];
  let weighted = 0; let totalWeight = 0;
  scores.forEach((score, i) => { if (score > 0) { weighted += score * weights[i]; totalWeight += weights[i]; } });
  const total = totalWeight ? Math.trunc((weighted + totalWeight / 2) / totalWeight) : 0;
  const completed = [...statuses.values()].filter((status) => status === "выполнен").length;
  return { total, network: scores[0], performance: scores[1], quality: scores[2], coverage: Math.trunc(completed * 100 / 11), grade: russianGrade(total) };
}

function russianGrade(score) {
  const value = clamp(score);
  return value >= 85 ? "5 · отлично" : value >= 70 ? "4 · хорошо" : value >= 50 ? "3 · нормально" : "2 · слабо";
}

function item(label, value, className = "fact") {
  return present(value) ? `<div class="${className}"><span>${escapeHtml(label)}</span><b>${escapeHtml(value)}</b></div>` : "";
}

function icon(name) {
  const paths = {
    copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    github: '<path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3.3-.4 6.8-1.6 6.8-7A5.4 5.4 0 0 0 19.4 4 5 5 0 0 0 19.3.5S18.2.1 15 1.8a13.4 13.4 0 0 0-7 0C4.8.1 3.7.5 3.7.5A5 5 0 0 0 3.6 4a5.4 5.4 0 0 0-1.4 3.7c0 5.4 3.5 6.6 6.8 7A4.8 4.8 0 0 0 8 18v4"/><path d="M8 19c-3 .9-3-1.5-4-2"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    star: '<path d="m12 2.7 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3-4.6-4.5 6.3-.9z"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
    pin: '<path d="M12 17v5"/><path d="M9 7V4.5L8 3h8l-1 1.5V7l3 3v3H6v-3z"/>',
  };
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ""}</svg>`;
}

function countryCode(value = "") {
  const raw = String(value).replace(/[\u{1F1E6}-\u{1F1FF}]/gu, "").trim();
  if (/^[a-z]{2}$/i.test(raw)) return raw.toUpperCase();
  const names = { "нидерланды": "NL", netherlands: "NL", "германия": "DE", germany: "DE", "франция": "FR", france: "FR", "россия": "RU", russia: "RU", "сша": "US", usa: "US", "united states": "US", "великобритания": "GB", "united kingdom": "GB", "финляндия": "FI", finland: "FI", "эстония": "EE", estonia: "EE", "польша": "PL", poland: "PL", "швеция": "SE", sweden: "SE", "норвегия": "NO", norway: "NO", "латвия": "LV", latvia: "LV", "литва": "LT", lithuania: "LT" };
  const normalized = raw.toLowerCase();
  return names[normalized] || Object.entries(names).find(([name]) => normalized.includes(name))?.[1] || "";
}

function appleFlag(country) {
  const code = countryCode(country);
  if (!code) return "";
  const unified = [...code].map((letter) => (0x1f1e6 + letter.charCodeAt(0) - 65).toString(16)).join("-");
  return `<img class="flag" src="https://cdn.jsdelivr.net/npm/emoji-datasource-apple@16.0.0/img/apple/64/${unified}.png" alt="${escapeHtml(code)}" width="24" height="24">`;
}

const countryLabel = (country) => String(country).replace(/[\u{1F1E6}-\u{1F1FF}]/gu, "").trim();

const ISO_COUNTRIES = new Set("AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW".split(" "));

function textWithFlags(value = "") {
  return String(value).split(/\b([A-Z]{2})\b(?!\/)/g).map((part) => ISO_COUNTRIES.has(part)
    ? `<span class="country-inline">${appleFlag(part)}<span>${escapeHtml(part)}</span></span>`
    : escapeHtml(part)).join("");
}

function location(country, city) {
  return `<span class="location">${appleFlag(country)}<span>${escapeHtml(countryLabel(country))}${present(city) ? ` · ${escapeHtml(city)}` : ""}</span></span>`;
}

function localizedSpan(ru, en) {
  return `<span data-i18n-ru="${escapeHtml(ru)}" data-i18n-en="${escapeHtml(en)}">${escapeHtml(ru)}</span>`;
}

function renderDetailedResults(r) {
  const statuses = new Map(splitRows(r.test_statuses).map(([fn, name, status]) => [fn, { name, status }]));
  const metrics = splitRows(r.metrics);
  const services = splitRows(r.services);
  if (!statuses.size && !metrics.length && !services.length) return `<aside class="details-missing"><strong>Старый формат результата</strong>В этом прогоне сохранилась только краткая сводка. Новый запуск добавит характеристики, метрики и изображения отчёта.</aside>`;
  let opened = false;
  const groups = [...statuses].map(([fn, meta]) => {
    const items = metrics.filter(([metricFn]) => metricFn === fn);
    const checks = services.filter(([serviceFn, kind]) => serviceFn === fn && kind !== "sep");
    if (!items.length && !checks.length && meta.status === "не запускался") return "";
    const metricsHtml = items.map(([, label, value, state]) => `<div class="detail-item"><span>${textWithFlags(label)}</span><b>${textWithFlags(value)}</b>${state ? `<i class="state ${escapeHtml(state)}">${escapeHtml(state)}</i>` : ""}</div>`).join("");
    const servicesHtml = checks.map(([, , name, , state, value]) => `<div class="service-item"><span class="dot ${escapeHtml(state)}"></span><span>${textWithFlags(name)}</span><b>${textWithFlags(value)}</b></div>`).join("");
    const hasData = Boolean(metricsHtml || servicesHtml);
    const open = hasData && !opened;
    if (open) opened = true;
    const status = ({ выполнен: "Completed", ошибка: "Failed", пропущен: "Skipped" })[meta.status];
    const statusText = status ? localizedSpan(meta.status, status) : escapeHtml(meta.status);
    const name = escapeHtml(meta.name);
    if (!hasData) {
      return `<article class="test-group test-group-empty"><header><h3>${name}</h3><span class="run-status">${statusText}</span></header><p>${localizedSpan("Для этого теста сохранился только статус.", "Only the status was saved for this test.")}</p></article>`;
    }
    return `<details class="test-group"${open ? " open" : ""}><summary><span class="test-group-title">${name}</span><span class="run-status">${statusText}</span><svg class="detail-chevron" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary>${metricsHtml ? `<div class="detail-grid">${metricsHtml}</div>` : ""}${servicesHtml ? `<div class="services-grid">${servicesHtml}</div>` : ""}</details>`;
  }).join("");
  return `<section class="details-section"><div class="section-head"><span>Полные результаты</span><b>${metrics.length} метрик · ${services.filter(([, kind]) => kind !== "sep").length} проверок</b></div>${groups || `<p class="report-empty">${localizedSpan("Подробные данные для этого запуска не сохранены.", "Detailed data was not saved for this run.")}</p>`}</section>`;
}

function renderTerminalReport(r) {
  const raw = present(r.terminal_report) ? r.terminal_report : "";
  if (raw.replace(/^===== [^\n]* =====\r?$/gm, "").trim()) {
    return `<pre class="terminal-report" tabindex="0">${escapeHtml(raw)}</pre>`;
  }
  const metrics = splitRows(r.metrics);
  const services = splitRows(r.services).filter(([, kind]) => kind !== "sep");
  if (!metrics.length && !services.length) {
    return `<div class="report-empty">${localizedSpan("Вывод тестов не сохранился. Вкладка «Полные результаты» показывает данные этого запуска.", "Test output was not saved. The Full results tab shows the data available for this run.")}</div>`;
  }
  const names = new Map(splitRows(r.test_statuses).map(([id, name]) => [id, name]));
  const sections = new Map();
  const append = (id, line) => {
    if (!sections.has(id)) sections.set(id, []);
    sections.get(id).push(line);
  };
  for (const [id, label, value] of metrics) append(id, `${label}: ${value}`);
  for (const [id, , name, , , value] of services) append(id, `${name}: ${value}`);
  const saved = [...sections].map(([id, lines]) => `===== ${names.get(id) || id} =====\n${lines.join("\n")}`).join("\n\n");
  return `<p class="terminal-note">${localizedSpan("Исходный вывод не сохранился. Ниже — сохранённые метрики и проверки.", "The original output was not saved. These are the recorded metrics and checks.")}</p><pre class="terminal-report" tabindex="0">${escapeHtml(saved)}</pre>`;
}

function resultId() {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String(10_000_000 + (bytes[0] % 90_000_000));
}

function fullI18nScript() {
  return responsiveLaunchGuideStyles() + mobileLaunchGuideStyles() + responsiveStabilityStyles() + starCountScript() + fullI18nRuntimeScript() + adminEntryScript();
}

function adminEntryScript() {
  return `<style>
    .pin-mark{display:inline-flex;align-items:center;margin-left:6px;color:var(--accent)}
    .pin-mark .icon{width:13px;height:13px}
    .ad-banners{display:grid;gap:12px;margin:0 0 28px;width:100%;min-width:0}
    .ad-banner{display:block;overflow:hidden;border:1px solid var(--line);border-radius:18px;background:var(--surface);transition:opacity .18s ease}
    .ad-banner:hover{opacity:.88}
    .ad-banner img,.ad-banner video{display:block;width:100%;height:auto;max-width:100%;aspect-ratio:auto 1348 / 150}
    .brand-name{display:inline-flex;align-items:baseline;gap:6px;min-width:0;white-space:nowrap}
    .brand-version{display:inline-block;flex:0 0 auto;transform:translateY(3px);padding:1px 5px;border:1px solid #303633;border-radius:999px;background:#171c19;color:#929a93;font:600 10px/1.4 Manrope,sans-serif;letter-spacing:0}
    .result-summary{max-width:70ch;margin:12px 0 0;color:var(--muted);font-size:14px;line-height:1.65;overflow-wrap:anywhere}
    .report-card{min-width:0}.report-downloads{display:flex;align-items:center;gap:8px;margin-top:9px;flex-wrap:wrap}
    body:has(.view-switcher) .report-gallery .report-downloads :is(a,button){display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:5px 12px;border:1px solid var(--line);border-radius:999px;background:var(--surface);color:var(--muted);font-size:11px;font-weight:650;text-decoration:none;transform:none;isolation:auto}
    .report-downloads .icon{width:13px;height:13px}
    .report-downloads button{font-family:inherit;cursor:pointer}.report-downloads button:disabled{cursor:progress;opacity:.55}
    .report-download-status{flex:1 1 180px;color:var(--quiet);font-size:11px;line-height:1.45}.report-download-status:empty{display:none}
    .report-image-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}
    .report-image-heading .section-head{display:flex;align-items:baseline;gap:10px;margin:0}
    .report-zip{min-height:36px!important;cursor:pointer}.report-zip:disabled{opacity:.55;cursor:progress}
    .report-export-help,.report-zip-status{margin:0 0 12px;color:var(--muted);font-size:12px}.report-zip-status:empty{display:none}
    body:has(.view-switcher) .report-section .report-gallery{grid-template-columns:repeat(4,minmax(0,1fr));align-items:start;gap:12px}
    body:has(.view-switcher) .report-section .report-image{min-height:0}
    body:has(.view-switcher) .report-section .report-image img{aspect-ratio:4/3;object-fit:contain;background:#101211}
    .launch-guide a.launch-automation{display:inline-flex;align-items:center;gap:6px;min-height:34px;margin-top:8px;color:var(--muted);font-size:12px}
    .launch-automation .icon{width:13px;height:13px}
    @media(max-width:980px){body:has(.view-switcher) .report-section .report-gallery{grid-template-columns:repeat(2,minmax(0,1fr))}}
    @media(max-width:420px){body:has(.view-switcher) .report-section .report-gallery{grid-template-columns:minmax(0,1fr)}}
    @media(max-width:760px){.brand-name{gap:4px}.brand-version{padding:1px 4px;font-size:9px;transform:translateY(2px)}.result-summary{font-size:12px}}
    @media(max-width:560px){.nav:has(.admin-entry) .github-stars:not(.admin-entry){display:none!important}}
  </style><script>
    (() => {
      let count = 0;
      let lastClick = 0;
      document.addEventListener("click", event => {
        if (!event.target.closest(".language-switch")) {
          count = 0;
          return;
        }
        const now = Date.now();
        count = now - lastClick < 2000 ? count + 1 : 1;
        lastClick = now;
        if (count < 5 || document.querySelector(".admin-entry")) return;
        const entry = document.createElement("a");
        entry.href = "/admin";
        entry.className = "github-stars admin-entry";
        entry.textContent = "Admin";
        document.querySelector(".nav-actions").append(entry);
      });
    })();
  </script>`;
}

function starCountScript() {
  return `<script>(()=>{const button=document.querySelector('.github-stars');if(!button)return;const render=count=>{count=Number(count);if(!Number.isFinite(count))return;let badge=button.querySelector('.star-count');if(!badge){badge=document.createElement('span');badge.className='star-count';button.append(badge)}badge.textContent=new Intl.NumberFormat(document.documentElement.lang==='ru'?'ru-RU':'en-US',{notation:'compact'}).format(count);button.setAttribute('aria-label','Поставить Star репозиторию ServerGrade · '+count)};render(${JSON.stringify(shellStarCount)});fetch('https://api.github.com/repos/kapybarovv/servergrade',{headers:{Accept:'application/vnd.github+json'}}).then(response=>response.ok?response.json():Promise.reject()).then(data=>render(data.stargazers_count)).catch(()=>{})})();</script>`;
}

function responsiveStabilityStyles() {
  return `<style>
  html,body{width:100%;max-width:100%;overflow-x:hidden!important;overscroll-behavior-x:none}img,svg{max-width:100%}.wrap,.nav,.home-main,.home-hero,.results,.results-toolbar,.table-tools,.table-shell,.result-heading,.score,.panel,.facts,.system-grid,.attestation,.details-section,.test-group,.result-view,.report-section,.report-gallery{min-width:0}.nav-actions{display:flex;align-items:center;gap:10px;min-width:0;flex:0 0 auto}.github-stars{border-radius:999px!important;white-space:nowrap}.github-stars .star-count{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:22px;margin-left:1px;padding:0 7px;border-radius:999px;background:rgba(255,255,255,.08);color:var(--text);font-size:11px;font-weight:750}.home-hero{overflow:hidden!important;contain:paint}.table-shell{max-width:100%;overscroll-behavior-x:contain;-webkit-overflow-scrolling:touch}.terminal-report{max-width:100%}.launch-guide-panel,.launch-terminal,.launch-command-line,.launch-command{min-width:0}.launch-command{overflow-wrap:anywhere;word-break:break-word}.lightbox-image{user-select:none;-webkit-user-drag:none;touch-action:none}
  @media(max-width:900px){.wrap{width:calc(100% - 28px)}.nav-links{display:none!important}.github-stars>span:not(.star-count){display:none!important}.home-hero{grid-template-columns:minmax(0,1fr)!important}.planet-wrap{display:none!important}.home-hero .stats{grid-column:1!important}.results-toolbar{align-items:stretch!important;flex-direction:column!important}.table-tools{justify-content:flex-start!important}.search-box{width:100%!important;min-width:0!important}.filter-pills{max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none}.filter-pills::-webkit-scrollbar{display:none}.result-heading{align-items:flex-start!important;flex-direction:column!important}.compact-score .metrics{grid-template-columns:repeat(2,minmax(0,1fr))!important}.facts,.system-grid,.attestation{grid-template-columns:repeat(2,minmax(0,1fr))!important}.detail-grid,.services-grid{grid-template-columns:repeat(2,minmax(0,1fr))!important}.report-gallery{grid-template-columns:1fr!important}}
  @media(max-width:760px){.wrap{width:calc(100% - 24px)!important}.nav{height:64px!important;gap:10px}.brand-lockup{gap:8px!important;min-width:0}.brand-mark{width:20px!important;height:23px!important;flex:0 0 20px}.brand{font-size:14px!important}.language-switch{flex:0 0 auto!important}.github-stars{min-height:34px!important;padding:0 8px!important;gap:5px!important;font-size:11px!important}.github-stars .icon{width:14px!important}.github-stars .star-count{min-width:20px;height:20px;padding:0 6px}.home-main{padding:30px 0 46px!important}.home-main .home-hero{display:flex!important;min-height:0!important;padding:46px 0 44px!important;flex-direction:column!important;align-items:flex-start!important;overflow:visible!important}.home-main .home-hero .hero-copy{width:100%!important}.home-main .home-hero h1{max-width:100%!important;font-size:clamp(42px,13vw,56px)!important;line-height:1!important}.home-main .home-hero p{max-width:610px!important;margin-top:18px!important;font-size:14px!important;line-height:1.6!important}.home-main .home-hero .actions{display:flex!important;width:100%!important;margin-top:26px!important;flex-direction:column!important}.home-main .home-hero .button{width:100%!important;min-height:46px!important}.home-main .home-hero .stats{display:grid!important;width:100%!important;margin-top:40px!important;grid-template-columns:repeat(3,minmax(0,1fr))!important}.home-main .home-hero .stat{display:grid!important;min-height:74px!important;padding:10px 8px!important;align-content:center!important;grid-template-rows:26px auto!important;text-align:center!important;border-left:1px solid #273034!important}.home-main .home-hero .stat:first-child{border-left:0!important}.home-main .home-hero .stat strong{display:flex!important;align-items:center!important;justify-content:center!important;font-size:18px!important;line-height:1!important}.home-main .home-hero .stat span{display:block!important;min-height:30px!important;margin-top:7px!important;font-size:10px!important;line-height:15px!important;white-space:normal!important}.live-dot{flex:0 0 auto!important;margin:0 7px 0 0!important}.results{margin-top:0!important}.results-toolbar{gap:14px!important;margin-bottom:14px!important}.results-toolbar .section-head{margin:0!important}.table-tools{display:flex!important;gap:10px!important;flex-direction:column!important}.search-box{height:44px!important}.filter-pills{display:flex!important;width:100%!important;padding-bottom:2px!important}.filter-pill{flex:0 0 auto!important;min-height:38px!important}.table-shell{overflow-x:auto!important;border-radius:16px!important}table{min-width:720px!important}.result-link{min-height:60px!important}.result-heading h1{max-width:100%!important;font-size:clamp(34px,10vw,48px)!important;overflow-wrap:anywhere}.result-location{align-items:flex-start!important}.score-badge strong{font-size:54px!important}.panel{padding:20px!important}.compact-score .metric{padding:18px!important}.section-head{align-items:flex-start!important;flex-direction:column!important;gap:5px!important}.section-head span{font-size:24px!important}.test-group>summary{gap:12px!important;padding:16px!important}.run-status{text-align:right!important}.detail-item,.system-item,.fact{min-width:0!important;overflow-wrap:anywhere}.view-switcher{position:fixed!important;z-index:80!important;right:10px!important;bottom:max(10px,env(safe-area-inset-bottom))!important;left:10px!important;top:auto!important;display:grid!important;width:auto!important;max-width:none!important;margin:0!important;padding:5px!important;overflow:visible!important;grid-template-columns:repeat(3,minmax(0,1fr))!important;box-shadow:0 10px 35px rgba(0,0,0,.45)}.view-tab{min-width:0!important;padding:10px 6px!important;overflow:hidden!important;font-size:10px!important;text-overflow:ellipsis!important;white-space:nowrap!important}body:has(.view-switcher){padding-bottom:76px!important}.terminal-report{font-size:11px!important;white-space:pre-wrap!important;overflow-wrap:anywhere!important}.report-empty{padding:28px 18px!important}.lightbox{padding:8px!important}.lightbox-stage{width:100%!important;height:calc(100dvh - 16px)!important;max-width:none!important;max-height:none!important;border-radius:18px!important}.lightbox-image{max-width:100%!important;max-height:calc(100dvh - 132px)!important}.lightbox-tools{right:50%!important;bottom:max(14px,env(safe-area-inset-bottom))!important;left:auto!important;transform:translateX(50%)!important}.lightbox-caption{right:70px!important;bottom:68px!important;left:70px!important;overflow:hidden!important;text-align:center!important;text-overflow:ellipsis!important;white-space:nowrap!important}.lightbox-prev,.lightbox-next{top:50%!important;bottom:auto!important;transform:translateY(-50%)!important}.lightbox-prev{left:10px!important}.lightbox-next{right:10px!important}.launch-guide{position:fixed!important;z-index:9999!important;inset:0!important;display:flex!important;padding:max(10px,env(safe-area-inset-top)) 8px max(10px,env(safe-area-inset-bottom))!important;overflow-x:hidden!important;overflow-y:auto!important;align-items:flex-start!important;justify-content:center!important}.launch-guide[hidden]{display:none!important}.launch-guide-panel{width:min(100%,560px)!important;max-width:100%!important;max-height:none!important;margin:auto!important;padding:20px 14px calc(14px + env(safe-area-inset-bottom))!important;overflow:visible!important;border-radius:20px!important;transform:translateY(10px)!important}.launch-guide[data-state="open"] .launch-guide-panel{transform:none!important}.launch-guide h2{max-width:100%!important;padding-right:42px!important;font-size:19px!important;line-height:1.23!important;overflow-wrap:anywhere}.launch-guide p{font-size:12px!important;line-height:1.48!important}.launch-command-line{display:grid!important;width:100%!important;grid-template-columns:auto minmax(0,1fr)!important;overflow:hidden!important}.launch-command{display:block!important;width:100%!important;max-width:100%!important;overflow:visible!important;white-space:normal!important;clip-path:none!important;animation:none!important;overflow-wrap:anywhere!important;word-break:break-all!important}.launch-pointer,.launch-caret{display:none!important}.launch-guide-copy{width:100%!important}}
  @media(max-width:480px){.wrap{width:calc(100% - 20px)!important}.nav-actions{gap:6px!important}.language-switch{padding:2px!important}.language-option{min-width:28px!important;padding:0 6px!important}.github-stars{padding:0 7px!important}.home-main .home-hero{padding:38px 0 38px!important}.home-main .home-hero h1{font-size:clamp(38px,13vw,50px)!important}.home-main .home-hero .stats{margin-top:34px!important}.compact-score .metrics,.facts,.system-grid,.attestation,.detail-grid,.services-grid{grid-template-columns:1fr!important}.score-badge strong{font-size:48px!important}.launch-guide-panel{padding:18px 12px calc(12px + env(safe-area-inset-bottom))!important}.launch-guide h2{font-size:17px!important}.launch-terminal-bar{height:30px!important}.launch-command-line{padding:11px!important;font-size:10px!important}.lightbox-control{width:40px!important;height:40px!important}}
  @media(max-width:360px){.brand{font-size:13px!important}.language-option{min-width:25px!important;font-size:10px!important}.home-main .home-hero h1{font-size:38px!important}.home-main .home-hero .stat{padding-inline:4px!important}.home-main .home-hero .stat span{font-size:9px!important}.view-tab{font-size:9px!important}}
  @media(max-width:760px){.view-switcher{transform:none!important}}
  html,body{overflow-x:clip!important;overflow-y:visible!important}.home-hero{overflow:visible!important;contain:none!important}.home-hero:before,.home-hero:after{left:50%!important;right:auto!important;width:100vw!important;max-width:none!important;transform:translate3d(calc(-50% + var(--ray-pointer-x,0px)),var(--ray-pointer-y,0px),0)!important}.nav{position:sticky!important;z-index:70!important;top:0!important;isolation:isolate}.nav:before{z-index:-1!important;height:124px!important;background:linear-gradient(180deg,rgba(9,13,15,.94) 0%,rgba(9,13,15,.72) 38%,rgba(9,13,15,.28) 70%,rgba(9,13,15,0) 100%)!important;backdrop-filter:blur(14px)!important;-webkit-backdrop-filter:blur(14px)!important;-webkit-mask-image:linear-gradient(180deg,#000 0%,rgba(0,0,0,.9) 42%,rgba(0,0,0,.38) 76%,transparent 100%)!important;mask-image:linear-gradient(180deg,#000 0%,rgba(0,0,0,.9) 42%,rgba(0,0,0,.38) 76%,transparent 100%)!important}
  @media(min-width:901px){.nav-links{position:absolute!important;left:50%!important;transform:translateX(-50%)!important}}
  .home-hero:before{background-image:conic-gradient(from 208deg at 50% 4%,transparent 0deg,transparent 9deg,rgba(57,228,146,.09) 10deg,rgba(57,228,146,.09) 13deg,transparent 14deg,transparent 21deg,rgba(57,228,146,.16) 22deg,rgba(57,228,146,.16) 25deg,transparent 26deg,transparent 35deg,rgba(57,228,146,.08) 36deg,rgba(57,228,146,.08) 39deg,transparent 40deg,transparent 360deg),radial-gradient(circle at 50% 8%,rgba(57,228,146,.16),transparent 38%)!important}.home-hero:after{background-image:conic-gradient(from 216deg at 50% 4%,transparent 0deg,transparent 13deg,rgba(55,184,170,.07) 14deg,rgba(55,184,170,.07) 17deg,transparent 18deg,transparent 29deg,rgba(75,231,174,.1) 30deg,rgba(75,231,174,.1) 33deg,transparent 34deg,transparent 360deg)!important}
  </style>`;
}

function responsiveLaunchGuideStyles() {
  return `<style>.launch-guide-kicker{display:none!important}.launch-guide-panel{min-width:0;max-width:calc(100vw - 24px);max-height:calc(100dvh - 24px);overflow:auto;overscroll-behavior:contain}.launch-terminal,.launch-command-line,.launch-command{min-width:0}@media(max-width:560px){.launch-guide{place-items:end center!important;padding:max(8px,env(safe-area-inset-top)) 8px max(8px,env(safe-area-inset-bottom))!important}.launch-guide-panel{width:100%!important;max-width:none!important;max-height:calc(100dvh - 16px)!important;padding:22px 16px calc(16px + env(safe-area-inset-bottom))!important;border-radius:22px!important;transform:translateY(24px)!important}.launch-guide[data-state="open"] .launch-guide-panel{transform:translateY(0)!important}.launch-guide-close{right:12px!important;top:12px!important}.launch-guide h2{padding-right:44px!important;font-size:19px!important;line-height:1.25!important}.launch-guide p{margin:8px 0 16px!important;font-size:13px!important;line-height:1.5!important}.launch-terminal{border-radius:13px!important}.launch-terminal-bar{height:34px!important;padding:0 12px!important}.launch-command-line{display:grid!important;grid-template-columns:auto minmax(0,1fr)!important;min-height:72px!important;padding:14px!important;overflow:hidden!important;font-size:11px!important;line-height:1.55!important}.launch-command{max-width:100%!important;overflow-wrap:anywhere!important;word-break:break-word!important;white-space:normal!important}.launch-caret,.launch-pointer{display:none!important}.launch-guide-actions{margin-top:14px!important}.launch-guide-note{display:none!important}.launch-guide-copy{width:100%!important;min-height:44px!important}}@media(max-width:560px) and (max-height:620px){.launch-guide-panel{padding-top:18px!important}.launch-guide p{margin-bottom:12px!important}.launch-command-line{min-height:58px!important}.launch-guide-actions{margin-top:10px!important}}</style>`;
}

function mobileLaunchGuideStyles() {
  return `<style>@media(max-width:560px){body:has(.launch-guide[data-state="open"]){overflow:hidden!important}.launch-guide{position:fixed!important;z-index:9999!important;inset:0!important;display:block!important;overflow-x:hidden!important;overflow-y:auto!important;overscroll-behavior:contain!important;touch-action:pan-y!important;padding:max(10px,env(safe-area-inset-top)) 8px max(18px,env(safe-area-inset-bottom))!important}.launch-guide[hidden]{display:none!important}.launch-guide-panel{width:100%!important;max-width:none!important;max-height:none!important;min-height:0!important;margin:0 auto!important;padding:18px 14px calc(14px + env(safe-area-inset-bottom))!important;overflow:visible!important;border-radius:20px!important;transform:translateY(12px)!important}.launch-guide[data-state="open"] .launch-guide-panel{transform:translateY(0)!important}.launch-guide h2{padding-right:42px!important;font-size:18px!important;line-height:1.22!important}.launch-guide p{margin:7px 0 13px!important;font-size:12px!important;line-height:1.42!important}.launch-terminal-bar{height:32px!important}.launch-command-line{display:grid!important;grid-template-columns:auto minmax(0,1fr)!important;min-height:0!important;padding:12px!important;overflow:visible!important;font-size:10px!important;line-height:1.48!important}.launch-guide.is-demonstrating .launch-command{animation:none!important;clip-path:none!important}.launch-command{display:block!important;width:100%!important;max-width:100%!important;overflow:visible!important;overflow-wrap:anywhere!important;word-break:break-all!important;white-space:normal!important;clip-path:none!important}.launch-prompt{align-self:start!important}.launch-caret,.launch-pointer,.launch-guide-note{display:none!important}.launch-guide-actions{margin-top:10px!important}.launch-guide-copy{min-height:42px!important}}</style>`;
}

function fullI18nRuntimeScript() {
  return `<script>(()=>{const en={"Бенчмарки":"Benchmarks","О проекте":"About","Поставить Star":"Star repository","Запустить замер":"Run benchmark","Команда скопирована":"Command copied","Скопировать ещё раз":"Copy again","Команда уже находится в буфере обмена":"The command is already in your clipboard","Скопируйте команду и вставьте её в терминал вашего сервера":"Copy the command and paste it into your server terminal","Подключитесь к серверу по SSH, вставьте команду и нажмите Enter. Скрипт установит необходимые зависимости и запустит тест.":"Connect to the server over SSH, paste the command and press Enter. The runner will install the required dependencies and start the benchmark.","Независимые технические замеры VPS. Баллы считаются на сервере, подтверждённые запуски привязаны к исходному IP.":"Independent VPS benchmarks. Scores are calculated server-side and verified runs are bound to the source IP.","Всего замеров":"Total benchmarks","Сегодня":"Today","Проверяется сейчас":"Running now","Последние замеры":"Latest benchmarks","Все":"All","Верифицировано":"Verified","Не проверено":"Unverified","Проверяются":"Running","РЕЙТИНГ":"RATING","ПРОВЕРКА":"STATUS","ЛОКАЦИЯ / СЕРВЕР":"LOCATION / SERVER","ЯДРА":"CORES","ДИСК":"DISK","Пока нет опубликованных или выполняющихся тестов.":"No published or running benchmarks yet.","Ничего не найдено.":"Nothing found.","Запуск выполняется":"Benchmark in progress","ПРОВЕРЯЕТСЯ":"RUNNING","Все тесты":"All benchmarks","СЕТЬ":"NETWORK","ПРОИЗВОДИТЕЛЬНОСТЬ":"PERFORMANCE","КАЧЕСТВО IP":"IP QUALITY","ПОКРЫТИЕ":"COVERAGE","Ядра":"Cores","Диск":"Disk","Модель диска":"Disk model","Вендор":"Vendor","ASN / провайдер":"ASN / provider","ОС":"OS","Ядро / архитектура":"Kernel / architecture","Виртуализация":"Virtualization","Сетевой стек":"Network stack","СТАТУС":"STATUS","RTT ДО CLOUDFLARE":"RTT TO CLOUDFLARE","ВНЕШНИЕ PROBES":"EXTERNAL PROBES","ПОДПИСЬ":"SIGNATURE","Только edge attestation":"Edge attestation only","НЕ ПРОВЕРЕНО":"UNVERIFIED","ВЕРИФИЦИРОВАНО":"VERIFIED","Изображения":"Images","Полные результаты":"Full results","Терминал":"Terminal","Изображения отчёта":"Report images","Изображения для этого запуска не сохранены.":"No report images were saved for this run.","Терминальный отчёт появился в новых запусках и для этого результата недоступен.":"The terminal report is available for newer runs and is missing for this result.","Методика на GitHub":"Methodology on GitHub","Старый формат результата":"Legacy result format","В этом прогоне сохранилась только краткая сводка. Новый запуск добавит характеристики, метрики и изображения отчёта.":"Only a short summary was preserved for this run. A new benchmark will add system details, metrics and report images.","Результаты публикуют пользователи и проверяются после размещения. ServerGrade не гарантирует полноту или точность данных и не отвечает за решения, принятые на их основе. Если вы заметили некорректный или нарушающий правила материал, сообщите об этом через GitHub.":"Results are submitted by users and reviewed after publication. ServerGrade does not guarantee completeness or accuracy and is not responsible for decisions based on this data. Report incorrect or abusive content through GitHub.","Нидерланды":"Netherlands","Германия":"Germany","Россия":"Russia","Франция":"France","Польша":"Poland","США":"United States"};const originals=new WeakMap();const translateValue=value=>{let result=en[value]||value;result=result.replace(/^ТЕСТ /,"TEST ").replace(/ · открыть$/," · open").replace(/(\\d+) метрик · (\\d+) проверок/,"$1 metrics · $2 checks").replace(/(\\d+) страницы$/, "$1 pages").replace(/(\\d+) страница$/, "$1 page");return result};function applyFullLanguage(language){const english=language==="en",walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let node;while(node=walker.nextNode()){if(["SCRIPT","STYLE","PRE","CODE"].includes(node.parentElement?.tagName))continue;if(!originals.has(node))originals.set(node,node.nodeValue);const original=originals.get(node),trimmed=original.trim();if(!trimmed)continue;const translated=english?translateValue(trimmed):trimmed;node.nodeValue=original.replace(trimmed,translated)}document.querySelectorAll("[data-i18n-ru][data-i18n-en]").forEach(element=>element.textContent=english?element.dataset.i18nEn:element.dataset.i18nRu);const search=document.querySelector("[data-result-search]");if(search)search.placeholder=english?"Search by ID, country, CPU or provider…":"Поиск по ID, стране, CPU, хостингу…";document.querySelector("[data-result-search]")?.setAttribute("aria-label",english?"Search benchmarks":"Поиск по замерам");document.querySelector(".view-switcher")?.setAttribute("aria-label",english?"Report format":"Формат отчёта")}document.addEventListener("click",event=>{const option=event.target.closest("[data-language]");if(option)queueMicrotask(()=>applyFullLanguage(option.dataset.language))});document.addEventListener("DOMContentLoaded",()=>applyFullLanguage(localStorage.getItem("servergrade-language")||((navigator.language||"ru").startsWith("ru")?"ru":"en")))})();</script>`;
}

let shellStarCount = null;

function shell(title, body, stars = null, preloadImage = "", seo = null) {
  shellStarCount = stars;
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${renderSeoHead(seo || { ...homeSeo(), title: `${title} · ServerGrade` })}${preloadImage ? `<link rel="preload" as="image" href="${escapeHtml(preloadImage)}" fetchpriority="high">` : ""}<link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700&amp;family=Montserrat:wght@600;700&amp;display=swap" rel="stylesheet"><meta name="theme-color" content="#0d0f0e"><style>${tailwindStyles}
  :root{color-scheme:dark;--bg:#0d0f0e;--surface:#151816;--surface-2:#191d1a;--line:#29302b;--text:#f4f6f4;--muted:#929a93;--quiet:#626963;--accent:#78cf87;--accent-soft:#19271c;--warn:#e0bd70}
  *{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:var(--bg);color:var(--text);font-family:Manrope,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:15px;line-height:1.5;font-variant-numeric:tabular-nums}a{color:inherit}.wrap{width:min(1180px,calc(100% - 32px));margin:auto}.nav{height:66px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--line)}.brand{font-family:Montserrat,Manrope,sans-serif;font-weight:750;letter-spacing:-.04em}.muted{color:var(--muted)}main{padding:72px 0 96px;animation:enter .42s cubic-bezier(.22,1,.36,1) both}.eyebrow{font-size:11px;letter-spacing:.14em;color:var(--muted)}h1{max-width:760px;margin:12px 0 18px;font-family:Montserrat,Manrope,sans-serif;font-size:clamp(38px,7vw,72px);line-height:.98;letter-spacing:-.055em}.back{display:inline-flex;align-items:center;gap:8px;margin-bottom:28px;color:var(--muted);font-weight:650;text-decoration:none;transition:color .16s ease,transform .16s ease}.back:hover{color:var(--text);transform:translateX(-2px)}.warning{margin:36px 0 28px;padding:18px 20px;border:1px solid #5b4b2c;border-radius:14px;background:#201b12;color:#dac79c}.warning strong{display:block;color:#f3d88e;margin-bottom:3px}.score{display:grid;grid-template-columns:1.15fr 2fr;gap:1px;margin-top:28px;overflow:hidden;border:1px solid var(--line);border-radius:18px;background:var(--line)}.panel{background:var(--surface);padding:28px}.number{font-family:Montserrat,Manrope,sans-serif;font-size:76px;line-height:1;color:var(--accent);font-weight:750;letter-spacing:-.06em}.number small{font-size:20px;color:var(--muted);font-weight:500;letter-spacing:0}.metrics{display:grid;grid-template-columns:repeat(3,1fr);gap:24px}.metric span,.fact span{display:block;color:var(--quiet);font-size:10px;letter-spacing:.12em;margin-bottom:7px}.metric b{font-size:28px}.facts{display:grid;grid-template-columns:repeat(4,1fr);gap:1px;margin-top:16px;border:1px solid var(--line);border-radius:16px;overflow:hidden;background:var(--line)}.fact{padding:20px;background:var(--surface)}.fact b{font-weight:600}.actions{display:flex;gap:12px;margin-top:28px}.button{appearance:none;display:inline-flex;align-items:center;justify-content:center;min-height:46px;padding:0 20px;border:1px solid transparent;border-radius:999px;text-decoration:none;background:var(--accent);color:#10130f;font:700 14px Manrope,sans-serif;cursor:pointer;transition:transform .16s cubic-bezier(.22,1,.36,1),background .16s ease,border-color .16s ease}.button:hover{background:#91dfa0;transform:translateY(-1px)}.button:active{transform:translateY(0) scale(.98)}.button.secondary{background:transparent;border-color:var(--line);color:var(--text)}.button.secondary:hover{background:var(--surface);border-color:#465047}.button:focus-visible,.result-link:focus-visible,.back:focus-visible{outline:2px solid var(--accent);outline-offset:3px}.system-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:1px;margin-top:16px;border:1px solid var(--line);border-radius:16px;overflow:hidden;background:var(--line)}.system-item{padding:18px;background:var(--surface)}.system-item span{display:block;margin-bottom:6px;color:var(--quiet);font-size:10px;letter-spacing:.1em}.system-item b{font-size:13px}.details-missing{margin-top:24px;padding:22px;border:1px dashed #4d574f;border-radius:14px;color:var(--muted)}.details-missing strong{display:block;margin-bottom:4px;color:var(--text)}.details-section{margin-top:56px}.section-head{display:flex;align-items:end;justify-content:space-between;margin-bottom:16px}.section-head span{font-family:Montserrat,Manrope,sans-serif;font-size:28px;font-weight:750;letter-spacing:-.04em}.section-head b{color:var(--muted);font-size:12px}.test-group{margin-bottom:14px;overflow:hidden;border:1px solid var(--line);border-radius:16px;background:var(--surface);animation:enter .36s cubic-bezier(.22,1,.36,1) both}.test-group>header{display:flex;align-items:center;justify-content:space-between;padding:18px 20px;border-bottom:1px solid var(--line)}.test-group h3{margin:2px 0 0;font-size:16px}.test-kicker{color:var(--quiet);font-size:9px;letter-spacing:.14em}.run-status{color:var(--accent);font-size:12px}.detail-grid{display:grid;grid-template-columns:repeat(4,1fr)}.detail-item{position:relative;min-height:82px;padding:17px 20px;border-right:1px solid var(--line);border-bottom:1px solid var(--line)}.detail-item span{display:block;color:var(--quiet);font-size:10px;letter-spacing:.08em}.detail-item b{display:block;margin-top:7px;font-size:17px}.state{position:absolute;top:15px;right:14px;color:var(--quiet);font-size:9px;font-style:normal}.state.ok{color:var(--accent)}.state.warn,.state.bad{color:var(--warn)}.services-grid{display:grid;grid-template-columns:repeat(3,1fr);padding:10px}.service-item{display:grid;grid-template-columns:8px 1fr auto;gap:9px;align-items:center;padding:10px;border-radius:8px;transition:background .15s ease}.service-item:hover{background:var(--surface-2)}.service-item b{color:var(--muted);font-size:12px}.dot{width:7px;height:7px;border-radius:50%;background:var(--quiet)}.dot.ok{background:var(--accent)}.dot.warn{background:var(--warn)}.dot.bad{background:#ff6467}.results{margin-top:70px}.table-shell{overflow:hidden;margin-top:16px;border:1px solid var(--line);border-radius:18px;background:var(--surface)}table{width:100%;border-collapse:collapse;text-align:left}th{padding:13px 16px;color:var(--quiet);font-size:10px;font-weight:700;letter-spacing:.1em;border-bottom:1px solid var(--line)}td{padding:0;border-bottom:1px solid var(--line);vertical-align:middle}tbody tr:last-child td{border-bottom:0}tbody tr{transition:background .15s ease}tbody tr:hover{background:var(--surface-2)}.result-link{display:block;min-height:68px;padding:17px 16px;color:var(--text);font-weight:700;text-decoration:none}.result-link:hover{color:var(--accent)}.result-link.regular{font-weight:500}.open-link{display:inline-flex;align-items:center;gap:7px;color:var(--accent);white-space:nowrap}.location{display:block;font-weight:650}.cpu{display:block;max-width:340px;overflow:hidden;color:var(--quiet);font-size:12px;text-overflow:ellipsis;white-space:nowrap}.score-cell{color:var(--accent);font-family:Montserrat,Manrope,sans-serif;font-size:22px;font-weight:750}.grade{display:inline-grid;place-items:center;width:32px;height:32px;border-radius:10px;background:var(--accent-soft);color:var(--accent);font-weight:800}.empty{padding:42px 16px;text-align:center;color:var(--muted)}footer{padding:26px 0;border-top:1px solid var(--line);color:var(--quiet);font-size:12px}@keyframes enter{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}@media(max-width:900px){.table-shell{overflow-x:auto}table{min-width:940px}.detail-grid{grid-template-columns:repeat(2,1fr)}.services-grid{grid-template-columns:repeat(2,1fr)}}@media(max-width:760px){main{padding-top:42px}.score{grid-template-columns:1fr}.metrics,.facts,.system-grid{grid-template-columns:1fr 1fr}.number{font-size:60px}.nav>.muted{display:none}}@media(max-width:560px){.metrics,.facts,.system-grid,.detail-grid,.services-grid{grid-template-columns:1fr}.actions{flex-direction:column}.button{width:100%}.section-head{align-items:start;flex-direction:column;gap:6px}}@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*:before,*:after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}
  .github-stars{display:inline-flex;align-items:center;gap:7px;min-height:34px;padding:0 11px;border:1px solid var(--line);border-radius:10px;color:var(--muted);font-size:13px;font-weight:650;text-decoration:none;transition:color .16s ease,border-color .16s ease,background .16s ease,transform .16s cubic-bezier(.22,1,.36,1)}.github-stars:hover{color:var(--text);border-color:#465047;background:var(--surface);transform:translateY(-1px)}.github-stars:active{transform:scale(.98)}.github-stars svg{width:15px;height:15px;fill:currentColor}
  .hero{max-width:820px;padding:32px 0 18px}.hero h1{margin-top:0;text-wrap:balance}.hero p{max-width:590px;margin:24px 0 0;color:var(--muted);font-size:18px;line-height:1.65}.results .section-head{margin-bottom:18px}.results-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.result-card{display:flex;min-height:250px;padding:24px;flex-direction:column;border:1px solid var(--line);border-radius:18px;background:var(--surface);text-decoration:none;transition:transform .18s cubic-bezier(.22,1,.36,1),border-color .18s ease,background .18s ease}.result-card:hover{transform:translateY(-2px);border-color:#455047;background:var(--surface-2)}.card-top,.card-foot{display:flex;align-items:center;justify-content:space-between;color:var(--quiet);font-size:12px}.card-top strong{color:var(--accent);font-family:Montserrat,Manrope,sans-serif;font-size:30px}.card-top small{font-size:12px}.result-card h2{margin:26px 0 6px;font:700 24px Montserrat,Manrope,sans-serif;letter-spacing:-.035em}.result-card p{margin:0;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.specs{display:flex;flex-wrap:wrap;gap:7px;margin-top:18px}.specs span{padding:6px 9px;border-radius:8px;background:var(--bg);color:var(--muted);font-size:11px}.card-foot{margin-top:auto;padding-top:22px}.card-foot b{color:var(--text)}.result-heading{display:flex;align-items:flex-end;justify-content:space-between;gap:32px}.result-heading h1{margin-bottom:10px}.score-badge{display:flex;align-items:baseline;gap:8px;white-space:nowrap}.score-badge strong{color:var(--accent);font:750 72px/1 Montserrat,Manrope,sans-serif;letter-spacing:-.06em}.score-badge span{color:var(--muted)}.compact-score{display:block}.compact-score .metrics{grid-template-columns:repeat(4,1fr)}.report-section{margin-top:56px}.report-gallery{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.report-gallery .report-image{display:block;overflow:hidden;border:1px solid var(--line);border-radius:16px;background:var(--surface);text-decoration:none}.report-gallery img{display:block;width:100%;height:auto;background:var(--surface-2)}.report-gallery .report-image span{display:block;padding:12px 15px;color:var(--muted);font-size:12px}.test-group>summary{display:flex;align-items:center;justify-content:space-between;padding:18px 20px;cursor:pointer;list-style:none}.test-group>summary::-webkit-details-marker{display:none}.test-group[open]>summary{border-bottom:1px solid var(--line)}.details-section{margin-top:64px}@media(max-width:760px){.results-grid,.report-gallery{grid-template-columns:1fr}.result-heading{align-items:flex-start;flex-direction:column}.score-badge strong{font-size:58px}.compact-score .metrics{grid-template-columns:1fr 1fr}}
  .icon{width:17px;height:17px;flex:0 0 auto}.button{gap:9px}.github-stars .icon{width:15px;height:15px}.location{display:flex;align-items:center;gap:9px}.flag{display:block;width:24px;height:24px;object-fit:contain;flex:0 0 24px}.result-location{display:flex;align-items:center;gap:14px}.result-location .flag{width:38px;height:38px;flex-basis:38px}.open-link{gap:8px}.open-link .icon{width:15px;height:15px}.table-shell{margin-top:0}@media(max-width:900px){.table-shell{overflow-x:auto}table{min-width:940px}}
  .stats{display:flex;align-items:center;gap:28px;margin-top:34px;padding-top:22px;border-top:1px solid var(--line)}.stat{display:flex;align-items:baseline;gap:8px}.stat strong{font:700 24px Montserrat,Manrope,sans-serif;letter-spacing:-.04em}.stat span{color:var(--muted);font-size:12px}.live-dot{width:7px;height:7px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 4px var(--accent-soft)}@media(max-width:560px){.stats{align-items:flex-start;flex-direction:column;gap:12px}.stat strong{font-size:20px}}
  main{padding:24px 0 52px}.nav{height:52px}.hero{position:relative;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:18px;align-items:center;min-height:25svh;max-width:none;overflow:hidden;padding:28px;border:1px solid var(--line);border-radius:14px;background:linear-gradient(110deg,#141816 0%,#101311 68%,#151b17 100%)}.hero-copy,.hero .actions,.hero .stats{position:relative;z-index:2}.hero h1{margin:0;font-size:clamp(30px,4vw,46px);line-height:1.03;letter-spacing:-.05em}.hero p{max-width:650px;margin:8px 0 0;font-size:14px;line-height:1.55}.hero .actions{grid-column:2;grid-row:1/3;margin:0}.hero-shape{position:absolute;right:8%;top:50%;width:230px;height:230px;transform:translateY(-50%) rotate(17deg);border:1px solid rgba(120,207,135,.2);border-radius:38% 62% 57% 43%/45% 41% 59% 55%;background:radial-gradient(circle at 35% 30%,rgba(157,255,174,.38),rgba(70,148,83,.11) 38%,transparent 70%);box-shadow:0 0 70px rgba(84,206,106,.16),inset 0 0 42px rgba(120,207,135,.08);filter:saturate(.9);animation:shapeFloat 9s ease-in-out infinite alternate}.hero-shape:after{content:"";position:absolute;inset:28px;border:1px solid rgba(167,255,182,.18);border-radius:58% 42% 35% 65%/55% 62% 38% 45%}.button{min-height:38px;padding:0 15px;border-radius:999px;font-size:12px}.star-ask{display:inline-flex;align-items:center;gap:7px;color:var(--muted);font-size:11px;text-decoration:none}.star-ask:hover{color:var(--accent)}.star-ask .icon{width:14px;fill:currentColor}.stats{grid-column:1/-1;gap:22px;margin:2px 0 0;padding:12px 0 0;border-color:rgba(255,255,255,.08)}.stat strong{font-size:17px}.results{margin-top:22px}.section-head{margin-bottom:8px}.section-head span{font-size:18px}.table-tools{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:10px 0}.search-box{display:flex;align-items:center;gap:8px;min-width:260px;height:38px;padding:0 12px;border:1px solid var(--line);border-radius:999px;background:var(--surface)}.search-box .icon{width:15px;color:var(--quiet)}.search-box input{width:100%;border:0;outline:0;background:transparent;color:var(--text);font:500 12px Manrope,sans-serif}.search-box input::placeholder{color:var(--quiet)}.filter-pills{display:flex;gap:6px}.filter-pill{height:34px;padding:0 13px;border:1px solid var(--line);border-radius:999px;background:transparent;color:var(--muted);font:700 11px Manrope,sans-serif;cursor:pointer;transition:background .15s ease,color .15s ease,border-color .15s ease}.filter-pill:hover{border-color:#465047;color:var(--text)}.filter-pill.active{border-color:var(--accent);background:var(--accent-soft);color:var(--accent)}.filtered-empty{padding:28px!important;text-align:center;color:var(--muted)}.table-shell,.score,.facts,.system-grid,.test-group{border-radius:8px}th{padding:9px 11px;font-size:9px}.result-link{min-height:48px;padding:10px 11px;font-size:12px}.cpu{font-size:10px}.score-cell{font-size:17px}.grade{width:27px;height:27px;border-radius:6px;font-size:11px}.flag{width:20px;height:20px;flex-basis:20px}.verification{display:inline-flex;align-items:center;gap:5px;padding:3px 7px;border:1px solid #31573a;border-radius:999px;color:var(--accent);font-size:9px;font-weight:800;letter-spacing:.05em;text-transform:uppercase}.verification.off{border-color:#5b4b2c;color:var(--warn)}.result-heading{align-items:center;padding-bottom:18px;border-bottom:1px solid var(--line)}.result-heading h1{margin:5px 0 2px;font-size:30px}.score-badge strong{font-size:50px}.compact-score{margin-top:12px}.panel{padding:16px}.metric b{font-size:20px}.facts,.system-grid{margin-top:8px}.fact,.system-item{padding:12px}.fact span,.system-item span,.metric span{margin-bottom:3px}.details-section,.report-section{margin-top:24px}.test-group{margin-bottom:7px}.test-group>summary{padding:11px 13px}.test-group h3{font-size:13px}.detail-item{min-height:62px;padding:11px 13px}.detail-item b{margin-top:4px;font-size:13px}.services-grid{padding:5px}.service-item{padding:7px;font-size:12px}.attestation{display:grid;grid-template-columns:repeat(4,1fr);gap:1px;margin-top:8px;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--line)}.attestation .system-item{background:var(--surface)}.signature{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}.report-gallery{grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}.report-gallery .report-image{position:relative;border-radius:8px;cursor:zoom-in}.report-gallery .report-image:after{content:"Открыть";position:absolute;right:10px;top:10px;padding:5px 8px;border:1px solid rgba(255,255,255,.13);border-radius:999px;background:rgba(13,15,14,.78);color:var(--text);font-size:10px;opacity:0;transform:translateY(-3px);transition:.16s ease}.report-gallery .report-image:hover:after{opacity:1;transform:none}.lightbox[hidden]{display:none}.lightbox{position:fixed;z-index:50;inset:0;display:grid;place-items:center;padding:28px;background:rgba(5,7,6,.9);backdrop-filter:blur(14px)}.lightbox-stage{position:relative;display:flex;width:min(1180px,100%);height:min(88vh,900px);align-items:center;justify-content:center}.lightbox-image{display:block;max-width:calc(100% - 120px);max-height:calc(100% - 56px);border:1px solid var(--line);border-radius:10px;background:var(--surface);box-shadow:0 24px 80px rgba(0,0,0,.5)}.lightbox-control{position:absolute;display:grid;place-items:center;width:42px;height:42px;border:1px solid rgba(255,255,255,.14);border-radius:999px;background:rgba(19,24,20,.88);color:var(--text);font-size:22px;cursor:pointer}.lightbox-close{right:0;top:0}.lightbox-prev{left:0}.lightbox-next{right:0}.lightbox-caption{position:absolute;bottom:0;color:var(--muted);font-size:12px}.lightbox-open{overflow:hidden}@keyframes shapeFloat{to{transform:translateY(-53%) rotate(25deg) scale(1.04)}}@media(max-width:900px){.table-shell{overflow:hidden}table{min-width:0!important;table-layout:fixed}th:nth-child(3),td:nth-child(3),th:nth-child(4),td:nth-child(4),th:nth-child(5),td:nth-child(5){display:none}th:nth-child(1){width:104px}th:nth-child(6){width:62px}th:nth-child(7){width:112px}th:nth-child(8){width:42px}.result-link{padding-left:8px;padding-right:8px}}@media(max-width:760px){.hero{display:block;min-height:25svh;padding:22px}.hero-shape{right:-70px;width:210px;height:210px;opacity:.65}.hero .actions{margin-top:18px}.stats{margin-top:18px}.star-ask{margin-top:12px}.table-tools{align-items:stretch;flex-direction:column}.search-box{min-width:0;width:100%}.filter-pills{overflow-x:auto}.attestation{grid-template-columns:1fr 1fr}.report-gallery{grid-template-columns:1fr}.result-heading{align-items:flex-start}.compact-score .metrics{grid-template-columns:1fr 1fr}.lightbox{padding:12px}.lightbox-image{max-width:100%;max-height:calc(100% - 70px)}.lightbox-prev{left:8px}.lightbox-next{right:8px}.lightbox-close{right:8px;top:8px}}@media(max-width:560px){.wrap{width:min(100% - 20px,1180px)}.hero h1{font-size:27px}.section-head b{display:none}th:nth-child(7),td:nth-child(7){display:none}th:nth-child(1){width:94px}th:nth-child(6){width:54px}th:nth-child(8){width:38px}}@media(prefers-reduced-motion:reduce){.hero-shape{animation:none}}
  /* Reference-led ServerGrade layout */
  body{overflow-x:hidden}
  .home-hero .stats .stat:nth-child(2){display:none}
  /* ChatGPT-inspired minimal pass */
  :root{--bg:#0f0f0f;--surface:#171717;--surface-2:#212121;--line:#2f2f2f;--text:#ececec;--muted:#a8a8a8;--quiet:#707070;--accent:#10a37f;--accent-soft:#123d32}
  .nav{position:sticky!important;z-index:30!important;top:0!important;height:72px!important;isolation:isolate}
  .nav:before{z-index:-1!important;height:116px!important;background:linear-gradient(180deg,rgba(15,15,15,.94) 0%,rgba(15,15,15,.76) 45%,rgba(15,15,15,0) 100%)!important;backdrop-filter:blur(22px) saturate(135%)!important;-webkit-backdrop-filter:blur(22px) saturate(135%)!important;-webkit-mask-image:linear-gradient(#000 0 55%,transparent 100%)!important;mask-image:linear-gradient(#000 0 55%,transparent 100%)!important}/* Quiet charcoal surfaces and progressive header glass */.nav:before{height:138px!important;background:linear-gradient(180deg,rgba(12,13,14,.78) 0%,rgba(12,13,14,.54) 30%,rgba(12,13,14,.24) 62%,rgba(12,13,14,0) 100%)!important;backdrop-filter:blur(16px) saturate(112%)!important;-webkit-backdrop-filter:blur(16px) saturate(112%)!important;-webkit-mask-image:linear-gradient(180deg,#000 0%,rgba(0,0,0,.96) 22%,rgba(0,0,0,.74) 48%,rgba(0,0,0,.36) 74%,transparent 100%)!important;mask-image:linear-gradient(180deg,#000 0%,rgba(0,0,0,.96) 22%,rgba(0,0,0,.74) 48%,rgba(0,0,0,.36) 74%,transparent 100%)!important}.table-shell{background:#141516!important;border-color:#222426!important;box-shadow:none!important}.search-box,.filter-pill,.view-switcher,.github-stars,.verification{background:#181a1b!important;border-color:#252729!important;box-shadow:none!important}.filter-pill{color:#a5a8aa!important}.filter-pill:hover{background:#202224!important;color:#eceeee!important}.filter-pill.active{background:#e8e9e9!important;color:#111213!important}.view-tab.active{background:#e8e9e9!important}.table-shell thead{background:#161718!important}tbody tr:hover{background:#1a1c1d!important}.facts,.system-grid,.score,.test-group,.attestation{background:#202224!important;border-color:#27292b!important}.panel,.fact,.system-item,.test-group{background:#151617!important}.home-hero .stat{border-color:#292b2d!important}.orbit.two{display:none!important}.orbit{opacity:.46!important}.planet{filter:saturate(.72)!important}.results-toolbar{margin-bottom:14px!important}
  .nav-link{border-radius:999px!important}.nav-link.active{background:#262626!important}.github-stars,.button,.filter-pill,.search-box,.view-switcher,.view-tab{border-radius:999px!important}.button{background:var(--accent)!important;color:#fff!important}.button.secondary{background:#212121!important;border-color:transparent!important}.button:hover{background:#19b58d!important}.home-main{padding-top:34px!important}.home-hero{grid-template-columns:minmax(420px,1.05fr) minmax(330px,.85fr) 270px!important;gap:26px!important;min-height:290px!important}.home-hero h1{font-size:clamp(50px,5vw,72px)!important}.planet{width:220px!important;height:220px!important;background:radial-gradient(circle at 38% 26%,rgba(100,235,181,.8),rgba(20,105,82,.5) 22%,rgba(16,52,43,.5) 48%,rgba(15,15,15,.1) 72%)!important;box-shadow:0 0 52px rgba(16,163,127,.2)!important}.orbit{border-color:rgba(16,163,127,.17)!important}.home-hero .stats{display:flex!important;grid-column:3!important;grid-row:1!important;align-items:stretch!important;justify-content:center!important;flex-direction:column!important;gap:0!important}.home-hero .stat{min-height:0!important;padding:15px 0 15px 20px!important;border-left:1px solid #333!important}.home-hero .stat strong{font-size:22px!important}.home-hero .stat span{margin-top:3px!important}.table-shell{border-color:#222426!important;border-radius:16px!important;background:#141516!important}.search-box{background:#181a1b!important;border-color:#252729!important}.filter-pill.active{border-color:transparent!important;background:#ececec!important;color:#171717!important}.result-link{transition:background .16s ease,color .16s ease!important}tbody tr:hover{background:#1a1c1d!important}.facts,.system-grid,.score,.test-group,.attestation{border-color:#27292b!important;background:#202224!important}.panel,.fact,.system-item,.test-group{background:#151617!important}
  .lightbox{padding:16px!important;background:rgba(0,0,0,.82)!important;backdrop-filter:blur(24px) saturate(120%)!important}.lightbox-stage{width:100%!important;height:calc(100dvh - 32px)!important;overflow:hidden!important;border-radius:18px!important}.lightbox-image{max-width:calc(100% - 116px)!important;max-height:calc(100% - 96px)!important;border:0!important;border-radius:12px!important;box-shadow:0 28px 90px rgba(0,0,0,.45)!important;cursor:grab!important;touch-action:none!important;user-select:none!important;-webkit-user-drag:none!important;will-change:transform!important;transition:transform .22s cubic-bezier(.2,.8,.2,1)!important}.lightbox-image.is-dragging{cursor:grabbing!important;transition:none!important}.lightbox-control{z-index:3!important;border-color:rgba(255,255,255,.08)!important;background:rgba(33,33,33,.82)!important;backdrop-filter:blur(18px)!important}.lightbox-tools{position:absolute;z-index:4;left:50%;bottom:12px;transform:translateX(-50%);display:flex;align-items:center;gap:4px;padding:5px;border:1px solid rgba(255,255,255,.08);border-radius:999px;background:rgba(33,33,33,.82);backdrop-filter:blur(18px)}.lightbox-tool{display:grid;place-items:center;min-width:38px;height:38px;padding:0 10px;border:0;border-radius:999px;background:transparent;color:#ececec;font:600 14px Manrope,sans-serif;cursor:pointer}.lightbox-tool:hover{background:#353535}.lightbox-zoom{min-width:54px;color:#aaa;font-size:12px}.lightbox-caption{bottom:64px!important;padding:5px 10px;border-radius:8px;background:rgba(15,15,15,.66)!important}.lightbox-close{right:12px!important;top:12px!important}.lightbox-prev{left:12px!important}.lightbox-next{right:12px!important}.table-shell{background:#0b0c0d!important;border-color:#17191a!important}.table-shell thead{background:#0f1011!important}.launch-guide{position:fixed;z-index:45;inset:0;display:grid;place-items:center;padding:20px;background:rgba(4,5,5,.72);opacity:0;transition:opacity 250ms var(--ease-out,cubic-bezier(0.23,1,0.32,1));backdrop-filter:blur(10px)}.launch-guide[data-state="open"]{opacity:1}.launch-guide-panel{position:relative;width:min(540px,100%);padding:28px;border:1px solid #27292a;border-radius:24px;background:#151617;box-shadow:0 24px 80px rgba(0,0,0,.46);opacity:0;transform:translateY(10px) scale(.96);transition:opacity 250ms var(--ease-out,cubic-bezier(0.23,1,0.32,1)),transform 250ms var(--ease-out,cubic-bezier(0.23,1,0.32,1))}.launch-guide[data-state="open"] .launch-guide-panel{opacity:1;transform:translateY(0) scale(1)}.launch-guide-close{position:absolute;right:14px;top:14px;display:grid;place-items:center;width:36px;height:36px;border:0;border-radius:999px;background:#202223;color:#aeb1b2;font-size:22px;cursor:pointer}.launch-guide-kicker{display:flex;align-items:center;gap:8px;margin-bottom:13px;color:#55d8a8;font-size:12px;font-weight:700}.launch-guide h2{max-width:430px;margin:0;font:700 23px/1.28 Montserrat,Manrope,sans-serif;letter-spacing:-.035em}.launch-guide p{max-width:450px;margin:10px 0 22px;color:#9b9fa1;font-size:14px}.launch-terminal{position:relative;overflow:hidden;border:1px solid #27292a;border-radius:15px;background:#090a0b}.launch-terminal-bar{display:flex;align-items:center;gap:6px;height:38px;padding:0 14px;border-bottom:1px solid #1d1f20;color:#6e7274;font:600 10px/1 Manrope,sans-serif}.launch-terminal-dot{width:7px;height:7px;border-radius:50%;background:#303334}.launch-terminal-title{margin-left:6px}.launch-command-line{display:flex;align-items:flex-start;gap:9px;min-height:90px;padding:20px;color:#d7dcda;font:12px/1.65 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace}.launch-prompt{color:#4dd39f}.launch-command{overflow:hidden;white-space:nowrap;clip-path:inset(0 100% 0 0)}.launch-caret{width:7px;height:17px;margin-top:1px;background:#62dfaf;opacity:0}.launch-pointer{position:absolute;right:54px;bottom:18px;width:24px;height:24px;color:#fff;opacity:0;filter:drop-shadow(0 3px 8px rgba(0,0,0,.7));pointer-events:none}.launch-guide.is-demonstrating .launch-pointer{animation:launchPointer 2400ms var(--ease-in-out,cubic-bezier(0.77,0,0.175,1)) both}.launch-guide.is-demonstrating .launch-command{animation:launchPaste 2400ms var(--ease-in-out,cubic-bezier(0.77,0,0.175,1)) both}.launch-guide.is-demonstrating .launch-caret{animation:launchCaret 2400ms linear both}.launch-guide-actions{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:18px}.launch-guide-note{color:#727678;font-size:12px}.launch-guide-copy{min-height:40px!important;padding:0 16px!important}.launch-guide[hidden]{display:none}@keyframes launchPointer{0%,12%{opacity:0;transform:translate3d(36px,30px,0) scale(.96)}22%{opacity:1}48%{opacity:1;transform:translate3d(-150px,-31px,0) scale(1)}58%{opacity:1;transform:translate3d(-150px,-31px,0) scale(.92)}68%,100%{opacity:0;transform:translate3d(-150px,-31px,0) scale(1)}}@keyframes launchPaste{0%,56%{clip-path:inset(0 100% 0 0)}76%,100%{clip-path:inset(0 0 0 0)}}@keyframes launchCaret{0%,58%{opacity:0}64%,74%,84%,94%{opacity:1}69%,79%,89%,100%{opacity:0}}@media(max-width:560px){.launch-guide-panel{padding:24px 18px 18px;border-radius:20px}.launch-guide h2{padding-right:26px;font-size:20px}.launch-command-line{overflow:auto}.launch-command{white-space:normal}.launch-guide-actions{align-items:stretch;flex-direction:column}.launch-guide-copy{width:100%}}@media(prefers-reduced-motion:reduce){.launch-guide,.launch-guide-panel{transition-duration:150ms}.launch-guide-panel{transform:none}.launch-guide.is-demonstrating .launch-pointer{display:none}.launch-guide.is-demonstrating .launch-command{animation:none;clip-path:inset(0)}.launch-guide.is-demonstrating .launch-caret{animation:launchCaretReduced 1200ms linear infinite}@keyframes launchCaretReduced{50%{opacity:1}}}/* Minimal surface pass */body{background:#0b0c0d!important}.home-hero p{color:#8d9092!important}.planet{opacity:.58!important;box-shadow:0 0 34px rgba(16,163,127,.12)!important}.orbit{opacity:.22!important}.orbit-dot{opacity:.55!important;box-shadow:0 0 9px rgba(103,242,173,.55)!important}.home-hero .stat{border-color:#202223!important}.nav-link.active{background:#1b1c1d!important}.button.secondary{background:#191a1b!important}.table-shell{border-color:#141617!important}th{color:#676a6c!important;letter-spacing:.065em!important}td{border-color:#17191a!important}.verification{box-shadow:none!important}.results-toolbar .section-head{letter-spacing:-.02em}.search-box input::placeholder{color:#666a6c}footer{color:#616466!important}/* Minimal hero rebuild */.home-main .home-hero{display:grid!important;grid-template-columns:minmax(0,1fr) 280px!important;align-items:end!important;gap:clamp(48px,8vw,128px)!important;min-height:230px!important;padding:48px 4px 42px!important;overflow:visible!important}.home-main .home-hero .hero-copy{max-width:720px!important}.home-main .home-hero h1{margin:0!important;font-size:clamp(48px,5vw,68px)!important;line-height:.98!important;letter-spacing:-.07em!important}.home-main .home-hero h1 span{background:none!important;color:#7f8487!important;-webkit-text-fill-color:currentColor!important}.home-main .home-hero p{max-width:570px!important;margin:16px 0 0!important;font-size:14px!important;line-height:1.65!important}.home-main .home-hero .actions{margin-top:22px!important}.home-main .home-hero .button{min-height:44px!important;padding:0 20px!important}.home-main .home-hero .planet-wrap{display:none!important}.home-main .home-hero .stats{display:flex!important;grid-column:2!important;grid-row:1!important;align-self:center!important;justify-content:center!important;flex-direction:column!important;width:100%!important;margin:0!important}.home-main .home-hero .stat{min-height:0!important;padding:12px 0 12px 20px!important;border-top:0!important;border-left:1px solid #202223!important}.home-main .home-hero .stat strong{font-size:21px!important;font-weight:600!important}.home-main .home-hero .stat span{margin-top:2px!important;font-size:11px!important;color:#73777a!important}@media(max-width:760px){.home-main .home-hero{display:block!important;min-height:0!important;padding:30px 0 28px!important}.home-main .home-hero h1{font-size:42px!important}.home-main .home-hero .stats{display:grid!important;grid-template-columns:repeat(3,1fr)!important;margin-top:30px!important}.home-main .home-hero .stat{padding:12px 8px 0!important;border-top:1px solid #202223!important;border-left:0!important}.home-main .home-hero .stat:first-child{padding-left:0!important}.home-main .home-hero .stat:last-child{padding-right:0!important}}/* Hero rhythm, report navigation and moderation states */.home-main .home-hero{min-height:320px!important;padding:72px 4px 64px!important}.home-main .home-hero .stats{gap:0!important}.home-main .home-hero .stat{display:grid!important;grid-template-rows:28px 18px!important;gap:4px!important;padding:16px 0 16px 24px!important}.home-main .home-hero .stat strong{display:flex!important;align-items:center!important;height:28px!important;line-height:28px!important}.home-main .home-hero .stat span{display:block!important;height:18px!important;line-height:18px!important}.live-dot{display:inline-block!important;flex:0 0 8px!important;width:8px!important;height:8px!important;margin:0 10px 0 0!important;vertical-align:middle!important;box-shadow:0 0 0 4px rgba(16,163,127,.13)!important}.view-switcher{z-index:35!important;top:88px!important}.verification.pending{border-color:#303234!important;background:#1b1d1e!important;color:#8c9092!important}.running-row .result-link{color:#8c9092!important}.running-row .location{color:#c3c6c7!important}.running-row:hover{background:#111314!important}footer{display:grid;gap:5px!important;padding:30px 0 34px!important}footer strong{color:#999d9f;font-size:12px;font-weight:600}footer span{max-width:820px;color:#616567;font-size:11px;line-height:1.55}@media(max-width:760px){.home-main .home-hero{padding:46px 0 40px!important}.home-main .home-hero .stats{gap:0!important;margin-top:38px!important}.home-main .home-hero .stat{grid-template-rows:26px 34px!important;gap:5px!important;padding:15px 10px 0!important}.home-main .home-hero .stat strong{height:26px!important;line-height:26px!important}.home-main .home-hero .stat span{height:auto!important;line-height:17px!important}.view-switcher{position:fixed!important;z-index:45!important;left:50%!important;right:auto!important;top:auto!important;bottom:max(12px,env(safe-area-inset-bottom))!important;width:max-content!important;max-width:calc(100vw - 20px)!important;margin:0!important;transform:translateX(-50%)!important;overflow-x:auto!important;background:rgba(18,19,20,.94)!important;box-shadow:0 12px 44px rgba(0,0,0,.46)!important}.view-tab{flex:0 0 auto!important;white-space:nowrap!important}body:has(.view-switcher){padding-bottom:78px!important}}/* Tailwind migration bridge */.home-hero .stats .stat:nth-child(2){display:none!important}.home-main .home-hero{grid-template-columns:minmax(0,1fr) 240px!important}.home-main .home-hero .hero-copy{text-align:center!important}.home-main .home-hero p{margin-left:auto!important;margin-right:auto!important}.home-main .home-hero .actions{justify-content:center!important}.nav-actions{display:flex;align-items:center;gap:10px}@media(max-width:760px){.language-switch{display:none}.home-main .home-hero{display:block!important}.home-main .home-hero .stats{grid-template-columns:repeat(3,1fr)!important}}/* Persistent report format dock */.view-switcher{position:fixed!important;z-index:60!important;left:50%!important;right:auto!important;top:auto!important;bottom:max(16px,env(safe-area-inset-bottom))!important;width:max-content!important;max-width:calc(100vw - 24px)!important;margin:0!important;transform:translateX(-50%)!important;overflow-x:auto!important;background:rgba(18,19,20,.96)!important;box-shadow:0 14px 50px rgba(0,0,0,.5)!important;backdrop-filter:blur(20px)!important;-webkit-backdrop-filter:blur(20px)!important}body:has(.view-switcher){padding-bottom:88px!important}@media(max-width:760px){.view-switcher{bottom:max(10px,env(safe-area-inset-bottom))!important;max-width:calc(100vw - 16px)!important}.view-tab{padding:9px 13px!important;font-size:11px!important}}/* Fixed dock must escape the animated main containing block */main:has(.view-switcher){animation:none!important;transform:none!important;filter:none!important;perspective:none!important;contain:none!important}.wrap:has(.view-switcher){transform:none!important;filter:none!important;perspective:none!important;contain:none!important}.view-switcher{position:fixed!important;z-index:80!important;inset:auto auto max(16px,env(safe-area-inset-bottom)) 50%!important;transform:translateX(-50%)!important;isolation:isolate!important}/* Centered minimal hero */.home-main{padding-top:22px!important}.home-main .home-hero{display:flex!important;min-height:430px!important;max-width:880px!important;margin:0 auto!important;padding:92px 0 78px!important;align-items:center!important;justify-content:center!important;flex-direction:column!important;gap:0!important;text-align:center!important}.home-main .home-hero .hero-copy{width:100%!important;max-width:760px!important}.home-main .home-hero h1{font-size:clamp(54px,7vw,84px)!important;font-weight:700!important;line-height:.92!important;letter-spacing:-.075em!important}.home-main .home-hero h1 span{color:#73777a!important}.home-main .home-hero p{max-width:540px!important;margin:24px auto 0!important;color:#85898b!important;font-size:14px!important;line-height:1.65!important;text-wrap:balance!important}.home-main .home-hero .actions{display:flex!important;margin-top:30px!important;align-items:center!important;justify-content:center!important;gap:10px!important}.home-main .home-hero .button{min-height:46px!important;padding:0 22px!important}.home-main .home-hero .stats{display:flex!important;position:static!important;grid-column:auto!important;grid-row:auto!important;width:auto!important;margin:48px 0 0!important;align-items:stretch!important;justify-content:center!important;flex-direction:row!important;gap:0!important}.home-main .home-hero .stat{display:grid!important;min-width:150px!important;padding:0 28px!important;grid-template-rows:26px 18px!important;gap:4px!important;border:0!important;border-left:1px solid #202223!important;text-align:left!important}.home-main .home-hero .stat:first-child{border-left:0!important}.home-main .home-hero .stat strong{display:flex!important;height:26px!important;align-items:center!important;font-size:20px!important;line-height:26px!important}.home-main .home-hero .stat span{height:18px!important;color:#666a6c!important;font-size:10px!important;line-height:18px!important;white-space:nowrap!important}.home-hero .stats .stat:nth-child(2){display:none!important}.results{margin-top:0!important}@media(max-width:760px){.home-main .home-hero{min-height:0!important;padding:62px 0 56px!important}.home-main .home-hero h1{font-size:50px!important}.home-main .home-hero p{margin-top:20px!important}.home-main .home-hero .actions{width:min(340px,100%)!important;margin-top:26px!important;flex-direction:column!important}.home-main .home-hero .button{width:100%!important}.home-main .home-hero .stats{display:grid!important;width:100%!important;margin-top:40px!important;grid-template-columns:repeat(3,1fr)!important}.home-main .home-hero .stat{min-width:0!important;padding:0 12px!important;grid-template-rows:24px auto!important;text-align:center!important}.home-main .home-hero .stat strong{justify-content:center!important;font-size:18px!important}.home-main .home-hero .stat span{height:auto!important;line-height:15px!important;white-space:normal!important}.live-dot{margin-right:7px!important}}
  @media(max-width:1080px){.home-hero{grid-template-columns:1fr 330px 230px!important}.home-hero .stats{grid-column:3!important;grid-row:1!important}.nav-links{display:flex!important}}
  @media(max-width:820px){.nav-links{display:none!important}.home-hero{display:grid!important;grid-template-columns:1fr 230px!important}.home-hero .stats{grid-column:1/-1!important;grid-row:auto!important;display:grid!important;grid-template-columns:repeat(3,1fr)!important;flex-direction:unset!important}.home-hero .stat{padding:12px!important}.planet-wrap{grid-column:2!important;grid-row:1!important;position:relative!important;right:auto!important;top:auto!important;width:auto!important;opacity:.6!important}}
  @media(max-width:620px){.home-hero{display:block!important}.planet-wrap{position:absolute!important;right:-90px!important;top:12px!important;width:240px!important}.home-hero .stats{position:relative!important;display:grid!important;grid-template-columns:repeat(3,1fr)!important}.home-hero .stat{border-left:0!important;border-top:1px solid #2b2b2b!important}.lightbox-image{max-width:100%!important;max-height:calc(100% - 110px)!important}.lightbox-prev,.lightbox-next{top:auto!important;bottom:12px!important}.lightbox-prev{left:12px!important}.lightbox-next{right:12px!important}.lightbox-tools{bottom:12px}.lightbox-caption{bottom:66px!important}}
  .nav{position:relative;border:0!important;background:transparent}.nav:before{content:"";position:absolute;z-index:-1;left:50%;top:0;width:100vw;height:112px;transform:translateX(-50%);background:linear-gradient(180deg,rgba(13,18,20,.72) 0%,rgba(11,15,17,.38) 48%,rgba(9,13,15,0) 100%);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);-webkit-mask-image:linear-gradient(180deg,#000 0%,rgba(0,0,0,.82) 54%,transparent 100%);mask-image:linear-gradient(180deg,#000 0%,rgba(0,0,0,.82) 54%,transparent 100%);pointer-events:none}.nav-link.active{background:rgba(24,30,33,.7)!important}.github-stars{background:rgba(10,14,16,.2)}
  body{background:radial-gradient(circle at 59% 18%,rgba(38,93,69,.11),transparent 31%),#090d0f}.wrap{width:min(1350px,calc(100% - 40px))}.nav{height:78px;border-color:#1d2527}.brand-lockup{display:flex;align-items:center;gap:12px;text-decoration:none}.brand-mark{position:relative;width:24px;height:27px;transform:skew(-18deg)}.brand-mark:before,.brand-mark:after{content:"";position:absolute;background:#39e492;border-radius:2px}.brand-mark:before{left:7px;top:0;width:10px;height:18px}.brand-mark:after{left:0;bottom:0;width:19px;height:8px}.brand{font-size:16px}.nav-links{display:flex;gap:8px}.nav-link{padding:10px 20px;border-radius:999px;color:#aab1b4;font-size:12px;text-decoration:none}.nav-link.active{background:#151b1e;color:#fff}.github-stars{border-radius:999px;color:#fff}.github-stars .star-count{display:flex;align-items:center;gap:5px;margin-left:8px;color:#dce1e2}.home-main{padding:42px 0 36px}.home-hero{position:relative;display:grid;grid-template-columns:minmax(430px,.92fr) minmax(400px,.88fr) minmax(360px,.8fr);align-items:center;min-height:300px;overflow:visible;padding:10px 6px 24px;border:0;background:transparent}.home-hero .hero-copy{z-index:3}.home-hero h1{max-width:none;font-size:clamp(52px,5.4vw,78px);letter-spacing:-.065em}.home-hero h1 span{background:linear-gradient(180deg,#d6dde2,#7b8893);-webkit-background-clip:text;background-clip:text;color:transparent}.home-hero p{max-width:590px;margin:10px 0 0;font-size:15px;line-height:1.65}.home-hero .actions{display:flex;grid-column:auto;grid-row:auto;margin-top:24px}.home-hero .button{min-height:48px;padding:0 25px;font-size:13px}.home-hero .button:first-child{background:#fff;color:#0a0d0e}.home-hero .button:first-child:hover{background:#eaf0ec}.planet-wrap{position:relative;z-index:1;height:292px}.planet{position:absolute;left:50%;top:51%;width:245px;height:245px;transform:translate(-50%,-50%);border-radius:50%;background:radial-gradient(circle at 34% 18%,#b5ffd7 0,#62e8a2 5%,#204f3d 25%,#0d1c1a 55%,#080c0d 73%);box-shadow:-13px -13px 24px rgba(90,247,164,.16),0 -6px 16px rgba(89,244,163,.56),inset 26px 10px 60px rgba(118,255,190,.08);animation:planetBreath 6s ease-in-out infinite alternate}.orbit{position:absolute;left:50%;top:50%;width:710px;height:164px;border:1px solid rgba(94,149,125,.25);border-radius:50%;transform:translate(-50%,-50%) rotate(-17deg)}.orbit.two{width:850px;height:235px;transform:translate(-50%,-50%) rotate(-17deg);opacity:.55}.orbit-dot{position:absolute;left:2%;top:40%;width:8px;height:8px;border-radius:50%;background:#67f2ad;box-shadow:0 0 15px #67f2ad}.home-hero .stats{z-index:3;display:grid;grid-template-columns:repeat(2,1fr);gap:0;margin:0;padding:0;border:0}.home-hero .stat{display:block;min-height:70px;padding:8px 20px;border-left:1px solid #273034}.home-hero .stat strong{display:block;font-size:24px}.home-hero .stat span{display:block;margin-top:6px}.home-hero .live-dot{display:inline-block;margin-right:9px}.results{margin-top:14px}.results-toolbar{display:flex;align-items:center;justify-content:space-between;gap:24px;margin-bottom:12px}.results-toolbar .section-head{flex:0 0 auto;margin:0}.table-tools{flex:1;justify-content:flex-end;margin:0}.search-box{width:min(390px,100%);background:#11181b}.table-shell{border-radius:18px;background:linear-gradient(180deg,#12191c,#0d1315)}th{padding:13px 16px;font-size:10px}.result-link{min-height:54px;padding:12px 16px}.verification.off{border-color:#5d4c26;background:rgba(101,75,18,.13)}.country-inline{display:inline-flex;align-items:center;gap:5px;vertical-align:middle}.country-inline .flag{width:17px;height:17px;flex-basis:17px}.view-switcher{position:sticky;z-index:10;top:12px;display:flex;gap:7px;width:max-content;margin:22px auto 18px;padding:5px;border:1px solid var(--line);border-radius:999px;background:rgba(13,17,18,.88);backdrop-filter:blur(16px)}.view-tab{padding:9px 17px;border:0;border-radius:999px;background:transparent;color:var(--muted);font:700 12px Manrope,sans-serif;cursor:pointer}.view-tab.active{background:#fff;color:#0b0e0f}.result-view[hidden]{display:none}.terminal-report{min-height:420px;margin:0;padding:20px;overflow:auto;border:1px solid var(--line);border-radius:12px;background:#060909;color:#c9d0cd;font:12px/1.62 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;white-space:pre-wrap;word-break:break-word}.report-empty{padding:44px;border:1px dashed var(--line);border-radius:12px;color:var(--muted);text-align:center}@keyframes planetBreath{to{filter:brightness(1.08);transform:translate(-50%,-51%) scale(1.015)}}@media(max-width:1080px){.home-hero{grid-template-columns:1fr 360px}.planet-wrap{grid-column:2;grid-row:1}.home-hero .stats{grid-column:1/-1}.nav-links{display:none}}@media(max-width:760px){.wrap{width:min(100% - 24px,1350px)}.nav{height:64px}.home-main{padding-top:18px}.home-hero{display:block;min-height:auto;padding:10px 0 18px}.home-hero h1{font-size:44px}.home-hero p{font-size:13px}.planet-wrap{position:absolute;right:-90px;top:20px;width:270px;height:240px;opacity:.48}.planet{width:205px;height:205px}.home-hero .stats{position:relative;display:grid;margin-top:26px}.results-toolbar{align-items:stretch;flex-direction:column;gap:10px}.table-tools{align-items:stretch}.view-switcher{position:static;max-width:100%;overflow:auto}.view-tab{white-space:nowrap}}
  </style></head><body><div class="wrap"><nav class="nav"><a class="brand-lockup" href="/"><span class="brand-mark" aria-hidden="true"></span><span class="brand-name"><span class="brand">ServerGrade</span><sub class="brand-version" aria-label="Версия 2.0">v2.0</sub></span></a><div class="nav-links"><a class="nav-link active" href="/#benchmarks">Бенчмарки</a><a class="nav-link" href="https://github.com/kapybarovv/servergrade#readme">О проекте</a><a class="nav-link" href="https://github.com/kapybarovv/servergrade/tree/main/platform">API</a></div><div class="nav-actions"><div class="language-switch" role="group" aria-label="Language"><button class="language-option" type="button" data-language="ru">RU</button><button class="language-option" type="button" data-language="en">EN</button></div>${stars === null ? "" : `<a class="github-stars" href="https://github.com/kapybarovv/servergrade" target="_blank" rel="noopener noreferrer" aria-label="Поставить Star репозиторию ServerGrade">${icon("star")}<span>Поставить Star</span></a>`}</div></nav>${body}<footer><strong>Постмодерация и отказ от ответственности</strong><span>Результаты публикуют пользователи и проверяются после размещения. ServerGrade не гарантирует полноту или точность данных и не отвечает за решения, принятые на их основе. Если вы заметили некорректный или нарушающий правила материал, сообщите об этом через GitHub.</span></footer></div><div class="lightbox" data-lightbox hidden role="dialog" aria-modal="true" aria-label="Просмотр отчёта"><div class="lightbox-stage"><button class="lightbox-control lightbox-close" type="button" data-lightbox-close aria-label="Закрыть">×</button><button class="lightbox-control lightbox-prev" type="button" data-lightbox-prev aria-label="Предыдущее изображение">‹</button><img class="lightbox-image" data-lightbox-image alt="" draggable="false"><button class="lightbox-control lightbox-next" type="button" data-lightbox-next aria-label="Следующее изображение">›</button><div class="lightbox-caption" data-lightbox-caption></div></div></div><div class="launch-guide" data-launch-guide hidden role="dialog" aria-modal="true" aria-labelledby="launch-guide-title"><section class="launch-guide-panel"><button class="launch-guide-close" type="button" data-launch-guide-close aria-label="Закрыть">×</button><div class="launch-guide-kicker">${icon("copy")}Команда скопирована</div><h2 id="launch-guide-title">Скопируйте команду и вставьте её в терминал вашего сервера</h2><p>Подключитесь к серверу по SSH, вставьте команду и нажмите Enter. Скрипт установит необходимые зависимости и запустит тест.</p><div class="launch-terminal" aria-label="Пример запуска команды в терминале"><div class="launch-terminal-bar"><i class="launch-terminal-dot"></i><i class="launch-terminal-dot"></i><i class="launch-terminal-dot"></i><span class="launch-terminal-title">root@server: ~</span></div><div class="launch-command-line"><span class="launch-prompt">$</span><code class="launch-command" data-launch-command></code><i class="launch-caret"></i></div><svg class="launch-pointer" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M5.65 2.43a1 1 0 0 0-1.28 1.22l5.16 15.58a1 1 0 0 0 1.82.18l2.08-4.17 4.31 4.31a1 1 0 0 0 1.42 0l1.39-1.39a1 1 0 0 0 0-1.42l-4.31-4.31 4.17-2.08a1 1 0 0 0-.18-1.82L5.65 2.43Z"/></svg></div><div class="launch-guide-actions"><span class="launch-guide-note">Команда уже находится в буфере обмена</span><button class="button secondary launch-guide-copy" type="button" data-launch-guide-copy>${icon("copy")}Скопировать ещё раз</button></div><a class="launch-automation" href="https://github.com/kapybarovv/servergrade#ansible">${localizedSpan("Автоматический запуск через Ansible", "Automate with Ansible")}${icon("arrow")}</a></section></div><script>const messages={ru:{benchmarks:"Бенчмарки",about:"О проекте",all:"Все",verified:"Верифицировано",unverified:"Не проверено",running:"Проверяются",rating:"РЕЙТИНГ",check:"ПРОВЕРКА",latest:"Последние замеры",total:"Всего замеров",today:"Сегодня",active:"Проверяется сейчас"},en:{benchmarks:"Benchmarks",about:"About",all:"All",verified:"Verified",unverified:"Unverified",running:"Running",rating:"RATING",check:"STATUS",latest:"Latest benchmarks",total:"Total benchmarks",today:"Today",active:"Running now"}};let currentLanguage=localStorage.getItem("servergrade-language")||((navigator.language||"ru").startsWith("ru")?"ru":"en");function t(key){return messages[currentLanguage]?.[key]||messages.ru[key]||key}function applyLanguage(language){currentLanguage=messages[language]?language:"ru";localStorage.setItem("servergrade-language",currentLanguage);document.documentElement.lang=currentLanguage;document.querySelectorAll("[data-language]").forEach(x=>x.setAttribute("aria-current",String(x.dataset.language===currentLanguage)));const pairs=[[".nav-link:nth-child(1)","benchmarks"],[".nav-link:nth-child(2)","about"],[".results-toolbar .section-head span","latest"],[".home-hero .stat:nth-child(1) span","total"],[".home-hero .stat:nth-child(3) span","today"],[".home-hero .stat:nth-child(4) span","active"],[".filter-pill[data-filter=all]","all"],[".filter-pill[data-filter=verified]","verified"],[".filter-pill[data-filter=unverified]","unverified"],[".filter-pill[data-filter=running]","running"],["th:nth-child(6)","rating"],["th:nth-child(7)","check"]];pairs.forEach(([selector,key])=>{document.querySelectorAll(selector).forEach(node=>node.textContent=t(key))})}document.addEventListener("click",e=>{const language=e.target.closest("[data-language]");if(language)applyLanguage(language.dataset.language)});document.addEventListener("DOMContentLoaded",()=>applyLanguage(currentLanguage));</script>${fullI18nScript()}<script>let lightboxIndex=0;const lightboxItems=()=>[...document.querySelectorAll("[data-lightbox-item]")];function showLightbox(index){const items=lightboxItems(),box=document.querySelector("[data-lightbox]");if(!items.length||!box)return;lightboxIndex=(index+items.length)%items.length;const item=items[lightboxIndex],img=box.querySelector("[data-lightbox-image]");img.src=item.href;img.alt=item.dataset.caption||"Страница отчёта";box.querySelector("[data-lightbox-caption]").textContent=(item.dataset.caption||"Страница отчёта")+" · "+(lightboxIndex+1)+" / "+items.length;box.hidden=false;document.body.classList.add("lightbox-open");box.querySelector("[data-lightbox-close]").focus()}function closeLightbox(){const box=document.querySelector("[data-lightbox]");if(!box||box.hidden)return;box.hidden=true;box.querySelector("[data-lightbox-image]").removeAttribute("src");document.body.classList.remove("lightbox-open")}let launchGuideTrigger=null,launchGuideTimer=null;function openLaunchGuide(command,trigger){const guide=document.querySelector("[data-launch-guide]");if(!guide)return;clearTimeout(launchGuideTimer);launchGuideTrigger=trigger;guide.querySelector("[data-launch-command]").textContent=command;guide.hidden=false;guide.classList.remove("is-demonstrating");void guide.offsetWidth;requestAnimationFrame(()=>{guide.dataset.state="open";guide.classList.add("is-demonstrating");guide.querySelector("[data-launch-guide-close]").focus()})}function closeLaunchGuide(){const guide=document.querySelector("[data-launch-guide]");if(!guide||guide.hidden)return;delete guide.dataset.state;guide.classList.remove("is-demonstrating");launchGuideTimer=setTimeout(()=>{guide.hidden=true;launchGuideTrigger?.focus()},250)}document.addEventListener("click",async(e)=>{const guide=document.querySelector("[data-launch-guide]");if(e.target.closest("[data-launch-guide-close]")||(guide&&!guide.hidden&&e.target===guide)){closeLaunchGuide();return}const guideCopy=e.target.closest("[data-launch-guide-copy]");if(guideCopy){const command=guide?.querySelector("[data-launch-command]")?.textContent||"";if(command)await navigator.clipboard.writeText(command);guideCopy.textContent="Скопировано";setTimeout(()=>guideCopy.textContent="Скопировать ещё раз",1200);return}const photo=e.target.closest("[data-lightbox-item]");if(photo){e.preventDefault();showLightbox(lightboxItems().indexOf(photo));return}if(e.target.matches("[data-lightbox-close]")||e.target===document.querySelector("[data-lightbox]")){closeLightbox();return}if(e.target.closest("[data-lightbox-prev]")){showLightbox(lightboxIndex-1);return}if(e.target.closest("[data-lightbox-next]")){showLightbox(lightboxIndex+1);return}const b=e.target.closest("[data-copy]");if(b){const original=b.innerHTML;try{await navigator.clipboard.writeText(b.dataset.copy)}catch{const t=document.createElement("textarea");t.value=b.dataset.copy;document.body.append(t);t.select();document.execCommand("copy");t.remove()}b.innerHTML='<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>Команда скопирована';setTimeout(()=>b.innerHTML=original,1800);openLaunchGuide(b.dataset.copy,b);return}const pill=e.target.closest("[data-filter]");if(pill){document.querySelectorAll("[data-filter]").forEach(x=>x.classList.toggle("active",x===pill));document.querySelector("[data-results]").dataset.filter=pill.dataset.filter;filterResults()}});document.addEventListener("keydown",e=>{const guide=document.querySelector("[data-launch-guide]");if(e.key==="Escape"&&guide&&!guide.hidden){closeLaunchGuide();return}const box=document.querySelector("[data-lightbox]");if(!box||box.hidden)return;if(e.key==="Escape")closeLightbox();if(e.key==="ArrowLeft")showLightbox(lightboxIndex-1);if(e.key==="ArrowRight")showLightbox(lightboxIndex+1)});function filterResults(){const root=document.querySelector("[data-results]");if(!root)return;const query=(document.querySelector("[data-result-search]")?.value||"").trim().toLowerCase();const filter=root.dataset.filter||"all";let visible=0;root.querySelectorAll("[data-result-row]").forEach(row=>{const show=(!query||row.dataset.search.includes(query))&&(filter==="all"||row.dataset.verified===filter);row.hidden=!show;if(show)visible++});const empty=document.querySelector("[data-filter-empty]");if(empty)empty.hidden=visible!==0}document.querySelector("[data-result-search]")?.addEventListener("input",filterResults)</script></body></html>`;
}

const REPORT_VIEWS = [
  ["images", "Изображения"], ["full", "Полные результаты"], ["terminal", "Терминал"],
];

function renderReportNavigation(views, selected) {
  const tabs = REPORT_VIEWS.map(([id, label]) => {
    const active = id === selected;
    return `<a class="view-tab${active ? " active" : ""}" href="?view=${id}#report-${id}" id="report-tab-${id}" role="tab" aria-controls="report-${id}" aria-selected="${active}">${label}</a>`;
  }).join("");
  const panels = REPORT_VIEWS.map(([id]) => `<section class="result-view" id="report-${id}" data-result-view="${id}" role="tabpanel" aria-labelledby="report-tab-${id}" tabindex="0"${id === selected ? "" : " hidden"}>${views[id]}</section>`).join("");
  return { tabs: `<nav class="view-switcher report-view-switcher" data-report-navigation role="tablist" aria-label="Формат отчёта">${tabs}</nav>`, panels };
}

function reportNavigationScript() {
  return `<style>${scoreHelpStyles}
    .report-view-switcher.view-switcher{display:grid!important;grid-template-columns:repeat(3,minmax(0,1fr));gap:3px;width:min(440px,calc(100vw - 20px))!important;max-width:none!important;inset:auto auto max(12px,env(safe-area-inset-bottom)) 50%!important;transform:translateX(-50%)!important;margin:0!important;padding:4px!important;overflow:visible}
    .report-view-switcher .view-tab{display:grid;place-items:center;min-width:0;min-height:44px;padding:5px 7px!important;white-space:normal!important;overflow:visible!important;text-align:center;text-decoration:none;line-height:1.2}
    body:has([data-report-navigation]){padding-bottom:calc(78px + env(safe-area-inset-bottom))!important}
    [data-result-view]{scroll-margin-top:90px}.details-section{margin-top:0}.test-group>summary{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:10px}.test-group h3,.test-group-title{overflow-wrap:anywhere}.test-group-title{font-weight:750}.test-group .run-status{text-align:right}.detail-chevron{color:var(--muted)}.test-group[open]>summary .detail-chevron{rotate:180deg}.test-group-empty>p{padding:0 14px 13px;margin:0;color:var(--muted);font-size:13px}.terminal-note{color:var(--muted);font-size:13px;margin:0 0 10px}
    @media(max-width:760px){[data-result-view]{scroll-margin-top:72px}.report-view-switcher.view-switcher{inset:auto auto max(8px,env(safe-area-inset-bottom)) 50%!important}.report-view-switcher .view-tab{font-size:11px!important}}
  </style><script data-report-navigation-script>
    (() => {
      const dock = document.querySelector('[data-report-navigation]');
      const tabs = [...dock.querySelectorAll('[role="tab"]')];
      const panels = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')));
      tabs.forEach(tab => { tab.tabIndex = tab.getAttribute('aria-selected') === 'true' ? 0 : -1; });
      function show(tab) {
        const index = tabs.indexOf(tab);
        tabs.forEach((item, i) => {
          item.classList.toggle('active', i === index);
          item.setAttribute('aria-selected', String(i === index));
          item.tabIndex = i === index ? 0 : -1;
          panels[i].hidden = i !== index;
        });
        tab.focus({preventScroll:true});
        history.replaceState(null, '', tab.href);
        panels[index].scrollIntoView({block:'start', behavior:'instant'});
      }
      dock.addEventListener('click', event => {
        const tab = event.target.closest('[role="tab"]');
        if (!tab || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        show(tab);
      });
      dock.addEventListener('keydown', event => {
        const index = tabs.indexOf(event.target);
        if (index < 0) return;
        const next = {ArrowLeft:(index+tabs.length-1)%tabs.length, ArrowRight:(index+1)%tabs.length, Home:0, End:tabs.length-1, ' ':index}[event.key];
        if (next === undefined) return;
        event.preventDefault();
        show(tabs[next]);
      });
    })();
  </script>`;
}

function reportMotionScript() {
  return `<style>
  :root{--report-ease:cubic-bezier(.23,1,.32,1);--report-fast:160ms;--report-medium:240ms}
  body:has(.view-switcher) .back,body:has(.view-switcher) .button,body:has(.view-switcher) .view-tab,body:has(.view-switcher) .test-group>summary,body:has(.view-switcher) .report-gallery .report-image{transition:color var(--report-fast) var(--report-ease),background-color var(--report-fast) var(--report-ease),border-color var(--report-fast) var(--report-ease),opacity var(--report-fast) var(--report-ease),transform var(--report-fast) var(--report-ease)}
  body:has(.view-switcher) .fact,body:has(.view-switcher) .system-item,body:has(.view-switcher) .metric{position:relative;isolation:isolate;transition:background-color var(--report-fast) ease,color var(--report-fast) ease}
  body:has(.view-switcher) .fact b,body:has(.view-switcher) .system-item b,body:has(.view-switcher) .metric b{display:block;transition:color var(--report-fast) ease,transform var(--report-fast) var(--report-ease)}
  body:has(.view-switcher) .compact-score .metrics{gap:1px;padding:0;background:var(--line)}body:has(.view-switcher) .compact-score .metric{padding:24px;background:var(--surface)}
  body:has(.view-switcher) .report-gallery .report-image{position:relative;isolation:isolate;min-height:180px;transform:translateZ(0)}
  body:has(.view-switcher) .report-gallery img{opacity:0;transform:scale(1.008);transition:opacity var(--report-medium) var(--report-ease),transform 420ms var(--report-ease)}
  body:has(.view-switcher) .report-gallery .report-image.image-loaded img{opacity:1;transform:none}
  body:has(.view-switcher) .report-gallery img,body:has(.view-switcher) .report-gallery .report-image span{position:relative;z-index:1}
  body:has(.view-switcher) .report-gallery .report-image.image-loading:before{content:"";position:absolute;z-index:0;inset:0;background:#111415}
  body:has(.view-switcher) .report-gallery .report-image.image-loading:after{content:"";position:absolute;z-index:2;inset:0;background:linear-gradient(100deg,transparent 25%,rgba(255,255,255,.045) 45%,rgba(255,255,255,.075) 50%,transparent 72%);transform:translateX(-100%);animation:reportSkeleton 1.45s ease-in-out infinite;pointer-events:none}
  body:has(.view-switcher) .report-gallery .report-image.image-loaded:after{opacity:0}
  body:has(.view-switcher) .result-heading,body:has(.view-switcher) .compact-score,body:has(.view-switcher) .facts,body:has(.view-switcher) .system-grid,body:has(.view-switcher) .attestation,body:has(.view-switcher) .result-view{animation:reportReveal 360ms var(--report-ease) both}
  body:has(.view-switcher) .compact-score{animation-delay:35ms}body:has(.view-switcher) .facts{animation-delay:60ms}body:has(.view-switcher) .system-grid{animation-delay:85ms}body:has(.view-switcher) .attestation{animation-delay:110ms}body:has(.view-switcher) .result-view{animation-delay:135ms}
  body:has(.view-switcher) .view-tab:focus-visible,body:has(.view-switcher) .test-group>summary:focus-visible,body:has(.view-switcher) .report-gallery .report-image:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
  @media(hover:hover) and (pointer:fine){body:has(.view-switcher) .view-tab:not(.active):hover{background:#242627;color:#f2f4f3}body:has(.view-switcher) .report-gallery .report-image:hover{border-color:#343839;transform:translateY(-2px)}body:has(.view-switcher) .report-gallery .report-image:hover img{transform:scale(1.012)}body:has(.view-switcher) .test-group>summary:hover{background:#17191a}body:has(.view-switcher) .test-group>summary:hover .detail-chevron{transform:translateX(2px)}body:has(.view-switcher) .fact:hover,body:has(.view-switcher) .system-item:hover,body:has(.view-switcher) .metric:hover{background:#202422;color:#fff}body:has(.view-switcher) .fact:hover b,body:has(.view-switcher) .system-item:hover b,body:has(.view-switcher) .metric:hover b{color:#f4fff9;transform:translateY(-2px)}}
  body:has(.view-switcher) .view-tab:active{transform:scale(.97)}body:has(.view-switcher) .report-gallery .report-image:active{transform:scale(.995)}
  @keyframes reportReveal{from{opacity:0;transform:translateY(7px)}to{opacity:1;transform:none}}@keyframes reportSkeleton{to{transform:translateX(100%)}}
  @media(prefers-reduced-motion:reduce){body:has(.view-switcher) .result-heading,body:has(.view-switcher) .compact-score,body:has(.view-switcher) .facts,body:has(.view-switcher) .system-grid,body:has(.view-switcher) .attestation,body:has(.view-switcher) .result-view{animation:none}body:has(.view-switcher) .report-gallery .report-image.image-loading:after{animation:none;opacity:.45}body:has(.view-switcher) .report-gallery img,body:has(.view-switcher) .fact b,body:has(.view-switcher) .system-item b,body:has(.view-switcher) .metric b{transform:none}}
  </style><script>addEventListener("DOMContentLoaded",()=>{document.querySelectorAll(".report-gallery img").forEach(img=>{const card=img.closest("a");if(!card)return;card.classList.add("image-loading");const ready=()=>{card.classList.remove("image-loading");card.classList.add("image-loaded")};if(img.complete)ready();else{img.addEventListener("load",ready,{once:true});img.addEventListener("error",ready,{once:true})}})})</script>`;
}

function enhancedLightboxScript() {
  return reportMotionScript() + enhancedLightboxCoreScript() + reportPngExportScript();
}

function reportPngExportScript() {
  return String.raw`<script data-report-png-export>
  (() => {
    ${reportRasterSource.replace("export async function", "async function")}
    ${reportArchiveSource.replace("export function", "function")}
    const gallery = document.querySelector("[data-report-downloads]");
    if (!gallery) return;
    const label = (ru, en) => document.documentElement.lang === "en" ? en : ru;
    const pages = Array.from(gallery.querySelectorAll("[data-png-export]"));
    const zip = gallery.querySelector("[data-report-zip]");
    const controls = zip ? [zip, ...pages] : pages;
    const save = (blob, filename) => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.append(link);
      try { link.click(); }
      finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
    };
    gallery.addEventListener("click", async event => {
      const button = event.target.closest("[data-png-export],[data-report-zip]");
      if (!button || button.disabled) return;
      const all = button === zip;
      const status = all ? gallery.querySelector("[data-zip-status]") : button.closest(".report-card")?.querySelector("[data-png-status]");
      if (!status) return;
      controls.forEach(control => { control.disabled = true; });
      button.setAttribute("aria-busy", "true");
      status.setAttribute("role", "status");
      status.textContent = label("Подготовка PNG…", "Preparing PNG…");
      let failedPage;
      try {
        if (all) {
          const entries = [];
          for (const [index, page] of pages.entries()) {
            failedPage = page.dataset.page;
            const progress = (index + 1) + "/" + pages.length;
            status.textContent = label("Создаю ZIP · " + progress, "Creating ZIP · " + progress);
            const png = await renderReportPng(page.dataset.svg);
            entries.push({name: page.dataset.filename, bytes: new Uint8Array(await png.arrayBuffer())});
          }
          failedPage = undefined;
          save(createReportArchive(entries), zip.dataset.filename);
          status.textContent = label("ZIP готов.", "ZIP is ready.");
        } else {
          save(await renderReportPng(button.dataset.svg), button.dataset.filename);
          status.textContent = label("PNG готов.", "PNG is ready.");
        }
      } catch {
        status.setAttribute("role", "alert");
        status.textContent = all
          ? failedPage
            ? label("Не удалось создать PNG: " + failedPage + ". Попробуйте ещё раз.", "Could not export " + failedPage + ". Try again.")
            : label("Не удалось создать ZIP. Скачайте страницы по одной.", "Could not create ZIP. Download the pages individually.")
          : label("Не удалось создать PNG. Можно скачать SVG.", "Could not create PNG. The SVG is available.");
      } finally {
        controls.forEach(control => { control.disabled = false; });
        button.removeAttribute("aria-busy");
      }
    });
  })();
  </script>`;
}

function enhancedLightboxCoreScript() {
  return `<script>addEventListener('DOMContentLoaded',()=>{const box=document.querySelector('[data-lightbox]'),stage=box?.querySelector('.lightbox-stage'),img=box?.querySelector('[data-lightbox-image]');if(!box||!stage||!img)return;const tools=document.createElement('div');tools.className='lightbox-tools';tools.innerHTML='<button class="lightbox-tool" type="button" data-zoom-out aria-label="Уменьшить">−</button><button class="lightbox-tool lightbox-zoom" type="button" data-zoom-reset aria-label="Сбросить масштаб">100%</button><button class="lightbox-tool" type="button" data-zoom-in aria-label="Увеличить">+</button>';stage.append(tools);let scale=1,x=0,y=0,startX=0,startY=0,baseX=0,baseY=0,dragging=false,moved=false;const zoomLabel=tools.querySelector('.lightbox-zoom');const clamp=(n,a,b)=>Math.max(a,Math.min(b,n));function draw(animate=true){img.classList.toggle('is-dragging',!animate);img.style.transform='translate3d('+x+'px,'+y+'px,0) scale('+scale+')';zoomLabel.textContent=Math.round(scale*100)+'%'}function reset(){scale=1;x=0;y=0;draw()}function zoom(delta){scale=clamp(scale+delta,1,4);if(scale===1){x=0;y=0}draw()}tools.addEventListener('click',e=>{if(e.target.closest('[data-zoom-in]'))zoom(.25);if(e.target.closest('[data-zoom-out]'))zoom(-.25);if(e.target.closest('[data-zoom-reset]'))reset()});img.addEventListener('dragstart',e=>e.preventDefault());img.addEventListener('dblclick',()=>scale>1?reset():zoom(1));img.addEventListener('wheel',e=>{e.preventDefault();zoom(e.deltaY<0?.25:-.25)},{passive:false});img.addEventListener('pointerdown',e=>{dragging=true;moved=false;startX=e.clientX;startY=e.clientY;baseX=x;baseY=y;img.setPointerCapture(e.pointerId);draw(false)});img.addEventListener('pointermove',e=>{if(!dragging)return;const dx=e.clientX-startX,dy=e.clientY-startY;moved=moved||Math.abs(dx)>4||Math.abs(dy)>4;if(scale>1){x=baseX+dx;y=baseY+dy;draw(false)}});img.addEventListener('pointerup',e=>{if(!dragging)return;const dx=e.clientX-startX;dragging=false;img.classList.remove('is-dragging');if(scale===1&&Math.abs(dx)>64)showLightbox(lightboxIndex+(dx<0?1:-1));else draw();});img.addEventListener('pointercancel',()=>{dragging=false;draw()});new MutationObserver(()=>{if(!box.hidden)reset()}).observe(box,{attributes:true,attributeFilter:['hidden']});document.addEventListener('keydown',e=>{if(box.hidden)return;if(e.key==='+'||e.key==='=')zoom(.25);if(e.key==='-')zoom(-.25);if(e.key==='0')reset()})});</script>`;
}

function englishResultSummary(r) {
  const code = countryCode(r.country);
  let country = countryLabel(r.country);
  if (code) { try { country = new Intl.DisplayNames(["en"], { type: "region" }).of(code); } catch {} }
  const place = [country, r.city].filter(present).join(", ");
  const facts = [present(r.cpu) && `CPU ${r.cpu}`, present(r.cores) && `${r.cores} cores`, present(r.ram) && `RAM ${r.ram}`, present(r.disk) && `disk ${[r.disk, r.disk_type].filter(present).join(" · ")}`].filter(Boolean);
  return [`Server benchmark #${r.id}${place ? `: ${place}` : ""}.`, facts.length ? `Configuration: ${facts.join(", ")}.` : "", present(r.asn) ? `ASN / provider: ${r.asn}.` : "", `ServerGrade score: ${clamp(r.score)}/100.`].filter(Boolean).join(" ");
}

function renderResult(r, assets = [], banners = [], env = {}, hasPreview = false, view = "images") {
  r.grade = russianGrade(r.score);
  const ram = [r.ram, r.ram_type].filter(present).join(" · ");
  const disk = [r.disk, r.disk_type].filter(present).join(" · ");
  const kernel = [r.kernel, r.arch].filter(present).join(" · ");
  const network = [r.congestion_control, r.qdisc].filter(present).join(" · ");
  const facts = [item("CPU", r.cpu), item("Ядра", r.cores), item("RAM", ram), item("Диск", disk), item("Модель диска", r.disk_model), item("Вендор", r.server_vendor)].join("");
  const system = [item("ASN / провайдер", r.asn, "system-item"), item("ОС", r.os, "system-item"), item("Ядро / архитектура", kernel, "system-item"), item("Виртуализация", r.virtualization, "system-item"), item("BBR / QDISC", network, "system-item"), item("Uptime", r.uptime, "system-item"), item("Load avg", r.load_avg, "system-item"), r.result_id ? item("Сетевой стек", `IPv4 ${r.has_ipv4 ? "есть" : "нет"} · IPv6 ${r.has_ipv6 ? "есть" : "нет"}`, "system-item") : ""].join("");
  const bundle = assets.length > 1 ? `<button class="button secondary report-zip" type="button" data-report-zip data-filename="ServerGrade-${escapeHtml(r.id)}.zip">${icon("download")}${localizedSpan("Все PNG в ZIP", "All PNGs in ZIP")}</button>` : "";
  const gallery = assets.length ? `<section class="report-section" data-report-downloads>
    <noscript><style>[data-png-export],[data-report-zip]{display:none!important}</style></noscript>
    <div class="report-image-heading"><div class="section-head"><span>Изображения отчёта</span><b>${assets.length} ${assets.length === 1 ? "страница" : assets.length < 5 ? "страницы" : "страниц"}</b></div>${bundle}</div>
    <p class="report-export-help">${localizedSpan("В Telegram отправляйте PNG как файлы, чтобы сохранить чёткость.", "Send the PNGs as files in Telegram to preserve image quality.")}</p>
    ${bundle ? '<p class="report-zip-status" data-zip-status role="status"></p>' : ''}
    <div class="report-gallery">${assets.map((a) => {
    const position = Number(a.position);
    const svg = `/assets/${escapeHtml(r.id)}/${position}.svg`;
    const filename = `ServerGrade-${escapeHtml(r.id)}-${position}`;
    const name = escapeHtml(a.name);
    const storedPng = a.has_png ? `<noscript><a href="/assets/${escapeHtml(r.id)}/${position}.png" download="${filename}.png" aria-label="Скачать PNG: ${name}">${icon("download")}PNG</a></noscript>` : "";
    return `<article class="report-card">
      <a class="report-image" href="${svg}" data-lightbox-item data-caption="${name}"><img src="${svg}" alt="${name}" loading="lazy" decoding="async"><span>${name}</span></a>
      <div class="report-downloads"><button type="button" data-png-export data-svg="${svg}" data-filename="${filename}.png" data-page="${name}" aria-label="Скачать PNG: ${name}">${icon("download")}PNG</button>
      ${storedPng}<a href="${svg}" download="${filename}.svg" aria-label="Скачать SVG: ${name}">${icon("download")}SVG</a><span class="report-download-status" data-png-status role="status"></span></div>
    </article>`;
  }).join("")}</div></section>` : `<div class="report-empty">Изображения для этого запуска не сохранены.</div>`;
  const navigation = renderReportNavigation({
    images: gallery, full: renderDetailedResults(r), terminal: renderTerminalReport(r),
  }, REPORT_VIEWS.some(([id]) => id === view) ? view : "images");
  const summary = resultSummary(r);
  const verified = Number(r.verified) === 1;
  const statusLabel = verified ? "Source-bound · Worker score" : "Не подтверждено";
  const security = `<section class="attestation">${item("СТАТУС", statusLabel, "system-item")}${item("EDGE", [r.edge_colo, r.edge_country].filter(present).join(" · "), "system-item")}${item("ASN EDGE", r.edge_asn ? `AS${r.edge_asn} ${r.edge_org || ""}` : "—", "system-item")}${item("RTT ДО CLOUDFLARE", r.edge_rtt_ms != null ? `${r.edge_rtt_ms} ms` : "—", "system-item")}${item("ВНЕШНИЕ PROBES", r.external_probe_status === "edge-only" ? "Только edge attestation" : r.external_probe_status, "system-item")}${item("ПОДПИСЬ", r.signature ? r.signature.slice(0, 20) + "…" : "—", "system-item signature")}</section>`;
  return shell(`Тест ${r.id}`, `<main>${renderBanners(banners)}<a class="back" href="/">← Все тесты</a><div class="result-heading"><div><div class="eyebrow">ТЕСТ ${escapeHtml(r.id)} · ${escapeHtml(r.created_at)} · <span class="verification ${verified ? "" : "off"}">${verified ? "ВЕРИФИЦИРОВАНО" : "НЕ ПРОВЕРЕНО"}</span></div><h1 class="result-location">${appleFlag(r.country)}<span>${escapeHtml(countryLabel(r.country))} · ${escapeHtml(r.city)}</span></h1><p class="result-summary" data-i18n-ru="${escapeHtml(summary)}" data-i18n-en="${escapeHtml(englishResultSummary(r))}">${escapeHtml(summary)}</p></div><div class="score-badge"><strong>${clamp(r.score)}</strong><span>/ 100 · ${escapeHtml(r.grade)}</span></div></div>
  <section class="score compact-score"><div class="panel metrics"><div class="metric"><span>СЕТЬ</span><b>${clamp(r.network_score) || "—"}</b></div><div class="metric"><span>ПРОИЗВОДИТЕЛЬНОСТЬ</span><b>${clamp(r.performance_score) || "—"}</b></div><div class="metric"><span>КАЧЕСТВО IP</span><b>${clamp(r.quality_score) || "—"}</b></div><div class="metric"><span>ПОКРЫТИЕ</span><b>${clamp(r.coverage)}%</b></div></div></section>
  ${renderScoreHelp(r)}
  ${facts ? `<section class="facts">${facts}</section>` : ""}${system ? `<section class="system-grid">${system}</section>` : ""}${security}
  ${navigation.panels}
  <div class="actions"><a class="button secondary" href="https://github.com/kapybarovv/servergrade">${icon("github")}Методика на GitHub</a></div>${enhancedLightboxScript()}</main>${navigation.tabs}${reportNavigationScript()}`, null, firstBannerPreload(banners), resultSeo(r, env, { dedicatedPreview: hasPreview }));
}

function homeMotionScript() {
  return `<script>addEventListener("DOMContentLoaded",()=>{const hero=document.querySelector(".home-hero");if(!hero||matchMedia("(prefers-reduced-motion: reduce)").matches||!matchMedia("(hover: hover) and (pointer: fine)").matches)return;let currentX=0,currentY=0,targetX=0,targetY=0,frame=0;const tick=()=>{currentX+=(targetX-currentX)*.09;currentY+=(targetY-currentY)*.09;hero.style.setProperty("--ray-pointer-x",currentX.toFixed(2)+"px");hero.style.setProperty("--ray-pointer-y",currentY.toFixed(2)+"px");if(Math.abs(targetX-currentX)>.05||Math.abs(targetY-currentY)>.05)frame=requestAnimationFrame(tick);else frame=0};const animate=()=>{if(!frame)frame=requestAnimationFrame(tick)};hero.addEventListener("pointermove",event=>{const rect=hero.getBoundingClientRect();targetX=((event.clientX-rect.left)/rect.width-.5)*12;targetY=((event.clientY-rect.top)/rect.height-.5)*8;animate()});hero.addEventListener("pointerleave",()=>{targetX=0;targetY=0;animate()})})</script>`;
}

function bannerIsVideo(banner) {
  if (banner.image_mime === "video/mp4") return true;
  try { return /\.mp4$/i.test(new URL(banner.image_url, "https://servergrade.cc").pathname); } catch { return false; }
}

function firstBannerPreload(banners) {
  return banners[0] && bannerIsVideo(banners[0]) ? "" : banners[0]?.image_url || "";
}

function renderBanners(banners) {
  if (!banners.length) return "";
  const media = banners.map((banner, index) => {
    const src = escapeHtml(banner.image_url), title = escapeHtml(banner.title);
    let content;
    if (bannerIsVideo(banner)) {
      const poster = banner.poster_url ? ` poster="${escapeHtml(banner.poster_url)}"` : "";
      content = `<video src="${src}" aria-label="${title}" autoplay muted loop playsinline preload="${index === 0 ? "auto" : "metadata"}" width="1348" height="150"${poster}></video>`;
    } else {
      const dimensions = banner.width && banner.height ? ` width="${Number(banner.width)}" height="${Number(banner.height)}"` : "";
      content = `<img src="${src}" alt="${title}"${dimensions} loading="${index === 0 ? "eager" : "lazy"}"${index === 0 ? ' fetchpriority="high"' : ""} decoding="async">`;
    }
    return banner.target_url
      ? `<a class="ad-banner" href="${escapeHtml(banner.target_url)}" target="_blank" rel="sponsored noopener noreferrer">${content}</a>`
      : `<div class="ad-banner">${content}</div>`;
  }).join("");
  const motion = banners.some(bannerIsVideo) ? `<script>(()=>{const preference=matchMedia('(prefers-reduced-motion: reduce)');const sync=()=>document.querySelectorAll('.ad-banner video').forEach(video=>{video.muted=true;if(preference.matches){video.autoplay=false;video.pause();if(video.readyState>=1)video.currentTime=0;}else{video.autoplay=true;video.play().catch(()=>{});}});sync();preference.addEventListener?.('change',sync);})();</script>` : "";
  return `<aside class="ad-banners" aria-label="Реклама">${media}</aside>${motion}`;
}

function renderBenchmarkRow(r) {
  const href = `/test/${escapeHtml(r.id)}`;
  const verified = Number(r.verified) === 1;
  const search = [r.id, r.country, r.city, r.cpu, r.server_vendor, r.cores, r.ram, r.ram_type, r.disk, r.disk_type, r.score].filter(Boolean).join(" ").toLowerCase();
  return `<tr data-result-row data-verified="${verified ? "verified" : "unverified"}" data-search="${escapeHtml(search)}"><td><a class="result-link" href="${href}">#${escapeHtml(r.id)}${r.pinned_at ? `<span class="pin-mark" title="Закреплён" aria-label="Закреплён">${icon("pin")}</span>` : ""}</a></td><td><a class="result-link regular" href="${href}">${location(r.country, r.city)}${present(r.cpu) ? `<span class="cpu">${present(r.server_vendor) ? `${escapeHtml(r.server_vendor)} · ` : ""}${escapeHtml(r.cpu)}</span>` : ""}</a></td><td><a class="result-link regular" href="${href}">${present(r.cores) ? escapeHtml(r.cores) : "—"}</a></td><td><a class="result-link regular" href="${href}">${present(r.ram) ? escapeHtml(r.ram) : "—"}${present(r.ram_type) ? `<span class="cpu">${escapeHtml(r.ram_type)}</span>` : ""}</a></td><td><a class="result-link regular" href="${href}">${present(r.disk) ? escapeHtml(r.disk) : "—"}${present(r.disk_type) ? `<span class="cpu">${escapeHtml(r.disk_type)}</span>` : ""}</a></td><td><a class="result-link score-cell" href="${href}">${clamp(r.score)}</a></td><td><a class="result-link" href="${href}"><span class="verification ${verified ? "" : "off"}">${verified ? "ВЕРИФИЦИРОВАНО" : "НЕ ПРОВЕРЕНО"}</span></a></td><td><a class="result-link open-link" href="${href}" aria-label="Открыть тест ${escapeHtml(r.id)}">${icon("arrow")}</a></td></tr>`;
}

function renderBenchmarkTable(rowsHtml) {
  return `<div class="table-shell"><table><thead><tr><th>ID</th><th>ЛОКАЦИЯ / СЕРВЕР</th><th>ЯДРА</th><th>RAM</th><th>ДИСК</th><th>РЕЙТИНГ</th><th>ПРОВЕРКА</th><th></th></tr></thead><tbody>${rowsHtml}<tr data-filter-empty hidden><td class="filtered-empty" colspan="8">Ничего не найдено.</td></tr></tbody></table></div>`;
}

function renderHome(rows, stars, stats, activeRuns = [], banners = [], env = {}) {
  const pinnedCount = rows.filter(row => row.pinned_at).length;
  const completedRows = rows.map(renderBenchmarkRow);
  const activeRowsHtml = activeRuns.map((r) => { const id = String(r.id || ""); const displayId = id.split("-")[0].slice(-8); const search = `${id} проверяется выполняется`.toLowerCase(); return `<tr class="running-row" data-result-row data-verified="running" data-search="${escapeHtml(search)}"><td><span class="result-link">#${escapeHtml(displayId)}</span></td><td><span class="result-link regular"><span class="location">Запуск выполняется</span><span class="cpu">Начат ${escapeHtml(r.started_at || "недавно")}</span></span></td><td><span class="result-link regular">—</span></td><td><span class="result-link regular">—</span></td><td><span class="result-link regular">—</span></td><td><span class="result-link score-cell">—</span></td><td><span class="result-link"><span class="verification pending">ПРОВЕРЯЕТСЯ</span></span></td><td><span class="result-link"></span></td></tr>`; }).join("");
  const rowsHtml = completedRows.slice(0, pinnedCount).join("") + activeRowsHtml + completedRows.slice(pinnedCount).join("") || `<tr><td class="empty" colspan="8">Пока нет опубликованных или выполняющихся тестов.</td></tr>`;
  const command = "bash <(curl -fsSL https://raw.githubusercontent.com/kapybarovv/servergrade/main/servergrade.sh)";
  return shell("Результаты тестов", `<main class="home-main"><section class="home-hero"><div class="hero-copy"><h1>Server<span>Grade</span></h1><p>Независимые технические замеры VPS. Баллы считаются на сервере, подтверждённые запуски привязаны к исходному IP.</p><div class="actions"><button class="button" type="button" data-copy="${escapeHtml(command)}">${icon("copy")}Запустить замер ${icon("arrow")}</button><a class="button secondary" href="https://github.com/kapybarovv/servergrade">${icon("github")}GitHub</a></div></div><div class="stats"><div class="stat"><strong>${Number(stats.total || 0).toLocaleString("ru-RU")}</strong><span>Всего замеров</span></div><div class="stat"><strong>${Number(stats.verified || 0).toLocaleString("ru-RU")}</strong><span>Верифицировано</span></div><div class="stat"><strong>${Number(stats.today || 0).toLocaleString("ru-RU")}</strong><span>Сегодня</span></div><div class="stat"><strong><i class="live-dot"></i>${Number(stats.active || 0).toLocaleString("ru-RU")}</strong><span>Проверяется сейчас</span></div></div></section>${renderBanners(banners)}<section id="benchmarks" class="results" data-results data-filter="all"><div class="results-toolbar"><div class="section-head"><span>Последние замеры</span></div><div class="table-tools"><label class="search-box">${icon("search")}<input data-result-search type="search" autocomplete="off" placeholder="Поиск по ID, стране, CPU, хостингу…" aria-label="Поиск по замерам"></label><div class="filter-pills" aria-label="Фильтр результатов"><button class="filter-pill active" type="button" data-filter="all">Все</button><button class="filter-pill" type="button" data-filter="verified">Верифицировано</button><button class="filter-pill" type="button" data-filter="unverified">Не проверено</button><button class="filter-pill" type="button" data-filter="running">Проверяются</button></div></div></div>${renderBenchmarkTable(rowsHtml)}</section></main>${homeMotionScript()}`, stars, firstBannerPreload(banners), homeSeo(env));
}

function renderAsnPage(summary, rows, page, lastPage, env) {
  const { asn, organization, rating, rating_scale, rated_reports, verified_reports, url } = summary;
  const path = `/asn/${asn}`;
  const title = `AS${asn}${organization ? ` · ${organization}` : ""}`;
  const count = verified_reports.toLocaleString("ru-RU");
  const score = rating === null ? "—" : `${rating.toLocaleString("ru-RU")} / ${rating_scale}`;
  const description = `Верифицированные замеры и средний рейтинг серверов AS${asn}.`;
  const navLink = (number, ru, en, rel) => `<a class="button secondary" rel="${rel}" href="${path}${number > 1 ? `?page=${number}` : ""}" data-i18n-ru="${ru}" data-i18n-en="${en}">${ru}</a>`;
  const pagination = lastPage > 1 ? `<nav class="actions" aria-label="Pages">
    ${page > 1 ? navLink(page - 1, "← Назад", "← Previous", "prev") : ""}
    <span data-i18n-ru="Страница ${page} из ${lastPage}" data-i18n-en="Page ${page} of ${lastPage}">Страница ${page} из ${lastPage}</span>
    ${page < lastPage ? navLink(page + 1, "Дальше →", "Next →", "next") : ""}
  </nav>` : "";
  const content = `<main class="home-main">
    <a class="back" href="/" data-i18n-ru="← Все тесты" data-i18n-en="← All benchmarks">← Все тесты</a>
    <div class="result-heading"><div><h1>${escapeHtml(title)}</h1>
      <p class="result-summary"><span data-i18n-ru="Средний рейтинг" data-i18n-en="Average rating">Средний рейтинг</span> <strong>${score}</strong> · <span data-i18n-ru="Верифицированных замеров:" data-i18n-en="Verified reports:">Верифицированных замеров:</span> ${count} · <span data-i18n-ru="Учтено в рейтинге:" data-i18n-en="Rated reports:">Учтено в рейтинге:</span> ${rated_reports.toLocaleString("ru-RU")}</p>
    </div></div>
    <section class="results" aria-label="Замеры AS${asn}">${renderBenchmarkTable(rows.map(renderBenchmarkRow).join(""))}${pagination}</section>
  </main>`;
  return shell(title, content, null, "", {
    ...homeSeo(env), title: `${title} — ServerGrade`, description, canonical: url,
    robots: "noindex, nofollow", structuredData: null,
  });
}

async function asnPageResponse(url, env, request) {
  const asn = parseAsn(url.pathname.split("/")[2]);
  if (asn === null) return new Response("ASN not found", { status: 404 });
  const rawPage = url.searchParams.get("page") ?? "1";
  const page = /^\d{1,8}$/.test(rawPage) ? Number(rawPage) : 0;
  if (page < 1) return new Response("Page not found", { status: 404 });
  const summary = await readAsnSummary(env.DB, asn, publicOrigin(request, env));
  if (!summary) return new Response("ASN not found", { status: 404 });
  const lastPage = Math.ceil(summary.verified_reports / ASN_PAGE_SIZE);
  if (page > lastPage) return new Response("Page not found", { status: 404 });
  const rows = await listAsnReports(env.DB, asn, page);
  return new Response(renderAsnPage(summary, rows, page, lastPage, env), { headers });
}

async function githubStars() {
  try {
    const response = await fetch("https://api.github.com/repos/kapybarovv/servergrade", {
      headers: { accept: "application/vnd.github+json", "user-agent": "servergrade-results" },
      cf: { cacheEverything: true, cacheTtl: 1800 },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return "—";
    const data = await response.json();
    return new Intl.NumberFormat("ru-RU", { notation: "compact" }).format(data.stargazers_count || 0);
  } catch {
    return "—";
  }
}

async function createChallenge(request, env, client = { ip: clientIp(request), cf: request.cf || {} }) {
  const secret = await serverSecret(env);
  const ipHash = await hmac(secret, client.ip);
  await env.DB.prepare("DELETE FROM result_challenges WHERE expires_at < datetime('now','-1 day')").run();
  const recent = await env.DB.prepare("SELECT COUNT(*) count FROM result_challenges WHERE source_ip_hash=? AND created_at > datetime('now','-1 hour')").bind(ipHash).first();
  if (Number(recent?.count || 0) >= 12) return Response.json({ error: "challenge_rate_limit" }, { status: 429 });
  let id;
  for (let attempt = 0; attempt < 8; attempt++) {
    id = resultId();
    const exists = await env.DB.prepare("SELECT 1 FROM results WHERE id=? UNION SELECT 1 FROM result_challenges WHERE id=?").bind(id, id).first();
    if (!exists) break;
  }
  const nonce = randomHex(32);
  const cf = client.cf;
  const edgeRtt = Number.isFinite(Number(cf.clientTcpRtt)) ? Math.round(Number(cf.clientTcpRtt)) : Number.isFinite(Number(cf.clientQuicRtt)) ? Math.round(Number(cf.clientQuicRtt)) : null;
  await env.DB.prepare("INSERT INTO result_challenges(id,nonce_hash,source_ip_hash,created_at,expires_at,edge_country,edge_asn,edge_org,edge_rtt_ms,edge_colo) VALUES(?,?,?,datetime('now'),datetime('now','+2 hours'),?,?,?,?,?)")
    .bind(id, await hmac(secret, nonce), ipHash, String(cf.country || "—"), cf.asn == null ? null : Number(cf.asn), String(cf.asOrganization || "—").slice(0, 160), edgeRtt, String(cf.colo || "—")).run();
  return Response.json({ test_id: id, nonce, expires_in: 7200 }, { status: 201, headers: { "cache-control": "no-store" } });
}

async function publish(request, env, client = { ip: clientIp(request), cf: request.cf || {} }) {
  const type = request.headers.get("content-type") || "";
  if (!type.includes("application/x-www-form-urlencoded")) return new Response("Expected form data", { status: 415 });
  const raw = await request.text();
  if (raw.length > 900_000) return new Response("Payload too large", { status: 413 });
  const form = new URLSearchParams(raw);
  const statusBlob = (form.get("test_statuses") || "").slice(0, 16000);
  const metricsBlob = (form.get("metrics") || "").slice(0, 50000);
  const servicesBlob = (form.get("services") || "").slice(0, 50000);
  const terminalReport = (form.get("terminal_report") || "").slice(0, 180000);
  const scores = calculateScores(statusBlob, metricsBlob, servicesBlob);
  const secret = await serverSecret(env);
  const ipHash = await hmac(secret, client.ip);
  const challengeId = form.get("challenge_id") || "";
  const nonce = form.get("nonce") || "";
  let challenge = null;
  if (/^\d{8}$/.test(challengeId) && /^[a-f0-9]{64}$/.test(nonce)) {
    challenge = await env.DB.prepare("SELECT * FROM result_challenges WHERE id=? AND used_at IS NULL AND expires_at > datetime('now')").bind(challengeId).first();
    if (!challenge || challenge.source_ip_hash !== ipHash || challenge.nonce_hash !== await hmac(secret, nonce)) challenge = null;
  }
  const verified = Boolean(challenge);
  let id = verified ? challengeId : resultId();
  if (!verified) for (let attempt = 0; attempt < 7; attempt++) { const exists = await env.DB.prepare("SELECT 1 FROM results WHERE id=?").bind(id).first(); if (!exists) break; id = resultId(); }
  if (verified) {
    const claimed = await env.DB.prepare("UPDATE result_challenges SET used_at=datetime('now') WHERE id=? AND used_at IS NULL").bind(id).run();
    if (!claimed.meta?.changes) return Response.json({ error: "challenge_already_used" }, { status: 409 });
  }
  const country = verified && present(challenge.edge_country) ? challenge.edge_country : form.get("country") || "—";
  const values = [id, new Date().toISOString(), scores.total, scores.grade, scores.network, scores.performance, scores.quality, scores.coverage, country, form.get("city") || "—", (form.get("cpu") || "—").slice(0, 160), (form.get("cores") || "—").slice(0, 16), (form.get("ram") || "—").slice(0, 32), (form.get("ram_type") || "не раскрыт").slice(0, 32), (form.get("disk") || "—").slice(0, 32), (form.get("disk_type") || "не раскрыт").slice(0, 48), (form.get("disk_model") || "не раскрыт").slice(0, 120), (form.get("server_vendor") || "не раскрыт").slice(0, 160), (form.get("report_url") || "").slice(0, 500), (form.get("runner_version") || "unknown").slice(0, 32)];
  await env.DB.prepare("INSERT INTO results(id,created_at,score,grade,network_score,performance_score,quality_score,coverage,country,city,cpu,cores,ram,ram_type,disk,disk_type,disk_model,server_vendor,report_url,runner_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(...values).run();
  const authoritativeAsn = verified && challenge.edge_asn ? `AS${challenge.edge_asn} · ${challenge.edge_org}` : form.get("asn") || "—";
  const details = [id, authoritativeAsn, form.get("os") || "—", form.get("kernel") || "—", form.get("arch") || "—", form.get("virtualization") || "—", form.get("congestion_control") || "—", form.get("qdisc") || "—", form.get("uptime") || "—", form.get("load_avg") || "—", form.get("has_ipv4") === "1" ? 1 : 0, form.get("has_ipv6") === "1" ? 1 : 0, statusBlob, metricsBlob, servicesBlob];
  await env.DB.prepare("INSERT INTO result_details(result_id,asn,os,kernel,arch,virtualization,congestion_control,qdisc,uptime,load_avg,has_ipv4,has_ipv6,test_statuses,metrics,services) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(...details).run();
  await env.DB.prepare("INSERT INTO result_terminal_reports(result_id,content) VALUES(?,?)").bind(id, terminalReport).run();
  const immutableAt = new Date().toISOString();
  const signaturePayload = JSON.stringify({ id, immutableAt, score: scores.total, network: scores.network, performance: scores.performance, quality: scores.quality, coverage: scores.coverage, ipHash, challengeId: verified ? id : null, metrics: await hmac(secret, metricsBlob), services: await hmac(secret, servicesBlob) });
  const signature = await hmac(secret, signaturePayload);
  await env.DB.prepare("INSERT INTO result_security(result_id,verified,verification_level,challenge_id,signature,source_ip_hash,edge_country,edge_asn,edge_org,edge_rtt_ms,edge_colo,external_probe_status,immutable_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(id, verified ? 1 : 0, verified ? "source-bound" : "unverified", verified ? id : null, signature, ipHash, challenge?.edge_country || "—", challenge?.edge_asn ?? null, challenge?.edge_org || "—", challenge?.edge_rtt_ms ?? null, challenge?.edge_colo || "—", verified ? "edge-only" : "not-run", immutableAt).run();
  const pagesExpected = Math.max(0, Math.min(8, Number.parseInt(form.get("pages_expected"), 10) || 0));
  const uploadToken = pagesExpected ? randomHex(24) : "";
  if (pagesExpected) await env.DB.prepare("INSERT INTO secure_upload_tokens(result_id,token_hash,expires_at,expected_count) VALUES(?,?,datetime('now','+10 minutes'),?)").bind(id, await hmac(secret, uploadToken), pagesExpected).run();
  return Response.json({ id, url: `${publicOrigin(request, env)}/test/${id}`, verified, score: scores, upload_token: uploadToken || undefined, upload_expires_in: pagesExpected ? 600 : undefined }, { status: 201, headers: { "cache-control": "no-store" } });
}

async function readAssetForm(request) {
  const limit = 9_000_000;
  if (Number(request.headers.get("content-length")) > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let total = 0, text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) { await reader.cancel(); return null; }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function uploadAsset(request, env, id) {
  if (!(request.headers.get("content-type") || "").includes("application/x-www-form-urlencoded")) return new Response("Expected form data", { status: 415 });
  const raw = await readAssetForm(request);
  if (raw === null) return new Response("Asset too large", { status: 413 });
  const token = raw.match(/(?:^|&)token=([a-f0-9]{48})(?:&|$)/)?.[1];
  if (!token) return new Response("Forbidden", { status: 403 });
  const tokenHash = await hmac(await serverSecret(env), token);
  const access = await env.DB.prepare("SELECT expected_count,uploaded_count FROM secure_upload_tokens WHERE result_id=? AND token_hash=? AND expires_at > datetime('now') AND uploaded_count<expected_count").bind(id, tokenHash).first();
  if (!access) return new Response("Forbidden", { status: 403 });
  const form = new URLSearchParams(raw);
  const position = Number(form.get("position"));
  const svg = form.get("svg") || "";
  if (!Number.isInteger(position) || position < 1 || position > 8 || svg.length > 1_200_000 || !svg.includes("<svg")) return new Response("Invalid asset", { status: 400 });
  const name = (form.get("name") || `Страница ${position}`).slice(0, 80);
  let png, preview;
  try {
    if (form.get("png")) png = await prepareReportPng(env, id, position, svg, form.get("png"), { tokenHash });
    if (form.get("preview_png")) {
      if (position !== 1) return new Response("Preview must accompany the first page", { status: 400 });
      preview = await preparePreviewPng(env, id, form.get("preview_png"), { tokenHash });
    }
  } catch { return new Response("Invalid PNG image", { status: 400 }); }
  const statements = [env.DB.prepare("INSERT INTO result_assets(result_id,position,name,mime,data) SELECT ?,?,?,'image/svg+xml',? FROM secure_upload_tokens WHERE result_id=? AND token_hash=? AND expires_at > datetime('now') AND uploaded_count<expected_count")
    .bind(id, position, name, svg, id, tokenHash)];
  if (png) statements.push(png.statement);
  if (preview) statements.push(preview.statement);
  statements.push(env.DB.prepare("UPDATE secure_upload_tokens SET uploaded_count=uploaded_count+1 WHERE result_id=? AND token_hash=? AND expires_at > datetime('now') AND uploaded_count<expected_count").bind(id, tokenHash));
  statements.push(env.DB.prepare("DELETE FROM secure_upload_tokens WHERE result_id=? AND token_hash=? AND uploaded_count>=expected_count").bind(id, tokenHash));
  let result;
  try { result = await env.DB.batch(statements); }
  catch (failure) {
    if (/constraint|unique|immutable/i.test(String(failure?.message || failure))) return new Response("Asset is immutable", { status: 409 });
    return new Response("Asset storage temporarily unavailable", { status: 503, headers: { "retry-after": "10" } });
  }
  if (!result[0].meta?.changes) return new Response("Forbidden", { status: 403 });
  const complete = Boolean(result[result.length - 1].meta?.changes);
  return Response.json({ ok: true, complete, url: `${publicOrigin(request, env)}/assets/${id}/${position}.svg`, ...(png ? { png_url: `${publicOrigin(request, env)}/assets/${id}/${position}.png` } : {}), ...(preview ? { preview_url: `${publicOrigin(request, env)}/test/${id}/preview.png` } : {}) }, { status: 201 });
}

async function updateRun(request, env) {
  const raw = await request.text();
  if (raw.length > 256) return new Response("Payload too large", { status: 413 });
  const form = new URLSearchParams(raw);
  const id = form.get("id") || "";
  const action = form.get("action") || "ping";
  if (!/^\d{10}-\d{1,8}-\d{1,5}$/.test(id)) return new Response("Invalid run id", { status: 400 });
  if (action === "end") {
    await env.DB.prepare("DELETE FROM active_runs WHERE id=?").bind(id).run();
  } else if (action === "start" || action === "ping") {
    await env.DB.prepare("INSERT INTO active_runs(id,started_at,updated_at) VALUES(?,datetime('now'),datetime('now')) ON CONFLICT(id) DO UPDATE SET updated_at=datetime('now')").bind(id).run();
  } else {
    return new Response("Invalid action", { status: 400 });
  }
  return Response.json({ ok: true });
}

async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);
    if ((request.method === "GET" || request.method === "HEAD") && env.PUBLIC_ORIGIN && url.origin !== publicOrigin(request, env)) {
      return Response.redirect(`${publicOrigin(request, env)}${url.pathname}${url.search}`, 308);
    }
    const asnApi = url.pathname.match(/^\/api\/asn(?:\/([^/]+))?\/?$/);
    if (asnApi) return asnApiResponse(request, env.DB, asnApi[1], publicOrigin(request, env));
    if (["GET", "HEAD"].includes(request.method) && /^\/asn\/[^/]+\/?$/.test(url.pathname)) {
      return asnPageResponse(url, env, request);
    }
    const bannerResponse = await bannerImageResponse(request, env, ctx);
    if (bannerResponse) return bannerResponse;
    const pngResponse = await pngImageResponse(request, env, ctx);
    if (pngResponse) return pngResponse;
    const previewResponse = await previewImageResponse(request, env, ctx);
    if (previewResponse) return previewResponse;
    if (["GET", "HEAD"].includes(request.method) && url.pathname === "/preview.png") return homePreviewResponse(request);
    if (["GET", "HEAD"].includes(request.method) && url.pathname === "/robots.txt") return robotsResponse(env);
    if (["GET", "HEAD"].includes(request.method) && (url.pathname === "/sitemap.xml" || /^\/sitemap-[1-9]\d*\.xml$/.test(url.pathname))) {
      const count = Number((await env.DB.prepare("SELECT COUNT(*) count FROM results").first())?.count || 0);
      if (url.pathname === "/sitemap.xml") return sitemapIndexResponse(env, count);
      const page = Number(url.pathname.match(/^\/sitemap-(\d+)\.xml$/)[1]);
      if (!Number.isSafeInteger(page) || page > Math.max(1, Math.ceil(count / SITEMAP_PAGE_SIZE))) return new Response("Not found", { status: 404 });
      const rows = await env.DB.prepare(SITEMAP_RESULTS_QUERY).bind(SITEMAP_PAGE_SIZE, (page - 1) * SITEMAP_PAGE_SIZE).all();
      return sitemapResponse(env, rows.results || [], { includeHome: page === 1 });
    }
    await ensureRuntimeSchema(env);
    await ensureAdminSchema(env);
    const adminResponse = await handleAdminRequest(request, env);
    if (adminResponse) return adminResponse;
    if (request.method === "GET" && url.pathname === "/admin") {
      return new Response(renderAdminPage(await isAdmin(request, env)), {
        headers: {
          ...headers,
          "content-security-policy": "default-src 'none'; img-src 'self' https: data: blob:; media-src 'self' https: data: blob:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
          "cache-control": "no-store",
          "x-robots-tag": "noindex, nofollow",
        },
      });
    }
    let client;
    if (request.method === "POST" && (/^\/api\/(?:runs|challenges|results)$/.test(url.pathname) || /^\/api\/results\/\d{8}\/assets$/.test(url.pathname))) {
      const forwarded = await legacyClientContext(request, env);
      if (forwarded instanceof Response) return forwarded;
      request = forwarded.request;
      client = forwarded.context;
    }
    if (["GET", "HEAD"].includes(request.method) && url.pathname === "/favicon.svg") {
      return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#78cf87"/><path d="M42 20H27a8 8 0 0 0 0 16h10a5 5 0 0 1 0 10H20" fill="none" stroke="#0d0f0e" stroke-width="7" stroke-linecap="round"/></svg>', { headers: { "content-type": "image/svg+xml", "cache-control": "public,max-age=86400" } });
    }
    if (request.method === "POST" && url.pathname === "/api/runs") return updateRun(request, env);
    if (request.method === "POST" && url.pathname === "/api/challenges") return createChallenge(request, env, client);
    if (request.method === "POST" && url.pathname === "/api/results") return publish(request, env, client);
    const assetUpload = url.pathname.match(/^\/api\/results\/(\d{8})\/assets$/);
    if (request.method === "POST" && assetUpload) return uploadAsset(request, env, assetUpload[1]);
    const assetMatch = url.pathname.match(/^\/assets\/(\d{8})\/(\d+)\.svg$/);
    if (["GET", "HEAD"].includes(request.method) && assetMatch) {
      const asset = await env.DB.prepare("SELECT data FROM result_assets WHERE result_id=? AND position=?").bind(assetMatch[1], assetMatch[2]).first();
      return asset ? new Response(asset.data, { headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:" } }) : new Response("Not found", { status: 404 });
    }
    const match = url.pathname.match(/^\/test\/(\d{8})$/);
    if (["GET", "HEAD"].includes(request.method) && match) {
      await ensurePngSchema(env);
      const [row, assets, banners, preview] = await Promise.all([
        env.DB.prepare("SELECT r.*,d.*,t.content terminal_report,s.verified,s.verification_level,s.signature,s.edge_country,s.edge_asn,s.edge_org,s.edge_rtt_ms,s.edge_colo,s.external_probe_status,s.immutable_at FROM results r LEFT JOIN result_details d ON d.result_id=r.id LEFT JOIN result_terminal_reports t ON t.result_id=r.id LEFT JOIN result_security s ON s.result_id=r.id WHERE r.id=?").bind(match[1]).first(),
        env.DB.prepare("SELECT a.position,a.name,p.result_id IS NOT NULL has_png FROM result_assets a LEFT JOIN result_png_assets p ON p.result_id=a.result_id AND p.position=a.position WHERE a.result_id=? ORDER BY a.position").bind(match[1]).all(),
        publicBanners(env),
        env.DB.prepare("SELECT result_id FROM result_png_previews WHERE result_id=?").bind(match[1]).first(),
      ]);
      return row ? new Response(renderResult(row, assets.results || [], banners, env, Boolean(preview), url.searchParams.get("view")), { headers: reportHeaders }) : new Response("Result not found", { status: 404 });
    }
    if (["GET", "HEAD"].includes(request.method) && url.pathname === "/") {
      await env.DB.prepare("DELETE FROM active_runs WHERE updated_at < datetime('now','-45 minutes')").run();
      const [query, activeQuery, stars, stats, banners] = await Promise.all([
        env.DB.prepare("SELECT r.id,r.created_at,r.score,r.grade,r.country,r.city,r.cpu,r.cores,r.ram,r.ram_type,r.disk,r.disk_type,r.server_vendor,COALESCE(s.verified,0) verified,p.pinned_at FROM results r LEFT JOIN result_security s ON s.result_id=r.id LEFT JOIN result_pins p ON p.result_id=r.id ORDER BY (p.pinned_at IS NOT NULL) DESC,p.pinned_at DESC,r.created_at DESC LIMIT 30").all(),
        env.DB.prepare("SELECT id,started_at,updated_at FROM active_runs ORDER BY updated_at DESC LIMIT 30").all(),
        githubStars(),
        env.DB.prepare("SELECT (SELECT COUNT(*) FROM results) total,(SELECT COUNT(*) FROM result_security WHERE verified=1) verified,(SELECT COUNT(*) FROM results WHERE date(created_at)=date('now')) today,(SELECT COUNT(*) FROM active_runs) active").first(),
        publicBanners(env),
      ]);
      return new Response(renderHome(query.results || [], stars, stats || {}, activeQuery.results || [], banners, env), { headers });
    }
    return new Response("Not found", { status: 404 });
}

let homePreviewPromise;
async function homePreviewResponse(request) {
  homePreviewPromise ||= (async () => {
    const { bytes, width, height } = parsePng(homePreviewData);
    if (width !== 1200 || height !== 630) throw new Error("Invalid site preview dimensions");
    const hash = bytesHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
    return { bytes, etag: '"' + hash + '"' };
  })();
  const { bytes, etag } = await homePreviewPromise;
  const imageHeaders = { "content-type": "image/png", "content-length": String(bytes.byteLength), "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff", etag };
  const matches = (request.headers.get("if-none-match") || "").split(",").some((value) => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag);
  return new Response(request.method === "HEAD" || matches ? null : bytes, { status: matches ? 304 : 200, headers: imageHeaders });
}

export default {
  async fetch(request, env, ctx) {
    const response = await handleRequest(request, env, ctx);
    const responseHeaders = new Headers(response.headers);
    const path = new URL(request.url).pathname;
    const isHtml = (responseHeaders.get("content-type") || "").includes("text/html");
    if (isHtml || path.startsWith("/api/") || response.status >= 400) responseHeaders.set("x-robots-tag", seoRobots(path, response.status));
    const publicAsn = path.startsWith("/api/asn/") && response.status === 200;
    if ((path.startsWith("/api/") && !publicAsn) || response.status >= 400) responseHeaders.set("cache-control", "no-store");
    return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, statusText: response.statusText, headers: responseHeaders });
  },
};
