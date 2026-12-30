/**
 * Finds jobs outside LinkedIn and shortlists them.
 * The JavaScript counterpart of scraper.py, scraper_platforms.py, handshake.py and matcher.py.
 */

const GREENHOUSE_COMPANIES = [
  "stripe", "airbnb", "notion", "figma", "dropbox", "coinbase", "robinhood", "doordash", "instacart", "twilio",
  "cloudflare", "databricks", "snowflake", "brex", "plaid", "scaleai", "benchling", "lattice", "gusto", "rippling",
  "verkada", "planet", "chime", "opendoor", "lyft", "duolingo", "klaviyo", "mongodb", "hashicorp", "mixpanel",
  "asana", "zendesk", "okta", "pagerduty",
];
const LEVER_COMPANIES = [
  "netflix", "reddit", "twitter", "squarespace", "canva", "atlassian", "shopify", "hubspot", "intercom", "segment",
  "mixpanel", "amplitude", "airtable", "linear", "vercel", "retool", "mercury", "ramp", "carta", "checkr", "faire",
  "coda", "loom", "miro", "figma",
];
// [host, tenant, site]
const WORKDAY_COMPANIES = [
  ["nvidia.wd5", "nvidia", "NVIDIAExternalCareerSite"], ["salesforce.wd12", "salesforce", "External_Career_Site"],
  ["adobe.wd5", "adobe", "external_experienced"], ["boeing.wd1", "boeing", "EXTERNAL_CAREERS"],
  ["globalhr.wd5", "globalhr", "REC_RTX_Ext_Gateway"],
];
const SIMPLIFY_FEEDS = ["Summer2025-Internships", "New-Grad-Positions"];

// LinkedIn's experience checkboxes stand for the level everywhere
const LEVEL_CHECKBOXES = {
  internship: ["Internship", "Entry level"], entry: ["Entry level", "Associate"],
  mid: ["Associate", "Mid-Senior level"], senior: ["Mid-Senior level", "Director"],
};
const MUSE_LEVELS = {
  Internship: "Internship", "Entry level": "Entry Level", Associate: "Mid Level", "Mid-Senior level": "Senior Level",
  Director: "management", Executive: "management",
};

const BAY_AREA = ["bay area", "san francisco", "oakland", "berkeley", "san jose", "santa clara", "sunnyvale", "mountain view",
  "palo alto", "menlo park", "redwood city", "san mateo", "burlingame", "foster city", "fremont", "hayward", "walnut creek",
  "emeryville", "san ramon", "pleasanton", "livermore", "concord", "richmond", "silicon valley", "san rafael", "novato", "daly city"];
const BROAD_PLACE = /^(north ?america|south ?america|europe|asia|africa|australia|usa?|u\.s\.a?\.?|united states|worldwide|anywhere|remote)$/i;

/* ───────── Fetching ───────── */

function makeJob(source, id, title, company, location, url, posted, html) {
  return { source, id: `${source.toLowerCase()}_${id}`, title: title || "", company: company || "", location: location || "",
    url: url || "", posted, description: htmlToText(html || "").slice(0, 4000) };
}

/** Rough text of an HTML description, for keyword matching and for Claude. Never shown as HTML. */
function htmlToText(html) {
  const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&rsquo;/g, "'")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
  // Greenhouse sends the HTML itself entity-encoded
  return decode(decode(html).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

async function getJson(url, options = {}) {
  const resp = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

/** Run fn over items a few at a time. Company boards come and go, so one failing is not an error. */
async function gather(items, fn) {
  const jobs = [];
  let failed = 0;
  for (let i = 0; i < items.length && botState.running; i += 8) {
    for (const result of await Promise.allSettled(items.slice(i, i + 8).map(fn))) {
      if (result.status === "fulfilled") jobs.push(...result.value); else failed++;
    }
  }
  if (items.length && failed === items.length) throw new Error("no response");
  return jobs;
}

const SOURCES = {
  async Handshake(search, settings) {
    return fetchHandshake(search, settings);
  },

  async Muse(search, settings) {
    const places = settings.location.filter((l) => /,\s*[A-Z]{2}$/.test(l));
    if (!places.length && settings.homeCity) places.push(settings.homeCity);
    const levels = [...new Set(search.levels.map((l) => MUSE_LEVELS[l]))];
    const requests = [...places, "Flexible / Remote"].flatMap((place) => [0, 1, 2, 3, 4].map((page) => {
      const params = new URLSearchParams({ page, location: place });
      levels.forEach((l) => params.append("level", l));
      return "https://www.themuse.com/api/public/jobs?" + params;
    }));
    return gather(requests, async (url) => (await getJson(url)).results.map((j) => makeJob("Muse", j.id, j.name, j.company?.name,
      (j.locations || []).map((l) => l.name).join("; "), j.refs?.landing_page, j.publication_date, j.contents)));
  },

  async Companies(search) {
    const boards = [
      ...GREENHOUSE_COMPANIES.map((slug) => async () => (await getJson(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`))
        .jobs.map((j) => makeJob("Greenhouse", j.id, j.title, slug, j.location?.name, j.absolute_url, j.updated_at, j.content))),
      ...LEVER_COMPANIES.map((slug) => async () => (await getJson(`https://api.lever.co/v0/postings/${slug}?mode=json`))
        .map((j) => makeJob("Lever", j.id, j.text, slug, j.categories?.location, j.hostedUrl, j.createdAt, j.descriptionPlain))),
      ...WORKDAY_COMPANIES.flatMap(([host, tenant, site]) => search.titles.slice(0, 4).map((query) => async () => {
        const base = `https://${host}.myworkdayjobs.com`;
        const reply = await getJson(`${base}/wday/cxs/${tenant}/${site}/jobs`, {
          method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: query }),
        });
        return reply.jobPostings.map((j) => makeJob("Workday", j.externalPath, j.title, tenant, j.locationsText, `${base}/${site}${j.externalPath}`, "", ""));
      })),
    ];
    return gather(boards, (board) => board());
  },

  async Simplify() {
    return gather(SIMPLIFY_FEEDS, async (repo) =>
      (await getJson(`https://raw.githubusercontent.com/SimplifyJobs/${repo}/dev/.github/scripts/listings.json`))
        .filter((j) => j.active !== false && j.is_visible !== false)
        .map((j) => makeJob("Simplify", j.id, j.title, j.company_name, (j.locations || []).join("; "), j.url,
          j.date_updated ? j.date_updated * 1000 : "", "")));
  },

  async Adzuna(search, settings) {
    const { adzunaId, adzunaKey } = settings;
    if (!adzunaId || !adzunaKey) throw new Error("add your free Adzuna ID and key in the Advanced tab");
    const places = settings.location.filter((l) => !BROAD_PLACE.test(l));
    const requests = search.titles.flatMap((title) => (places.length ? places : [""]).map((place) => {
      const params = new URLSearchParams({ app_id: adzunaId, app_key: adzunaKey, what: title, results_per_page: 50 });
      if (place) params.set("where", place.replace(/ bay area/i, ""));
      return "https://api.adzuna.com/v1/api/jobs/us/search/1?" + params;
    }));
    return gather(requests, async (url) => (await getJson(url)).results.map((j) => makeJob("Adzuna", j.id, j.title, j.company?.display_name,
      j.location?.display_name, j.redirect_url, j.created, j.description)));
  },
};

/* ───────── Handshake ───────── */
// No public job API, so read it from the signed-in site in the bot's tab

async function fetchHandshake(search, settings) {
  const base = (settings.handshakeUrl || "https://app.joinhandshake.com").replace(/\/+$/, "");
  await navigateTab(`${base}/job-search`);
  if ((await scanPage())?.main.login && !(await waitForHuman("Handshake login", (page) => page.main.login, 300))) {
    throw new Error("not signed in");
  }
  const ids = new Set();
  for (const title of search.titles) {
    for (let page = 1; page <= 3 && botState.running; page++) {
      await navigateTab(`${base}/job-search?query=${encodeURIComponent(title)}&per_page=25&page=${page}`);
      const found = (await runInTab(() => [...document.querySelectorAll("a[href]")]
        .map((a) => new URL(a.href, location.href).pathname.match(/\/(?:stu\/)?(?:jobs|job-search)\/(\d+)/)?.[1]).filter(Boolean))) || [];
      const before = ids.size;
      found.forEach((id) => ids.add(id));
      if (ids.size === before) break;
    }
  }
  const jobs = [];
  for (const id of [...ids].filter((i) => !botState.done[`handshake_${i}`]).slice(0, 50)) {
    if (!botState.running) break;
    const url = `${base}/jobs/${id}`;
    await navigateTab(url);
    const info = await callPage("describeJob");
    if (!info?.title) continue;
    const place = info.text.match(/\b([A-Z][A-Za-z.'-]+(?: [A-Z][A-Za-z.'-]+){0,3}, (?:[A-Z]{2}|California))\b/)?.[1];
    const remote = /\bremote\b/i.test(info.text.slice(0, 1500)) ? "Remote" : "";
    jobs.push({ ...makeJob("Handshake", id, info.title, info.company, [place, remote].filter(Boolean).join("; "), url, "", ""),
      description: info.text.slice(0, 4000) });
  }
  return jobs;
}

/* ───────── Filtering ───────── */

/** Why the user's Filters tab rules this job out, or null. */
function filterReason(job, s) {
  const has = (text, words) => (words || []).some((w) => text.toLowerCase().includes(w.toLowerCase()));
  const description = job.description || "";
  if (has(job.company, s.blacklistCompanies)) return "Blacklisted company";
  if (has(job.title, s.blackListTitles)) return "Blacklisted title";
  if (s.onlyApplyCompanies?.length && !has(job.company, s.onlyApplyCompanies)) return "Not in company whitelist";
  if (s.onlyApplyTitles?.length && !has(job.title, s.onlyApplyTitles)) return "Not in title whitelist";
  if (has(description, s.blockJobDescription)) return "Blocked description keyword";
  if (s.onlyApplyJobDescription?.length && !has(description, s.onlyApplyJobDescription)) return "Missing required description keyword";
  return null;
}

/** Quick check for titles clearly at the wrong seniority. Claude judges the rest. */
function rightLevel(title, levels) {
  if (!levels.length) return true;
  const any = (...names) => names.some((n) => levels.includes(n));
  if (!any("Director", "Executive") && /\b(director|vp|vice president|head of|chief)\b/i.test(title)) return false;
  if (!any("Mid-Senior level", "Director", "Executive") && /\b(senior|sr|principal)\b/i.test(title)) return false;
  if (!any("Internship", "Entry level") && /\b(intern|internship)\b/i.test(title)) return false;
  return true;
}

function rightPlace(job, settings) {
  const remote = /remote/i.test(job.location);
  const wanted = settings.remote || [];
  if (remote && wanted.length && !wanted.includes("Remote")) return false;
  if (!remote && job.location && wanted.length === 1 && wanted[0] === "Remote") return false;
  // A region is left to Claude, which is told where the applicant wants to work
  if (!job.location || remote || settings.location.some((l) => BROAD_PLACE.test(l))) return true;
  const where = job.location.toLowerCase();
  return settings.location.some((l) => {
    if (/bay area/i.test(l)) return BAY_AREA.some((city) => where.includes(city));
    if (/^[A-Z]{2}$/.test(l)) return new RegExp(`\\b${l}\\b`).test(job.location);
    return where.includes(l.split(",")[0].trim().toLowerCase());
  });
}

function recentEnough(job, settings) {
  const seconds = Number((DATE_POSTED_SECONDS[settings.datePosted?.[0]] || "").slice(1));
  const posted = job.posted ? new Date(job.posted).getTime() : NaN;
  return !seconds || Number.isNaN(posted) || Date.now() - posted <= seconds * 1000;
}

const FILLER = new Set(["and", "of", "the", "for", "in", "a", "an", "to", "i", "ii", "iii", "intern", "internship", "associate"]);
const words = (text) => new Set((text.toLowerCase().match(/[a-z0-9+#]+/g) || []).map((w) => w.replace(/s+$/, "")).filter((w) => w && !FILLER.has(w)));

/** 0-1: how much of the closest wanted title appears in this title. */
function titleMatch(title, wanted) {
  const have = words(title);
  return Math.max(0, ...wanted.map((t) => {
    const want = [...words(t)];
    return want.length ? want.filter((w) => have.has(w)).length / want.length : 0;
  }));
}

function keywordScore(job, search) {
  const text = `${job.title} ${job.description}`.toLowerCase();
  const skills = search.skills.filter((s) => {
    const skill = s.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<!\\w)${skill}(?!\\w)`).test(text);
  });
  return Math.round(titleMatch(job.title, search.titles) * 50) + Math.min(30, skills.length * 5);
}

/** Search every chosen source, best keyword matches first, without one employer taking every slot. */
async function findJobs(search, settings, limit) {
  const found = [];
  for (const name of settings.sources.filter((s) => SOURCES[s])) {
    if (!botState.running) return [];
    setActivity(`Searching ${name}`);
    try {
      const jobs = await SOURCES[name](search, settings);
      logResult("INFO", `${name}: ${jobs.length} listings`);
      found.push(...jobs);
    } catch (e) {
      logResult("ERROR", `${name} skipped: ${e.message}`);
    }
    broadcastStatus();
  }
  const seen = new Set(), perCompany = {}, picked = [];
  const scored = found.filter((j) => {
    const key = [j.company, j.title, j.location].join("|").toLowerCase();
    if (!/^https?:/.test(j.url) || seen.has(key) || botState.done[j.id]) return false;
    seen.add(key);
    return rightLevel(j.title, search.levels) && rightPlace(j, settings) && recentEnough(j, settings) && !filterReason(j, settings);
  }).map((j) => ({ ...j, score: keywordScore(j, search) }));
  // Without Claude to judge, only take clear title matches
  const good = scored.filter((j) => (aiEnabled(settings) ? j.score >= 25 : titleMatch(j.title, search.titles) >= 0.5));
  for (const job of good.sort((a, b) => b.score - a.score)) {
    const company = job.company.toLowerCase();
    perCompany[company] = (perCompany[company] || 0) + 1;
    if (perCompany[company] <= 10) picked.push(job);
    if (picked.length === limit) break;
  }
  return picked;
}
