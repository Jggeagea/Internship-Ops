#!/usr/bin/env node

/**
 * sync-to-vault.mjs — One-way mirror: engine → L.I.F.E OS Obsidian vault.
 *
 * Mirrors the user-facing artifacts of the career-ops engine into the
 * Obsidian vault so Joe can browse the campaign inside Obsidian without
 * leaving his second-brain workspace.
 *
 *   data/applications.md  → vault/Synced/[C] Applications.md
 *   data/pipeline.md      → vault/Synced/[C] Pipeline.md
 *   reports/*.md          → vault/Synced/Evaluations/*.md  (Obsidian frontmatter prepended)
 *
 * Source of truth stays in the engine. The vault copy is read-only —
 * editing it does nothing because the next sync overwrites.
 *
 * Usage:
 *   node sync-to-vault.mjs                # full sync
 *   node sync-to-vault.mjs --dry-run      # preview, no writes
 */

import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import yaml from 'js-yaml';

const VAULT_ROOT = 'C:/Users/jggea/Documents/Claude/Projects/L.I.F.E OS';
const VAULT_PROJECT = join(VAULT_ROOT, '02 Focus Mode/Work/Internship Ops');
const VAULT_SYNCED = join(VAULT_PROJECT, 'Synced');
const VAULT_EVALS = join(VAULT_SYNCED, 'Evaluations');
const VAULT_DAILY = join(VAULT_ROOT, '01 Daily Logs');
const META_PATH = 'data/applications-meta.json';
const CSV_PATH = 'output/applications-tracker.csv';
const PORTALS_PATH = 'portals.yml';
const PIPELINE_PATH = 'data/pipeline.md';
const SCAN_HISTORY_PATH = 'data/scan-history.tsv';
const DAY_MS = 24 * 60 * 60 * 1000;
const FOLLOWUP_DAYS = 7;
const REVIEW_QUEUE_LIMIT = 20;

const dryRun = process.argv.includes('--dry-run');

if (!existsSync(VAULT_PROJECT)) {
  console.error(`✗ Vault path not found: ${VAULT_PROJECT}`);
  console.error(`  Edit VAULT_PROJECT in this file or create the folder.`);
  process.exit(1);
}

mkdirSync(VAULT_SYNCED, { recursive: true });
mkdirSync(VAULT_EVALS, { recursive: true });

function write(path, content) {
  if (dryRun) {
    console.log(`[dry] would write ${path} (${content.length} bytes)`);
    return;
  }
  writeFileSync(path, content, 'utf8');
}

function frontmatter(extras = {}) {
  const lines = ['---'];
  lines.push(`synced_at: ${new Date().toISOString()}`);
  lines.push(`source: engine`);
  for (const [k, v] of Object.entries(extras)) {
    lines.push(`${k}: ${v}`);
  }
  lines.push(`tags: [internship-ops, synced]`);
  lines.push('---', '');
  return lines.join('\n');
}

function parseReportHeader(content) {
  const out = {};
  const score = content.match(/\*\*Score:\*\*\s*([\d.]+)\s*\/\s*5/i);
  if (score) out.score = score[1];
  const url = content.match(/\*\*URL:\*\*\s*(\S+)/i);
  if (url) out.url = url[1];
  const legit = content.match(/\*\*Legitimacy:\*\*\s*([^\n]+)/i);
  if (legit) out.legitimacy = `"${legit[1].trim()}"`;
  const title = content.match(/^#\s+(.+)$/m);
  if (title) out.title = `"${title[1].replace(/"/g, "'").trim()}"`;
  return out;
}

// 1. applications.md
const apps = readFileSync('data/applications.md', 'utf8');
write(
  join(VAULT_SYNCED, '[C] Applications.md'),
  frontmatter({ type: 'tracker' }) +
    '> **Auto-synced from engine.** Source of truth: `C:/Users/jggea/Documents/Work/Internship Ops/data/applications.md`. Edit there, not here.\n\n' +
    apps
);

// 2. pipeline.md
const pipeline = readFileSync('data/pipeline.md', 'utf8');
write(
  join(VAULT_SYNCED, '[C] Pipeline.md'),
  frontmatter({ type: 'pipeline' }) +
    '> **Auto-synced from engine.** Source of truth: `C:/Users/jggea/Documents/Work/Internship Ops/data/pipeline.md`.\n\n' +
    pipeline
);

// 3. reports/*.md
const reportFiles = readdirSync('reports').filter((f) => f.endsWith('.md'));
let reportCount = 0;

for (const f of reportFiles) {
  const content = readFileSync(join('reports', f), 'utf8');
  const meta = parseReportHeader(content);
  const extras = { type: 'evaluation', ...meta };
  const dateMatch = f.match(/(\d{4}-\d{2}-\d{2})\.md$/);
  if (dateMatch) extras.eval_date = dateMatch[1];
  const idMatch = f.match(/^(\d{3})-/);
  if (idMatch) extras.report_id = idMatch[1];

  write(join(VAULT_EVALS, f), frontmatter(extras) + content);
  reportCount++;
}

// 4. Compute campaign stats and refresh the Status Hub auto-block (U0.2)
const HUB_PATH = join(VAULT_PROJECT, '[C] Status Hub.md');
const CANONICAL_STATES = [
  'Evaluated', 'Applied', 'Responded', 'Interview',
  'Offer', 'Rejected', 'Discarded', 'SKIP'
];

function parseApplicationsTable(md) {
  const rows = [];
  for (const line of md.split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    if (line.match(/^\s*\|[\s\-:|]+\|\s*$/)) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 6) continue;
    if (cells[0] === '#' || isNaN(parseInt(cells[0], 10))) continue;
    const [num, date, company, role, scoreRaw, status, , , notes] = cells;
    const sm = scoreRaw && scoreRaw.match(/([\d.]+)/);
    rows.push({
      num: parseInt(num, 10),
      date,
      company,
      role,
      score: sm ? parseFloat(sm[1]) : null,
      status: (status || '').replace(/\*\*/g, '').trim(),
      notes: notes || '',
    });
  }
  return rows;
}

function parseScanHistory(tsv) {
  const lines = tsv.split('\n').filter((l) => l && !l.startsWith('url\t'));
  if (!lines.length) return { count: 0, lastDate: null, lastPortal: null };
  const last = lines[lines.length - 1].split('\t');
  return { count: lines.length, lastDate: last[1] || null, lastPortal: last[2] || null };
}

function loadFirstSeenMap() {
  if (!existsSync(SCAN_HISTORY_PATH)) return new Map();
  const map = new Map();
  for (const line of readFileSync(SCAN_HISTORY_PATH, 'utf8').split('\n')) {
    if (!line || line.startsWith('url\t')) continue;
    const [url, firstSeen] = line.split('\t');
    if (url && firstSeen && !map.has(url)) map.set(url, firstSeen);
  }
  return map;
}

function inferSource(url) {
  if (url.includes('linkedin.com')) return 'linkedin';
  if (url.includes('bayt.com')) return 'bayt';
  if (url.includes('greenhouse.io')) return 'greenhouse';
  if (url.includes('ashbyhq.com')) return 'ashby';
  if (url.includes('lever.co')) return 'lever';
  if (url.includes('workday')) return 'workday';
  return 'other';
}

const KNOWN_SOURCES = new Set([
  'linkedin', 'bayt', 'greenhouse', 'ashby', 'lever', 'workday', 'gulftalent', 'naukrigulf', 'indeed',
]);

function parsePipelinePending(md) {
  const out = [];
  for (const line of md.split('\n')) {
    const m = line.match(/^- \[ \]\s+(https?:\/\/\S+)\s*\|\s*([^|]+?)\s*\|\s*(.+?)\s*$/);
    if (!m) continue;
    let [, url, company, rest] = m;
    company = company.trim();
    let source = '';
    const srcMatch = rest.match(/\s*\(([a-z][a-z0-9-]*)\)\s*$/i);
    if (srcMatch && KNOWN_SOURCES.has(srcMatch[1].toLowerCase())) {
      source = srcMatch[1].toLowerCase();
      rest = rest.slice(0, srcMatch.index).trim();
    } else {
      source = inferSource(url);
    }
    let title = rest;
    let location = '';
    const dashIdx = rest.lastIndexOf(' — ');
    if (dashIdx !== -1) {
      title = rest.slice(0, dashIdx).trim();
      location = rest.slice(dashIdx + 3).trim();
    }
    out.push({ url, company, title, location, source });
  }
  return out;
}

function loadTitleFilter() {
  if (!existsSync(PORTALS_PATH)) return { positive: [], negative: [] };
  try {
    const portals = yaml.load(readFileSync(PORTALS_PATH, 'utf8'));
    return portals?.title_filter || { positive: [], negative: [] };
  } catch {
    return { positive: [], negative: [] };
  }
}

function quickFit(title, titleFilter) {
  const t = String(title || '').toLowerCase();
  for (const pos of titleFilter.positive || []) {
    if (t.includes(String(pos).toLowerCase())) return pos;
  }
  return null;
}

function relativeDate(iso, now = new Date()) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (isNaN(t)) return null;
  const days = Math.floor((now - t) / DAY_MS);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

function countBySource(pending) {
  const counts = {};
  for (const p of pending) counts[p.source] = (counts[p.source] || 0) + 1;
  return counts;
}

function pickReviewQueue(pending, firstSeen, limit = REVIEW_QUEUE_LIMIT) {
  const decorated = pending.map((p, i) => ({
    ...p,
    firstSeen: firstSeen.get(p.url) || null,
    fileOrder: i,
  }));
  // Bucket by source, sort each bucket newest-first.
  const buckets = new Map();
  for (const e of decorated) {
    if (!buckets.has(e.source)) buckets.set(e.source, []);
    buckets.get(e.source).push(e);
  }
  for (const arr of buckets.values()) {
    arr.sort((a, b) => {
      if (a.firstSeen && b.firstSeen && a.firstSeen !== b.firstSeen) {
        return b.firstSeen.localeCompare(a.firstSeen);
      }
      if (a.firstSeen && !b.firstSeen) return -1;
      if (!a.firstSeen && b.firstSeen) return 1;
      return b.fileOrder - a.fileOrder;
    });
  }
  // Round-robin across sources until we hit the limit.
  const sources = [...buckets.keys()];
  const picked = [];
  while (picked.length < limit) {
    let progressed = false;
    for (const src of sources) {
      if (picked.length >= limit) break;
      const next = buckets.get(src).shift();
      if (next) {
        picked.push(next);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  // Group by source for visual diversity in the rendered queue.
  picked.sort((a, b) => a.source.localeCompare(b.source) || a.fileOrder - b.fileOrder);
  return picked;
}

function renderReviewQueue(queue, titleFilter) {
  const ts = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const out = [];
  out.push('# Review Queue — Internship Ops');
  out.push('');
  out.push(`*Auto-generated ${ts} · top ${queue.length} unevaluated entries, balanced by source.*`);
  out.push('');
  out.push('> Glance card → one tap. **Evaluate** runs `/career-ops {url}`. **Skip** marks the line `- [!]` in `data/pipeline.md` so it stops showing here.');
  out.push('');
  if (!queue.length) {
    out.push('_Inbox zero — no unevaluated entries. Run `npm run scan:all` to refill._');
    return out.join('\n');
  }
  queue.forEach((entry, idx) => {
    const n = idx + 1;
    const company = entry.company && entry.company !== '(unknown)' ? entry.company : 'Unknown company';
    const title = entry.title || 'Untitled role';
    const matched = quickFit(title, titleFilter);
    const posted = relativeDate(entry.firstSeen);
    const tags = [`\`${entry.source}\``];
    if (entry.location) tags.push(`\`${entry.location}\``);
    if (posted) tags.push(`\`posted ${posted}\``);
    out.push(`### #${n} — ${company} · ${title}`);
    out.push('');
    out.push(tags.join(' '));
    out.push('');
    out.push(
      matched
        ? `> Quick fit: matches "${matched}" — score TBD pending evaluation`
        : `> Quick fit: no positive keyword matched — likely filtered upstream`
    );
    out.push('');
    out.push(`- [ ] **Evaluate** → \`/career-ops ${entry.url}\``);
    out.push(`- [ ] **Skip** → mark this line \`- [!]\` in \`data/pipeline.md\``);
    out.push('');
  });
  return out.join('\n');
}

function readMeta() {
  if (!existsSync(META_PATH)) return {};
  try {
    const raw = JSON.parse(readFileSync(META_PATH, 'utf8'));
    return raw.entries || {};
  } catch {
    return {};
  }
}

function daysBetween(isoDate, now = new Date()) {
  if (!isoDate) return null;
  const t = Date.parse(isoDate);
  if (isNaN(t)) return null;
  return Math.floor((now - t) / DAY_MS);
}

function computeStats() {
  const meta = readMeta();
  const apps = parseApplicationsTable(readFileSync('data/applications.md', 'utf8'));
  for (const app of apps) {
    const m = meta[String(app.num)] || {};
    app.applied = m.applied || null;
    app.deadline = m.deadline || null;
    app.channel = m.channel || null;
    app.followUpSent = m.follow_up_sent || null;
    app.daysSinceApplied = daysBetween(app.applied);
    app.daysToDeadline = app.deadline ? daysBetween(new Date().toISOString().slice(0, 10)) - daysBetween(app.deadline) : null;
    app.followUpDue =
      app.status === 'Applied' &&
      app.daysSinceApplied !== null &&
      app.daysSinceApplied >= FOLLOWUP_DAYS &&
      !app.followUpSent;
  }

  const scan = existsSync(SCAN_HISTORY_PATH)
    ? parseScanHistory(readFileSync(SCAN_HISTORY_PATH, 'utf8'))
    : { count: 0, lastDate: null, lastPortal: null };

  const pending = existsSync(PIPELINE_PATH)
    ? parsePipelinePending(readFileSync(PIPELINE_PATH, 'utf8'))
    : [];
  const bySource = countBySource(pending);
  const titleFilter = loadTitleFilter();
  const firstSeen = loadFirstSeenMap();
  const reviewQueue = pickReviewQueue(pending, firstSeen);

  const counts = Object.fromEntries(CANONICAL_STATES.map((s) => [s, 0]));
  for (const app of apps) {
    const key = CANONICAL_STATES.find((s) => s.toLowerCase() === app.status.toLowerCase());
    if (key) counts[key]++;
  }

  const top5 = apps
    .filter((a) => a.status === 'Evaluated' && a.score !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  const followUps = apps.filter((a) => a.followUpDue);
  const upcomingDeadlines = apps
    .filter((a) => a.deadline && a.status !== 'Applied' && a.status !== 'Discarded' && a.status !== 'Rejected')
    .sort((a, b) => a.deadline.localeCompare(b.deadline))
    .slice(0, 5);

  return { apps, counts, top5, scan, followUps, upcomingDeadlines, pending, bySource, reviewQueue, titleFilter };
}

function renderHubBlock(stats) {
  const ts = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const out = [];
  out.push('<!-- AUTO:START — generated by sync-to-vault.mjs, do not edit by hand -->');
  out.push('');
  out.push('## Right now');
  out.push('');
  out.push(`- **Last synced:** ${ts}`);
  out.push(
    stats.scan.lastDate
      ? `- **Last scan:** ${stats.scan.lastDate} (${stats.scan.count} URLs in scan history, latest portal: \`${stats.scan.lastPortal || 'unknown'}\`)`
      : `- **Last scan:** _no scan history yet_`
  );
  const sources = Object.entries(stats.bySource || {}).sort((a, b) => b[1] - a[1]);
  if (sources.length) {
    out.push(`- **By source (pending):** ${sources.map(([s, c]) => `${s} ${c}`).join(' · ')}`);
  } else {
    out.push(`- **By source (pending):** _no pending entries_`);
  }
  out.push(`- **Total evaluated:** ${stats.apps.length}`);
  out.push(`- **Applications sent:** ${stats.counts.Applied}`);
  out.push(`- **Active conversations:** ${stats.counts.Responded + stats.counts.Interview}`);
  out.push('');
  out.push('## Pipeline by status');
  out.push('');
  const nonZero = Object.entries(stats.counts).filter(([, c]) => c > 0);
  if (!nonZero.length) {
    out.push('_no entries yet_');
  } else {
    out.push('| Status | Count |');
    out.push('|--------|-------|');
    for (const [s, c] of nonZero) out.push(`| ${s} | ${c} |`);
  }
  out.push('');
  out.push('## Top 5 by score (not yet applied)');
  out.push('');
  if (!stats.top5.length) {
    out.push('_no Evaluated entries with scores_');
  } else {
    out.push('| Score | Company | Role | Date |');
    out.push('|-------|---------|------|------|');
    for (const r of stats.top5) {
      out.push(`| ${r.score.toFixed(1)} | ${r.company} | ${r.role} | ${r.date} |`);
    }
  }
  out.push('');
  out.push('## Follow-ups due');
  out.push('');
  if (!stats.followUps.length) {
    out.push(
      stats.counts.Applied === 0
        ? '_None — no Applied entries yet._'
        : `_All ${stats.counts.Applied} application(s) within the ${FOLLOWUP_DAYS}-day window._`
    );
  } else {
    out.push('| Days | Company | Role | Channel |');
    out.push('|------|---------|------|---------|');
    for (const r of stats.followUps) {
      out.push(`| ${r.daysSinceApplied} | ${r.company} | ${r.role} | ${r.channel || '—'} |`);
    }
  }
  out.push('');
  out.push('## Upcoming deadlines');
  out.push('');
  if (!stats.upcomingDeadlines.length) {
    out.push('_No deadlines tracked. Add via `data/applications-meta.json`._');
  } else {
    out.push('| Deadline | Company | Role | Status |');
    out.push('|----------|---------|------|--------|');
    for (const r of stats.upcomingDeadlines) {
      out.push(`| ${r.deadline} | ${r.company} | ${r.role} | ${r.status} |`);
    }
  }
  out.push('');
  out.push('<!-- AUTO:END -->');
  return out.join('\n');
}

function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeCsv(stats) {
  mkdirSync('output', { recursive: true });
  const headers = [
    '#', 'Date Evaluated', 'Company', 'Role', 'Score', 'Status',
    'Date Applied', 'Deadline', 'Days Since Applied', 'Follow-up Due',
    'Channel', 'Notes',
  ];
  const lines = [headers.map(csvEscape).join(',')];
  for (const a of stats.apps) {
    lines.push(
      [
        a.num, a.date, a.company, a.role, a.score ?? '', a.status,
        a.applied ?? '', a.deadline ?? '',
        a.daysSinceApplied ?? '',
        a.followUpDue ? 'YES' : '',
        a.channel ?? '', a.notes,
      ].map(csvEscape).join(',')
    );
  }
  write(CSV_PATH, lines.join('\n') + '\n');
}

function writeDailyDigest(stats) {
  if (!existsSync(VAULT_DAILY)) {
    console.log(`  Daily log dir not found at ${VAULT_DAILY}; skipping digest`);
    return false;
  }
  const today = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in local TZ
  const dailyPath = join(VAULT_DAILY, `[C] ${today}.md`);

  const ts = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const block = [
    '<!-- INTERNSHIP-OPS:START — auto-written by sync-to-vault.mjs -->',
    '## Internship Ops',
    '',
    `*Synced ${ts}*`,
    '',
    `- ${stats.apps.length} evaluated · ${stats.counts.Applied} applied · ${stats.counts.Responded + stats.counts.Interview} active conversations`,
    `- Last scan: ${stats.scan.lastDate || '_no scans yet_'}${stats.scan.lastPortal ? ` (\`${stats.scan.lastPortal}\`)` : ''}`,
    `- Follow-ups due today: **${stats.followUps.length}**${stats.followUps.length ? ' → ' + stats.followUps.map((f) => f.company).join(', ') : ''}`,
    `- Upcoming deadlines: ${stats.upcomingDeadlines.length ? stats.upcomingDeadlines.slice(0, 3).map((d) => `${d.company} (${d.deadline})`).join(', ') : '_none tracked_'}`,
    '- Hub: [[02 Focus Mode/Work/Internship Ops/[C] Status Hub]]',
    '<!-- INTERNSHIP-OPS:END -->',
  ].join('\n');

  let content;
  if (existsSync(dailyPath)) {
    const existing = readFileSync(dailyPath, 'utf8');
    const startIdx = existing.indexOf('<!-- INTERNSHIP-OPS:START');
    const endMarker = '<!-- INTERNSHIP-OPS:END -->';
    const endIdx = existing.indexOf(endMarker);
    if (startIdx !== -1 && endIdx !== -1) {
      content = existing.slice(0, startIdx) + block + existing.slice(endIdx + endMarker.length);
    } else {
      content = existing.trimEnd() + '\n\n' + block + '\n';
    }
  } else {
    content = `# ${today}\n\n${block}\n`;
  }
  write(dailyPath, content);
  return true;
}

function refreshHub(stats) {
  if (!existsSync(HUB_PATH)) {
    console.log(`  Hub not found at ${HUB_PATH}; skipping auto-fill`);
    return false;
  }
  const hub = readFileSync(HUB_PATH, 'utf8');
  const block = renderHubBlock(stats);
  const startIdx = hub.indexOf('<!-- AUTO:START');
  const endMarker = '<!-- AUTO:END -->';
  const endIdx = hub.indexOf(endMarker);

  let updated;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    updated = hub.slice(0, startIdx) + block + hub.slice(endIdx + endMarker.length);
  } else {
    const h1 = hub.match(/^#\s+[^\n]+\n/m);
    if (h1) {
      const insertAt = hub.indexOf(h1[0]) + h1[0].length;
      updated = hub.slice(0, insertAt) + '\n' + block + '\n' + hub.slice(insertAt);
    } else {
      updated = block + '\n\n' + hub;
    }
  }

  if (updated !== hub) write(HUB_PATH, updated);
  return true;
}

function writeReviewQueue(stats) {
  const path = join(VAULT_SYNCED, '[C] Review Queue.md');
  write(path, renderReviewQueue(stats.reviewQueue, stats.titleFilter));
  return path;
}

const stats = computeStats();
const hubRefreshed = refreshHub(stats);
writeCsv(stats);
const digestWritten = writeDailyDigest(stats);
writeReviewQueue(stats);

console.log(`\n${dryRun ? '[dry-run] ' : ''}✓ Sync complete`);
console.log(`  Tracker:     [C] Applications.md`);
console.log(`  Pipeline:    [C] Pipeline.md`);
console.log(`  Evaluations: ${reportCount} files → Synced/Evaluations/`);
console.log(`  Status Hub:  ${hubRefreshed ? 'auto-refreshed' : 'skipped (not found)'}`);
console.log(`  Review Q:    [C] Review Queue.md (${stats.reviewQueue.length} cards · ${stats.pending.length} pending total)`);
console.log(`  CSV tracker: ${CSV_PATH}`);
console.log(`  Daily log:   ${digestWritten ? 'digest appended to today' : 'skipped'}`);
console.log(`  Stats:       ${stats.apps.length} evaluated · ${stats.counts.Applied} applied · ${stats.followUps.length} follow-ups due · ${stats.upcomingDeadlines.length} deadlines tracked`);
console.log(`  Vault:       ${VAULT_PROJECT}`);
