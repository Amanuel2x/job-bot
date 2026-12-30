"""
Handshake (joinhandshake.com): finds jobs from your logged-in student account.
Applying is done by universal_applier, which handles both Handshake's own apply dialog and
"Apply externally" links.

Handshake has no public job API and signs in through your school, so you log in once in the
bot's Chrome window; the session is kept in the bot's Chrome profile.
"""

from __future__ import annotations
import os
import re
import time
from urllib.parse import quote_plus

from job_fit import search_plan
from universal_applier import _body_text, needs_login, wait_for_human

# Some schools use their own address, e.g. https://sfsu.joinhandshake.com
BASE_URL = os.getenv("HANDSHAKE_URL", "https://app.joinhandshake.com").rstrip("/")
# Blank = decide from the resume
QUERIES = [q.strip() for q in os.getenv("HANDSHAKE_QUERIES", "").split(",") if q.strip()]
MAX_JOBS = int(os.getenv("HANDSHAKE_MAX_JOBS", "50"))
PAGES_PER_QUERY = 3
LOGIN_WAIT_SECONDS = 300

_JOB_LINK_RE = re.compile(r"/(?:stu/)?(?:jobs|job-search)/(\d+)")
_LOCATION_RE = re.compile(r"\b([A-Z][A-Za-z.'-]+(?: [A-Z][A-Za-z.'-]+){0,3}, (?:[A-Z]{2}|California))\b")


def login(driver) -> bool:
    driver.get(f"{BASE_URL}/job-search")
    time.sleep(3)
    return not needs_login(driver) or wait_for_human(driver, "Handshake login", needs_login, LOGIN_WAIT_SECONDS)


def _job_ids_on_page(driver) -> list[str]:
    hrefs = driver.execute_script(
        "return [...document.querySelectorAll('a[href]')].map(a => new URL(a.href).pathname)")
    return list(dict.fromkeys(m.group(1) for h in hrefs if (m := _JOB_LINK_RE.search(h))))


def _read_job(driver, job_id: str) -> dict | None:
    url = f"{BASE_URL}/jobs/{job_id}"
    driver.get(url)
    time.sleep(2)
    info = driver.execute_script("""
        const t = e => e ? e.innerText.trim() : '';
        const main = document.querySelector('main') || document.body;
        const employer = [...main.querySelectorAll("a[href*='/employers/'], a[href*='/e/']")].map(t).find(Boolean);
        return {title: t(main.querySelector('h1')), company: employer || '', text: t(main)};
    """)
    if not info["title"]:
        return None
    text = info["text"]
    location = _LOCATION_RE.search(text)
    remote = re.search(r"\bremote\b", text[:1500], re.I) is not None
    return {
        "source": "Handshake",
        "id": f"handshake_{job_id}",
        "title": info["title"],
        "company": info["company"].split("\n")[0],
        "location": location.group(1) if location else ("Remote" if remote else ""),
        "url": url,
        "apply_url": url,
        "date_posted": "",
        "description": text[:5000],
        "is_remote": remote,
        "sponsorship": "",
        "terms": [],
    }


def fetch_handshake_jobs(driver, known_ids: set[str] = frozenset()) -> list[dict]:
    """Search Handshake for each query. known_ids are job ids already applied to."""
    print("Fetching Handshake...")
    if not login(driver):
        print("Handshake: not logged in, skipping. Run: python auto_applier.py --login handshake")
        return []
    ids: list[str] = []
    for query in QUERIES or search_plan()["queries"]:
        for page in range(1, PAGES_PER_QUERY + 1):
            driver.get(f"{BASE_URL}/job-search?query={quote_plus(query)}&per_page=25&page={page}")
            time.sleep(3)
            found = [i for i in _job_ids_on_page(driver) if i not in ids]
            if not found:
                break
            ids += found
    ids = [i for i in ids if f"handshake_{i}" not in known_ids][:MAX_JOBS]
    jobs = [job for i in ids if (job := _read_job(driver, i))]
    if not jobs and not ids and "job" not in _body_text(driver).lower():
        print("Handshake: the search page looks empty. Its layout or address may have changed.")
    print(f"Handshake: {len(jobs)} listings")
    return jobs


def scrape_handshake() -> list[dict]:
    """Open the bot's Chrome, collect jobs, close it. Never breaks the rest of the scrape."""
    if os.getenv("HANDSHAKE_ENABLED", "true").lower() != "true":
        return []
    from auto_applier import _load_applied, _make_driver, _already_applied
    applied = _load_applied()
    driver = None
    try:
        driver = _make_driver()
        return fetch_handshake_jobs(driver, {i for i in applied if _already_applied(i, applied)})
    except Exception as e:
        print(f"Handshake failed: {type(e).__name__}: {e}")
        return []
    finally:
        if driver:
            driver.quit()
