# Job Bot

Reads your resume, finds the jobs in any field you're most likely to get an interview for, and applies. Two components work together:

| Component | What it does |
|-----------|-------------|
| **Python bot** (`/`) | Scrapes job listings, rates them against your resume, and opens the top matches in your browser |
| **Chrome extension** (`EasyApplyJobsBot/extension/`) | Runs in your own browser: finds jobs that suit your resume on LinkedIn, Handshake and other sites, rates your chances, and applies |

---

## Python Bot Setup

### 1. Clone and create virtualenv

```bash
git clone https://github.com/Amanuel2x/job-bot.git
cd job-bot

python3 -m venv venv
source venv/bin/activate        # Windows: venv\Scripts\activate
pip install -r requirements.txt
```

### 2. Configure your info

```bash
cp .env.example .env
```

Open `.env` and fill in:

| Variable | What to put |
|----------|-------------|
| `FULL_NAME` | Your full name |
| `EMAIL` | Your email |
| `PHONE` | Your phone number |
| `LINKEDIN` | Your LinkedIn URL |
| `RESUME_PATH` | Path to your resume: PDF, DOCX, TXT or MD (default: `./resume.pdf`) |
| `ANTHROPIC_API_KEY` | Claude API key for answering application questions and writing cover letters — get one at [console.anthropic.com](https://console.anthropic.com) |
| `TELEGRAM_BOT_TOKEN` | (Optional) Telegram bot token for run notifications |
| `TELEGRAM_CHAT_ID` | (Optional) Your Telegram chat ID |
| `JOB_TYPES` | (Optional) Kinds of jobs you want, e.g. `barista, retail associate`. Blank = decide from your resume |
| `JOB_LOCATIONS` | (Optional) Where you'd work, e.g. `Chicago, IL; Milwaukee, WI` |
| `MIN_FIT_SCORE` | How likely an interview must be to apply, 0-100 (default: 60) |
| `MIN_MATCH_SCORE` | Minimum keyword score for a job to be considered at all (default: 25) |
| `APPLY_LIMIT_PER_RUN` | Max tabs to open per run (default: 150) |

### 3. Edit your profile (only needed without an API key)

With `ANTHROPIC_API_KEY` set, the job search comes from your resume. Without it, the bot falls back to the roles and skills in `profile.py`.

### 4. Add your resume

Drop your resume as `resume.pdf` in the project root.

Then check what the bot will look for: `python main.py --plan`. To change it, edit `search_profile.json` or set `JOB_TYPES`.

### 5. (Optional) Telegram notifications

1. Open Telegram, search `@BotFather`
2. Send `/newbot`, give it any name
3. Copy the token into `TELEGRAM_BOT_TOKEN`
4. Message your bot once, then open `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates`
5. Copy the `id` from the `chat` object into `TELEGRAM_CHAT_ID`

---

## Python Bot Usage

```bash
source venv/bin/activate

# Preview what you'd be applying to (no tabs opened)
python main.py --dry-run

# Scrape + score only — saves to matches.json
python main.py --scrape-only

# Full run: scrape → score → open top N jobs in browser
python main.py

# Apply from saved matches (after reviewing matches.json)
python main.py --apply-only

# Stats report
python main.py --report
```

**Tip:** Run `--dry-run` first, review `matches.json`, then run `--apply-only` to open only the jobs you want.

---

## Auto-apply on Handshake and other platforms

This fills in and submits applications itself, instead of opening tabs for you.

```bash
# 1. Log in to Handshake once, through your school. The bot's Chrome remembers it.
python auto_applier.py --login handshake

# 2. Try one job without submitting, from any site
python auto_applier.py --url "https://app.joinhandshake.com/jobs/123456" --dry-run

# 3. Full run: scrape everything including Handshake, then apply
python main.py --auto --dry-run     # fill the forms but don't submit
python main.py --auto
```

`python run_overnight.py` does the same and reuses `matches.json` if it is under 12 hours old.

**How your resume is used.** The bot reads the text of `RESUME_PATH` and puts all of it in the
system prompt of every Claude request, so form answers and cover letters come from it. The file
itself is uploaded to each application. Claude is told never to invent experience, and to leave a
question blank when neither your resume nor your `.env` details answer it.

**Which sites.** Greenhouse and Lever have dedicated fillers. All other sites go through
`universal_applier.py`, which reads the labels and buttons on the page, so it isn't tied to
particular sites. LinkedIn uses `linkedin_applier.py` or the Chrome extension.

**What still needs you.** The bot doesn't solve captchas or create accounts (Workday wants one per
company). It waits `HUMAN_WAIT_SECONDS` for you to do that in the Chrome window, then moves on.
Each job ends with a status in `applied.json`:

| Status | Meaning |
|--------|---------|
| `applied` | Submitted, and the site showed a confirmation |
| `unconfirmed` | Submitted, but no confirmation was seen. Not retried, so check it |
| `needs_human` | Login, captcha or a question it couldn't answer; `detail` says which. Retried next run |
| `failed` | No usable form found, or the site rejected it. Retried next run |

**Account risk.** Handshake, LinkedIn and many job sites restrict automated use, and can suspend
accounts for it. Your Handshake account belongs to your school login, so keep
`APPLY_LIMIT_PER_RUN` modest.

---

## Chrome Extension Setup

The extension does what the Python bot does, without installing Python, and uses the sites you are
already signed in to. Settings are kept in the browser, so it doesn't read `.env`.

### Install in Chrome

1. Open Chrome and go to `chrome://extensions/`
2. Enable **Developer mode** (toggle in the top-right)
3. Click **Load unpacked**
4. Select the `EasyApplyJobsBot/extension/` folder from this repo
5. The extension icon will appear in your toolbar

### Configure the extension

Click the extension icon to open the settings panel, then:

1. **Resume tab**: tick **Enable AI**, paste your Anthropic API key, and choose your resume (PDF, .txt
   or .md). Keep the panel open until it says the resume is saved. Check the profile text below it.
2. **Search tab**: choose where to look and your locations. Click **Suggest From My Resume** to fill in
   job titles, or type any kind of job. **Minimum Chance of an Interview** is how good a match must be.
3. **Form Fill tab**: check your name, email and other contact details. `Additional Questions` holds
   your own fixed answers, one `Key: Value` per line, which win over the AI's.
4. **Filters tab**: companies, titles or description words to skip or require.
5. **Advanced tab**: turn on **Dry Run** for the first run, and set **Max Applications Per Run**.

### Run it

- **Start** searches the chosen sites, rates the listings, and applies best chance first, in a new tab.
  LinkedIn comes last and is rated one job at a time.
- **Apply to This Page** applies to the job open in the current tab, on any site, without rating it.
- When a site wants a login or captcha, the bot brings its tab forward, the icon shows `!`, and it
  waits for you (180 seconds unless you change it).
- Closing the bot's tab stops it.

The **Results tab** shows every job with the reason it was skipped or what is missing. `NEEDS_YOU` means
a question it couldn't answer, a login or a captcha; `UNCONFIRMED` means it was submitted but the site
showed no confirmation. Jobs already applied to are remembered and not tried again.

After pulling a new version, click the reload arrow on `chrome://extensions/`. Chrome asks for access
to all sites, because applications can be on any company's website.

---

## How the Python Bot Works

1. **Search plan** (`job_fit.py`): Claude reads your resume and picks job titles, searches and a
   seniority level, in any field. Saved in `search_profile.json`.

2. **Scrapers** (`scraper.py`, `scraper_platforms.py`, `handshake.py`) look for those jobs on
   Handshake, LinkedIn, The Muse, Wellfound, Greenhouse, Lever and Workday company boards,
   SimplifyJobs (tech only), and Adzuna if you add its free key. Adzuna has by far the most
   retail, food, healthcare and trades jobs, so add it if you want those.

3. **Matcher** (`matcher.py`) shortlists by title, skills and location. Claude then compares each
   shortlisted posting's requirements with your resume and rates your chance of an interview from
   0 to 100. Jobs under `MIN_FIT_SCORE` are dropped and the rest are sorted best first. The rating
   is an estimate from the posting's text, not a prediction based on hiring data.

4. **Applier** (`applier.py`) opens the top N jobs in your browser:
   - SimplifyJobs links work great with the [Simplify extension](https://simplify.jobs) for 1-click autofill
   - All applications logged to `applied.json` — no duplicate applies

---

## Files Reference

| File | Purpose |
|------|---------|
| `resume_ai.py` | Reads your resume and builds the system prompt for every Claude request |
| `job_fit.py` | Turns your resume into a job search and rates your chances for each job |
| `universal_applier.py` | Fills application forms on any site |
| `handshake.py` | Handshake login and job search |
| `profile.py` | Skills and roles used when there's no API key |
| `.env` | Personal info + API keys — never committed |
| `matches.json` | Latest scored job listings |
| `applied.json` | Log of every job applied to |
| `EasyApplyJobsBot/extension/` | Chrome extension source |
| `EasyApplyJobsBot/extension/manifest.json` | Extension config |
| `EasyApplyJobsBot/extension/background/service-worker.js` | Runs the bot, LinkedIn search |
| `EasyApplyJobsBot/extension/background/ai.js` | Requests to Claude: search plan, ratings, form answers, cover letters |
| `EasyApplyJobsBot/extension/background/sources.js` | Finds and shortlists jobs on the other sites |
| `EasyApplyJobsBot/extension/background/applier.js` | Fills in and submits applications on any site |
| `EasyApplyJobsBot/extension/popup/` | Settings UI |
| `EasyApplyJobsBot/extension/content/page.js` | Reads and fills the form on the page |
| `tests/extension.test.js` | Extension tests: `node --test tests/extension.test.js` |

---

## Tips

- Install [Simplify](https://simplify.jobs) alongside this — it autofills applications from your resume. Combined with the Python bot opening tabs, you can cover 50+ jobs in an hour.
- Use `MIN_FIT_SCORE=50` for quantity, `75` for only your best chances.
- The extension's Dry Run mode is useful for verifying form-fill behavior before committing to real submissions.
- The bot never applies to the same job twice — `applied.json` and `linkedin_applied.json` track everything.
