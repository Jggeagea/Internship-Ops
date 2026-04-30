#!/usr/bin/env node

/**
 * scan-linkedin.mjs — LinkedIn job feed scanner
 *
 * Hits LinkedIn's public `seeMoreJobPostings/search` HTML endpoint
 * (no auth required, same path used by OSS LinkedIn job scrapers).
 * Parses job cards, applies the existing title_filter from portals.yml,
 * dedups against scan-history.tsv, and appends new entries to pipeline.md.
 *
 * Mirrors scan.mjs's output contract — feeds the same downstream tooling.
 * Lives outside scan.mjs to keep the system-layer untouched.
 *
 * Usage:
 *   node scan-linkedin.mjs                # full scan, write results
 *   node scan-linkedin.mjs --dry-run      # preview, no writes
 *   node scan-linkedin.mjs --search Dubai # run a single named search
 *
 * Config: portals.yml → linkedin_searches: [...]
 */

import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  mkdirSync,
} from 'fs';
import yaml from 'js-yaml';

const PORTALS_PATH = 'portals.yml';
const SCAN_HISTORY_PATH = 'data/scan-history.tsv';
const PIPELINE_PATH = 'data/pipeline.md';
const APPLICATIONS_PATH = 'data/applications.md';

const FETCH_TIMEOUT_MS = 15_000;
const REQUEST_DELAY_MS = 1500;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const searchFlag = args.indexOf('--search');
const onlySearch = searchFlag !== -1 ? args[searchFlag + 1] : null;

// ── Config ──────────────────────────────────────────────────────────

const portals = yaml.load(readFileSync(PORTALS_PATH, 'utf8'));
let searches = portals.linkedin_searches || [];
searches = searches.filter((s) => s.enabled !== false);
if (onlySearch) searches = searches.filter((s) => s.name === onlySearch);

if (!searches.length) {
  console.log(
    onlySearch
      ? `No LinkedIn search named "${onlySearch}".`
      : 'No LinkedIn searches configured. Add to portals.yml under `linkedin_searches:`.'
  );
  process.exit(0);
}

const titleFilter = portals.title_filter || { positive: [], negative: [] };

// ── Dedup ───────────────────────────────────────────────────────────

const seen = new Set();
if (existsSync(SCAN_HISTORY_PATH)) {
  const lines = readFileSync(SCAN_HISTORY_PATH, 'utf8').split('\n');
  for (const line of lines.slice(1)) {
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
  const text = readFileSync(APPLICATIONS_PATH, 'utf8');
  for (const m of text.matchAll(/https?:\/\/[^\s|)]+/g)) seen.add(m[0]);
}

// ── Filter ──────────────────────────────────────────────────────────

function passesTitle(title) {
  const t = title.toLowerCase();
  for (const neg of titleFilter.negative || []) {
    if (t.includes(String(neg).toLowerCase())) return false;
  }
  if (!titleFilter.positive || !titleFilter.positive.length) return true;
  for (const pos of titleFilter.positive) {
    if (t.includes(String(pos).toLowerCase())) return true;
  }
  return false;
}

// ── Fetcher ─────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchLinkedIn(keywords, location, geoId) {
  const params = new URLSearchParams({ keywords, location, start: '0' });
  if (geoId) params.set('geoId', String(geoId));
  const url = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?${params}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      console.warn(`  ⚠ HTTP ${res.status}`);
      return { jobs: [], status: res.status };
    }
    const html = await res.text();
    return { jobs: parseHtml(html), status: 200 };
  } catch (e) {
    console.warn(`  ⚠ ${e.message}`);
    return { jobs: [], status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

// ── Parser (regex on LinkedIn's public job-card HTML) ───────────────

function decodeHtml(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseHtml(html) {
  const cards = html.split(/<li[^>]*>/i).slice(1);
  const jobs = [];
  for (const card of cards) {
    const urn = card.match(/data-entity-urn="urn:li:jobPosting:(\d+)"/);
    const link = card.match(
      /<a[^>]*class="[^"]*base-card__full-link[^"]*"[^>]*href="([^"]+)"/
    );
    const title = card.match(
      /<h3[^>]*class="[^"]*base-search-card__title[^"]*"[^>]*>([\s\S]*?)<\/h3>/
    );
    const company = card.match(
      /<h4[^>]*class="[^"]*base-search-card__subtitle[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/
    );
    const loc = card.match(
      /<span[^>]*class="[^"]*job-search-card__location[^"]*"[^>]*>([\s\S]*?)<\/span>/
    );
    const date = card.match(/<time[^>]*datetime="([^"]+)"/);

    if (!link || !title || !company) continue;
    const cleanUrl = link[1].split('?')[0];
    const job = {
      job_id: urn ? urn[1] : null,
      url: cleanUrl,
      title: decodeHtml(title[1]),
      company: decodeHtml(company[1]),
      location: loc ? decodeHtml(loc[1]) : '',
      posted: date ? date[1] : '',
    };
    if (job.url && job.title && job.company) jobs.push(job);
  }
  return jobs;
}

// ── Run ─────────────────────────────────────────────────────────────

const today = new Date().toISOString().slice(0, 10);
const collected = [];
const stats = {
  searches: 0,
  fetched: 0,
  filteredOut: 0,
  alreadySeen: 0,
  added: 0,
  blocked: 0,
};

for (const search of searches) {
  console.log(`\n→ ${search.name}  (${search.location || 'no location'})`);
  const kws = Array.isArray(search.keywords)
    ? search.keywords
    : [String(search.keywords || '')];

  for (const kw of kws) {
    const { jobs, status } = await fetchLinkedIn(
      kw,
      search.location || '',
      search.geo_id
    );
    stats.searches++;
    if (status === 429 || status === 403) stats.blocked++;
    stats.fetched += jobs.length;
    console.log(`  "${kw}": ${jobs.length} job(s)`);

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
      collected.push({ ...job, search: search.name, keyword: kw });
      stats.added++;
    }

    await sleep(REQUEST_DELAY_MS);
  }
}

// ── Write ───────────────────────────────────────────────────────────

function appendToPipeline(entries) {
  if (!entries.length) return;
  mkdirSync('data', { recursive: true });
  let text = existsSync(PIPELINE_PATH)
    ? readFileSync(PIPELINE_PATH, 'utf8')
    : '# Pipeline — Pending Offers\n\n## Pending\n';

  const sectionTitle = `### LinkedIn auto-scrape — ${today}`;
  const block =
    '\n' +
    sectionTitle +
    '\n\n' +
    entries
      .map(
        (e) =>
          `- [ ] ${e.url} | ${e.company} | ${e.title}${
            e.location ? ` — ${e.location}` : ''
          } (linkedin)`
      )
      .join('\n') +
    '\n';

  // Insert after "## Pending" if present, else append at end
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
          `${e.url}\t${today}\tlinkedin\t${e.title.replace(/\t/g, ' ')}\t${e.company.replace(/\t/g, ' ')}\tadded`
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

console.log(`\n${dryRun ? '[dry-run] ' : ''}✓ LinkedIn scan complete`);
console.log(`  Searches:     ${stats.searches}`);
console.log(`  Fetched:      ${stats.fetched}`);
console.log(`  Filtered out: ${stats.filteredOut} (title rules)`);
console.log(`  Already seen: ${stats.alreadySeen}`);
console.log(`  Added:        ${stats.added}`);
if (stats.blocked) {
  console.log(`  ⚠ Blocked:    ${stats.blocked} request(s) (HTTP 403/429 — rate limited)`);
}

if (collected.length && !dryRun) {
  console.log(`\nNew LinkedIn entries appended to:`);
  console.log(`  ${PIPELINE_PATH}`);
  console.log(`  ${SCAN_HISTORY_PATH}`);
  console.log(`\nNext: run \`npm run sync\` (or \`/career-ops batch\` to evaluate).`);
}
