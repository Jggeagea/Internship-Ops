#!/usr/bin/env node

/**
 * scan-boards.mjs — Regional job-board scanner (Playwright-backed).
 *
 * Some regional boards (Bayt) are Cloudflare-protected — direct fetch
 * returns "Just a moment...". This script uses Playwright (already a
 * dep for PDF gen) to render the page, wait for the job list, and
 * extract cards. Slower than direct-API scanners (~5-10s per query)
 * but works against modern anti-bot setups.
 *
 * Mirrors scan.mjs / scan-linkedin.mjs output contract: appends new
 * entries to data/pipeline.md + data/scan-history.tsv.
 *
 * Usage:
 *   node scan-boards.mjs                      # all enabled boards
 *   node scan-boards.mjs --dry-run            # preview, no writes
 *   node scan-boards.mjs --board "Bayt UAE"   # one board only
 *
 * Config: portals.yml → regional_boards: [...]
 *
 * Currently supported parsers:
 *   - bayt        ✅ Cloudflare-protected, Playwright handles it
 *
 * Documented gaps (need paid stealth proxy or alt source):
 *   - indeed-uae  ⛔ Cloudflare detects headless Playwright
 *   - gulftalent  ⛔ Access Denied immediately
 *   - naukrigulf  ⛔ HTTP/2 protocol error from Playwright
 */

import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  mkdirSync,
} from 'fs';
import yaml from 'js-yaml';
import { chromium } from 'playwright';

const PORTALS_PATH = 'portals.yml';
const SCAN_HISTORY_PATH = 'data/scan-history.tsv';
const PIPELINE_PATH = 'data/pipeline.md';
const APPLICATIONS_PATH = 'data/applications.md';

const NAV_TIMEOUT_MS = 25_000;
const SETTLE_MS = 2500;
const DELAY_BETWEEN_QUERIES_MS = 1500;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const boardFlag = args.indexOf('--board');
const onlyBoard = boardFlag !== -1 ? args[boardFlag + 1] : null;

// ── Config ──────────────────────────────────────────────────────────

const portals = yaml.load(readFileSync(PORTALS_PATH, 'utf8'));
let boards = portals.regional_boards || [];
boards = boards.filter((b) => b.enabled !== false);
if (onlyBoard) boards = boards.filter((b) => b.name === onlyBoard);

if (!boards.length) {
  console.log(
    onlyBoard
      ? `No regional board named "${onlyBoard}".`
      : 'No regional boards configured. Add to portals.yml under `regional_boards:`.'
  );
  process.exit(0);
}

const titleFilter = portals.title_filter || { positive: [], negative: [] };

// ── Dedup ───────────────────────────────────────────────────────────

const seen = new Set();
if (existsSync(SCAN_HISTORY_PATH)) {
  for (const line of readFileSync(SCAN_HISTORY_PATH, 'utf8').split('\n').slice(1)) {
    const url = line.split('\t')[0];
    if (url) seen.add(url);
  }
}
if (existsSync(PIPELINE_PATH)) {
  const text = readFileSync(PIPELINE_PATH, 'utf8');
  for (const m of text.matchAll(/- \[[ x!]\][^\n]*?(https?:\/\/\S+)/g)) {
    seen.add(m[1]);
  }
}
if (existsSync(APPLICATIONS_PATH)) {
  for (const m of readFileSync(APPLICATIONS_PATH, 'utf8').matchAll(/https?:\/\/[^\s|)]+/g)) {
    seen.add(m[0]);
  }
}

// ── Filter ──────────────────────────────────────────────────────────

function passesTitle(title) {
  const t = String(title || '').toLowerCase();
  for (const neg of titleFilter.negative || []) {
    if (t.includes(String(neg).toLowerCase())) return false;
  }
  if (!titleFilter.positive || !titleFilter.positive.length) return true;
  for (const pos of titleFilter.positive) {
    if (t.includes(String(pos).toLowerCase())) return true;
  }
  return false;
}

// ── Per-board parsers (run inside page.evaluate) ────────────────────

const PARSERS = {
  /**
   * Bayt: each job sits in <li class="has-pointer-d">. The anchor with
   * /jobs/.../{id}/ carries the URL; sibling elements carry company,
   * location, and posted-date strings.
   */
  bayt: async (page) => {
    return await page.evaluate(() => {
      const out = [];
      document.querySelectorAll('li.has-pointer-d').forEach((li) => {
        const a = li.querySelector('a[href*="/jobs/"]');
        if (!a) return;
        const heading = li.querySelector('h2, h3, .job-title, [data-job-title]');
        const title = heading ? heading.textContent.trim() : '';
        if (!title) return;

        // Company name — Bayt uses small heading or link near the title
        const companyEl =
          li.querySelector('.jb-company, [data-company-name]') ||
          Array.from(li.querySelectorAll('a, span')).find((el) =>
            /(?:co\.|company|inc|llc|ltd|group|fz-llc)/i.test(el.textContent || '')
          );
        const company = companyEl ? companyEl.textContent.trim() : '';

        // Location — common selectors
        const locEl = li.querySelector('[data-location], .t-mute, .t-small');
        const location = locEl ? locEl.textContent.trim().slice(0, 60) : '';

        const dateEl = li.querySelector('time, [datetime]');
        const posted = dateEl
          ? dateEl.getAttribute('datetime') || dateEl.textContent.trim()
          : '';

        const href = a.getAttribute('href');
        const url = href.startsWith('http') ? href : 'https://www.bayt.com' + href;

        out.push({ url: url.split('?')[0], title, company, location, posted });
      });
      return out;
    });
  },
};

// ── Scrape one board ────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function scrapeBoard(browser, board) {
  const parser = PARSERS[board.parser];
  if (!parser) {
    console.warn(`  ⚠ no parser for "${board.parser}" — skipping`);
    return [];
  }

  // Fresh context per board so cookies/anti-bot trackers don't carry over.
  const ctx = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
  });

  const url = board.url;
  if (!url) {
    console.warn(`  ⚠ board "${board.name}" has no \`url\` — skipping`);
    await ctx.close();
    return [];
  }

  const page = await ctx.newPage();
  let collected = [];
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    await page.waitForTimeout(SETTLE_MS);

    const html = await page.content();
    if (/just a moment|cf-challenge|access denied|security check/i.test(html)) {
      console.log(`  ⛔ blocked (anti-bot wall)`);
      return [];
    }

    const jobs = await parser(page);
    console.log(`  fetched ${jobs.length} job(s)`);
    collected = jobs.map((j) => ({ ...j, source: board.parser, board: board.name }));
  } catch (e) {
    console.log(`  ⚠ ${e.message.slice(0, 100)}`);
  } finally {
    await page.close();
    await ctx.close();
  }

  return collected;
}

// ── Run ─────────────────────────────────────────────────────────────

const today = new Date().toISOString().slice(0, 10);
const stats = { boards: 0, queries: 0, fetched: 0, filteredOut: 0, alreadySeen: 0, added: 0 };
const collected = [];

console.log(`Launching Playwright (Chromium headless)...`);
const browser = await chromium.launch({ headless: true });

try {
  for (const board of boards) {
    console.log(`\n→ ${board.name}  [${board.parser}]`);
    const jobs = await scrapeBoard(browser, board);
    stats.boards++;
    stats.queries++;
    stats.fetched += jobs.length;

    for (const job of jobs) {
      if (!passesTitle(job.title)) {
        stats.filteredOut++;
        continue;
      }
      if (seen.has(job.url)) {
        stats.alreadySeen++;
        continue;
      }
      seen.add(job.url);
      collected.push(job);
      stats.added++;
    }
    // Polite pause between boards to dodge anti-bot escalation.
    await sleep(DELAY_BETWEEN_QUERIES_MS * 2);
  }
} finally {
  await browser.close();
}

// ── Write ───────────────────────────────────────────────────────────

function appendToPipeline(entries) {
  if (!entries.length) return;
  mkdirSync('data', { recursive: true });
  let text = existsSync(PIPELINE_PATH)
    ? readFileSync(PIPELINE_PATH, 'utf8')
    : '# Pipeline — Pending Offers\n\n## Pending\n';

  // Group by source for the heading
  const bySource = {};
  for (const e of entries) (bySource[e.source] ||= []).push(e);

  let block = '';
  for (const [src, items] of Object.entries(bySource)) {
    block += `\n### ${src} auto-scrape — ${today}\n\n`;
    block += items
      .map(
        (e) =>
          `- [ ] ${e.url} | ${e.company || '(unknown)'} | ${e.title}${
            e.location ? ` — ${e.location}` : ''
          } (${e.source})`
      )
      .join('\n');
    block += '\n';
  }

  const pendingIdx = text.indexOf('## Pending');
  if (pendingIdx !== -1) {
    const nextSection = text.indexOf('\n## ', pendingIdx + 1);
    const insertAt = nextSection === -1 ? text.length : nextSection;
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  } else {
    text = text.trimEnd() + '\n' + block;
  }

  if (dryRun) {
    console.log(`[dry] would append ${entries.length} entries to ${PIPELINE_PATH}`);
    return;
  }
  writeFileSync(PIPELINE_PATH, text, 'utf8');
}

function appendToScanHistory(entries) {
  if (!entries.length) return;
  if (!existsSync(SCAN_HISTORY_PATH)) {
    mkdirSync('data', { recursive: true });
    writeFileSync(
      SCAN_HISTORY_PATH,
      'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\n',
      'utf8'
    );
  }
  const lines =
    entries
      .map(
        (e) =>
          `${e.url}\t${today}\t${e.source}\t${(e.title || '').replace(/\t/g, ' ')}\t${(e.company || '').replace(/\t/g, ' ')}\tadded`
      )
      .join('\n') + '\n';
  if (dryRun) {
    console.log(`[dry] would append ${entries.length} rows to ${SCAN_HISTORY_PATH}`);
    return;
  }
  appendFileSync(SCAN_HISTORY_PATH, lines, 'utf8');
}

appendToPipeline(collected);
appendToScanHistory(collected);

console.log(`\n${dryRun ? '[dry-run] ' : ''}✓ Regional-boards scan complete`);
console.log(`  Boards:       ${stats.boards}`);
console.log(`  Queries:      ${stats.queries}`);
console.log(`  Fetched:      ${stats.fetched}`);
console.log(`  Filtered out: ${stats.filteredOut} (title rules)`);
console.log(`  Already seen: ${stats.alreadySeen}`);
console.log(`  Added:        ${stats.added}`);

if (collected.length && !dryRun) {
  console.log(`\nNew entries appended to:`);
  console.log(`  ${PIPELINE_PATH}`);
  console.log(`  ${SCAN_HISTORY_PATH}`);
}
