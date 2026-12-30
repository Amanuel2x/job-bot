"""
Job scraper — pulls job listings from multiple sources.
Sources: SimplifyJobs GitHub, New Grad positions, LinkedIn, Wellfound (AngelList), The Muse, Adzuna.
What to search for comes from your resume (job_fit.search_plan).
"""

import os
import requests
import time
from bs4 import BeautifulSoup
from rich.console import Console
from job_fit import right_level, search_plan
from matcher import HEADERS, SEARCH_LOCATIONS, stable_id

console = Console()

SIMPLIFY_URL = "https://raw.githubusercontent.com/SimplifyJobs/Summer2025-Internships/dev/.github/scripts/listings.json"
OFFSEASON_URL = "https://raw.githubusercontent.com/SimplifyJobs/New-Grad-Positions/dev/.github/scripts/listings.json"
LINKEDIN_BASE = "https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search"
WELLFOUND_URL = "https://wellfound.com/jobs"
MUSE_URL = "https://www.themuse.com/api/public/jobs"
ADZUNA_URL = "https://api.adzuna.com/v1/api/jobs/us/search"

# LinkedIn experience filter: 1 internship, 2 entry, 3 associate, 4 mid-senior, 5 director
LINKEDIN_LEVELS = {"internship": "1,2", "entry": "2,3", "mid": "3,4", "senior": "4,5"}
MUSE_LEVELS = {"internship": "Internship", "entry": "Entry Level", "mid": "Mid Level", "senior": "Senior Level"}


def _simplify_item_to_jobs(item: dict, source: str) -> list[dict]:
    return [
        {
            "source": source,
            "id": f"{source.lower()}_{item.get('id', '')}_{loc}",
            "title": item.get("title", ""),
            "company": item.get("company_name", ""),
            "location": loc,
            "url": item.get("url", ""),
            "date_posted": item.get("date_updated", ""),
            "description": item.get("notes", ""),
            "apply_url": item.get("url", ""),
            "is_remote": "remote" in loc.lower(),
            "sponsorship": item.get("sponsorship", ""),
            "terms": item.get("terms", []),
        }
        for loc in item.get("locations", ["Remote"])
    ]


def _fetch_simplify_url(url: str, source: str, label: str) -> list[dict]:
    console.print(f"[cyan]Fetching {label}...[/cyan]")
    try:
        r = requests.get(url, timeout=30)
        r.raise_for_status()
        jobs = []
        for item in r.json():
            if not item.get("active", True):
                continue
            if not right_level(item.get("title", "")):
                continue
            jobs.extend(_simplify_item_to_jobs(item, source))
        console.print(f"[green]{label}: {len(jobs)} listings[/green]")
        return jobs
    except Exception as e:
        console.print(f"[red]{label} failed: {e}[/red]")
        return []


def fetch_simplify_jobs() -> list[dict]:
    return _fetch_simplify_url(SIMPLIFY_URL, "SimplifyJobs", "SimplifyJobs")


def fetch_new_grad_jobs() -> list[dict]:
    return _fetch_simplify_url(OFFSEASON_URL, "NewGrad", "New Grad positions")


def fetch_linkedin_jobs(keywords: str, location: str, pages: int = 2) -> list[dict]:
    console.print(f"[cyan]Fetching LinkedIn: '{keywords}' in '{location}'...[/cyan]")
    jobs = []
    for page in range(pages):
        params = {
            "keywords": keywords,
            "location": location,
            "f_E": LINKEDIN_LEVELS[search_plan()["level"]],
            "start": page * 25,
            "count": 25,
        }
        try:
            r = requests.get(LINKEDIN_BASE, params=params, headers=HEADERS, timeout=30)
            r.raise_for_status()
            soup = BeautifulSoup(r.text, "html.parser")
            found = 0
            for card in soup.select("li"):
                title_el = card.select_one("h3.base-search-card__title, .job-search-card__title")
                company_el = card.select_one("h4.base-search-card__subtitle, .job-search-card__company-name")
                location_el = card.select_one(".job-search-card__location")
                date_el = card.select_one("time")
                link_el = card.select_one("a.base-card__full-link, a[data-tracking-control-name]")
                if not title_el or not link_el:
                    continue
                job_url = link_el.get("href", "").split("?")[0]
                loc_text = location_el.get_text(strip=True) if location_el else location
                jobs.append({
                    "source": "LinkedIn",
                    "id": f"linkedin_{stable_id(job_url)}",
                    "title": title_el.get_text(strip=True),
                    "company": company_el.get_text(strip=True) if company_el else "",
                    "location": loc_text,
                    "url": job_url,
                    "date_posted": date_el.get("datetime", "") if date_el else "",
                    "description": "",
                    "apply_url": job_url,
                    "is_remote": "remote" in loc_text.lower(),
                    "sponsorship": "",
                    "terms": [],
                })
                found += 1
            if found == 0:
                break
            time.sleep(2)
        except Exception as e:
            console.print(f"[red]LinkedIn page {page} failed: {e}[/red]")
            break
    console.print(f"[green]LinkedIn: {len(jobs)} listings[/green]")
    return jobs


def fetch_wellfound_jobs() -> list[dict]:
    console.print("[cyan]Fetching Wellfound (startup jobs)...[/cyan]")
    jobs = []
    for query in search_plan()["queries"][:4]:
        try:
            r = requests.get(WELLFOUND_URL, params={"q": query, "remote": "true"}, headers=HEADERS, timeout=30)
            r.raise_for_status()
            soup = BeautifulSoup(r.text, "html.parser")
            for card in soup.select("div[class*='JobListing'], div[class*='job-listing'], div[data-test='JobListing']"):
                title_el = card.select_one("a[class*='title'], h2, h3")
                company_el = card.select_one("a[class*='company'], span[class*='company']")
                location_el = card.select_one("span[class*='location']")
                link_el = card.select_one("a[href*='/jobs/']")
                if not title_el:
                    continue
                href = link_el.get("href", "") if link_el else ""
                job_url = f"https://wellfound.com{href}" if href.startswith("/") else href
                jobs.append({
                    "source": "Wellfound",
                    "id": f"wellfound_{stable_id(job_url)}",
                    "title": title_el.get_text(strip=True),
                    "company": company_el.get_text(strip=True) if company_el else "",
                    "location": location_el.get_text(strip=True) if location_el else "Remote",
                    "url": job_url,
                    "date_posted": "",
                    "description": "",
                    "apply_url": job_url,
                    "is_remote": True,
                    "sponsorship": "",
                    "terms": [],
                })
            time.sleep(2)
        except Exception as e:
            console.print(f"[red]Wellfound '{query}' failed: {e}[/red]")
    console.print(f"[green]Wellfound: {len(jobs)} listings[/green]")
    return jobs


def _listing(source: str, id_, title: str, company: str, location: str, url: str, posted: str, description: str) -> dict:
    return {
        "source": source,
        "id": f"{source.lower()}_{id_}",
        "title": title,
        "company": company,
        "location": location,
        "url": url,
        "date_posted": posted,
        "description": BeautifulSoup(description, "html.parser").get_text(" ", strip=True)[:4000],
        "apply_url": url,
        "is_remote": "remote" in location.lower(),
        "sponsorship": "",
        "terms": [],
    }


def fetch_muse_jobs(pages: int = 5) -> list[dict]:
    """The Muse: every field, no key needed. It can't search by keyword, so filter by place and level."""
    console.print("[cyan]Fetching The Muse...[/cyan]")
    places = [l for l in SEARCH_LOCATIONS if "," in l] or [os.getenv("LOCATION", "San Francisco, CA")]
    jobs = []
    for place in places + ["Flexible / Remote"]:
        for page in range(pages):
            try:
                r = requests.get(MUSE_URL, params={
                    "page": page, "location": place, "level": MUSE_LEVELS[search_plan()["level"]],
                }, timeout=30)
                r.raise_for_status()
                results = r.json().get("results", [])
            except Exception as e:
                console.print(f"[red]The Muse failed: {e}[/red]")
                break
            for item in results:
                jobs.append(_listing(
                    "Muse", item["id"], item.get("name", ""), item.get("company", {}).get("name", ""),
                    "; ".join(l["name"] for l in item.get("locations", [])),
                    item.get("refs", {}).get("landing_page", ""), item.get("publication_date", ""),
                    item.get("contents", "")))
            if not results:
                break
    console.print(f"[green]The Muse: {len(jobs)} listings[/green]")
    return jobs


def fetch_adzuna_jobs() -> list[dict]:
    """Adzuna: the widest coverage of non-office jobs. Needs a free key from developer.adzuna.com."""
    app_id, app_key = os.getenv("ADZUNA_APP_ID"), os.getenv("ADZUNA_APP_KEY")
    if not app_id or not app_key:
        console.print("[dim]Adzuna: skipped (set ADZUNA_APP_ID and ADZUNA_APP_KEY to include it)[/dim]")
        return []
    console.print("[cyan]Fetching Adzuna...[/cyan]")
    jobs = []
    for query in search_plan()["queries"]:
        for place in SEARCH_LOCATIONS:
            params = {"app_id": app_id, "app_key": app_key, "what": query, "results_per_page": 50}
            if place != "United States":
                params["where"] = place.replace(" Bay Area", "")
            try:
                r = requests.get(f"{ADZUNA_URL}/1", params=params, timeout=30)
                r.raise_for_status()
            except requests.RequestException as e:
                # str(e) contains the URL, and the URL contains the key
                console.print(f"[red]Adzuna '{query}' failed: {type(e).__name__}[/red]")
                continue
            for item in r.json().get("results", []):
                jobs.append(_listing(
                    "Adzuna", item["id"], item.get("title", ""), item.get("company", {}).get("display_name", ""),
                    item.get("location", {}).get("display_name", ""), item.get("redirect_url", ""),
                    item.get("created", ""), item.get("description", "")))
    console.print(f"[green]Adzuna: {len(jobs)} listings[/green]")
    return jobs


def deduplicate(jobs: list[dict]) -> list[dict]:
    seen = set()
    unique = []
    for job in jobs:
        key = job.get("url", "").split("?")[0].rstrip("/")
        if key and key not in seen:
            seen.add(key)
            unique.append(job)
    return unique


def scrape_all() -> list[dict]:
    all_jobs = []

    all_jobs.extend(fetch_simplify_jobs())
    all_jobs.extend(fetch_new_grad_jobs())

    for query in search_plan()["queries"]:
        for location in SEARCH_LOCATIONS:
            all_jobs.extend(fetch_linkedin_jobs(keywords=query, location=location))
            time.sleep(3)

    all_jobs.extend(fetch_wellfound_jobs())
    all_jobs.extend(fetch_muse_jobs())
    all_jobs.extend(fetch_adzuna_jobs())

    deduped = deduplicate(all_jobs)
    console.print(f"\n[bold green]Total unique listings: {len(deduped)}[/bold green]")
    return deduped
