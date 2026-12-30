"""
Platform-specific scrapers for big company recruiting sites.
Targets Greenhouse, Lever, and Workday — the three platforms
that cover the majority of tech job postings.
"""

import html
import requests
from concurrent.futures import ThreadPoolExecutor, as_completed
from bs4 import BeautifulSoup
from rich.console import Console
from job_fit import right_level, search_plan
from matcher import HEADERS, stable_id

console = Console()

GREENHOUSE_COMPANIES = [
    ("stripe", "stripe"),
    ("airbnb", "airbnb"),
    ("notion", "notion"),
    ("figma", "figma"),
    ("dropbox", "dropbox"),
    ("coinbase", "coinbase"),
    ("robinhood", "robinhood"),
    ("doordash", "doordash"),
    ("instacart", "instacart"),
    ("twilio", "twilio"),
    ("cloudflare", "cloudflare"),
    ("databricks", "databricks"),
    ("snowflake", "snowflake"),
    ("brex", "brex"),
    ("plaid", "plaid"),
    ("scale-ai", "scaleai"),
    ("benchling", "benchling"),
    ("lattice", "lattice"),
    ("gusto", "gusto"),
    ("rippling", "rippling"),
    ("verkada", "verkada"),
    ("planet", "planet"),
    ("chime", "chime"),
    ("opendoor", "opendoor"),
    ("lyft", "lyft"),
    ("duolingo", "duolingo"),
    ("klaviyo", "klaviyo"),
    ("mongodb", "mongodb"),
    ("hashicorp", "hashicorp"),
    ("mixpanel", "mixpanel"),
    ("asana", "asana"),
    ("zendesk", "zendesk"),
    ("okta", "okta"),
    ("pagerduty", "pagerduty"),
]

LEVER_COMPANIES = [
    ("netflix", "Netflix"),
    ("reddit", "Reddit"),
    ("twitter", "Twitter"),
    ("squarespace", "Squarespace"),
    ("canva", "Canva"),
    ("atlassian", "Atlassian"),
    ("shopify", "Shopify"),
    ("hubspot", "HubSpot"),
    ("intercom", "Intercom"),
    ("segment", "Segment"),
    ("mixpanel", "Mixpanel"),
    ("amplitude", "Amplitude"),
    ("airtable", "Airtable"),
    ("linear", "Linear"),
    ("vercel", "Vercel"),
    ("retool", "Retool"),
    ("mercury", "Mercury"),
    ("ramp", "Ramp"),
    ("carta", "Carta"),
    ("checkr", "Checkr"),
    ("faire", "Faire"),
    ("coda", "Coda"),
    ("loom", "Loom"),
    ("miro", "Miro"),
    ("figma", "Figma"),
]

# (name, host, tenant, site). From a Workday careers page address:
# https://{host}.myworkdayjobs.com/{site}, where the tenant is normally the first part of the host
WORKDAY_COMPANIES = [
    ("Nvidia", "nvidia.wd5", "nvidia", "NVIDIAExternalCareerSite"),
    ("Salesforce", "salesforce.wd12", "salesforce", "External_Career_Site"),
    ("Adobe", "adobe.wd5", "adobe", "external_experienced"),
    ("Boeing", "boeing.wd1", "boeing", "EXTERNAL_CAREERS"),
    ("RTX", "globalhr.wd5", "globalhr", "REC_RTX_Ext_Gateway"),
]


def fetch_greenhouse(company_slug: str, company_name: str) -> list[dict]:
    url = f"https://boards-api.greenhouse.io/v1/boards/{company_slug}/jobs?content=true"
    try:
        r = requests.get(url, headers=HEADERS, timeout=15)
        if r.status_code != 200:
            return []
        jobs = []
        for job in r.json().get("jobs", []):
            title = job.get("title", "")
            if not right_level(title):
                continue
            location = job.get("location", {}).get("name", "")
            apply_url = job.get("absolute_url", "")
            jobs.append({
                "source": "Greenhouse",
                "id": f"greenhouse_{job.get('id', '')}",
                "title": title,
                "company": company_name.title(),
                "location": location,
                "url": apply_url,
                "date_posted": job.get("updated_at", ""),
                "description": BeautifulSoup(html.unescape(job.get("content", "")), "html.parser").get_text(" ", strip=True)[:4000],
                "apply_url": apply_url,
                "is_remote": "remote" in location.lower(),
                "sponsorship": "",
                "terms": [],
            })
        return jobs
    except Exception:
        return []


def fetch_lever(company_slug: str, company_name: str) -> list[dict]:
    url = f"https://api.lever.co/v0/postings/{company_slug}?mode=json"
    try:
        r = requests.get(url, headers=HEADERS, timeout=15)
        if r.status_code != 200:
            return []
        jobs = []
        for job in r.json():
            title = job.get("text", "")
            if not right_level(title):
                continue
            categories = job.get("categories", {})
            location = categories.get("location", categories.get("office", ""))
            apply_url = job.get("hostedUrl", "")
            jobs.append({
                "source": "Lever",
                "id": f"lever_{job.get('id', '')}",
                "title": title,
                "company": company_name,
                "location": location,
                "url": apply_url,
                "date_posted": "",
                "description": job.get("descriptionPlain", "")[:4000],
                "apply_url": apply_url,
                "is_remote": "remote" in location.lower(),
                "sponsorship": "",
                "terms": [],
            })
        return jobs
    except Exception:
        return []


def fetch_workday(company: str, host: str, tenant: str, site: str) -> list[dict]:
    jobs = {}
    for query in search_plan()["queries"][:4]:
        try:
            for job in _search_workday(company, host, tenant, site, query):
                jobs[job["id"]] = job
        except Exception as e:
            console.print(f"[red]Workday {company} failed: {e}[/red]")
            break
    return list(jobs.values())


def _search_workday(company: str, host: str, tenant: str, site: str, query: str) -> list[dict]:
    base = f"https://{host}.myworkdayjobs.com"
    r = requests.post(
        f"{base}/wday/cxs/{tenant}/{site}/jobs",
        json={"appliedFacets": {}, "limit": 20, "offset": 0, "searchText": query},
        headers={**HEADERS, "Accept": "application/json"},
        timeout=15,
    )
    r.raise_for_status()
    jobs = []
    for job in r.json().get("jobPostings", []):
        title, path = job.get("title", ""), job.get("externalPath", "")
        if not path or not right_level(title):
            continue
        location = job.get("locationsText", "")
        apply_url = f"{base}/{site}{path}"
        jobs.append({
            "source": "Workday",
            "id": f"workday_{tenant}_{stable_id(path)}",
            "title": title,
            "company": company,
            "location": location,
            "url": apply_url,
            "date_posted": job.get("postedOn", ""),
            "description": "",  # search results don't include it
            "apply_url": apply_url,
            "is_remote": "remote" in location.lower(),
            "sponsorship": "",
            "terms": [],
        })
    return jobs


def _fetch_parallel(fetch_fn, companies: list, workers: int = 8) -> list[dict]:
    jobs = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(fetch_fn, slug, name): name for slug, name in companies}
        for future in as_completed(futures):
            jobs.extend(future.result())
    return jobs


def fetch_all_greenhouse() -> list[dict]:
    console.print("[cyan]Fetching Greenhouse companies...[/cyan]")
    jobs = _fetch_parallel(fetch_greenhouse, GREENHOUSE_COMPANIES)
    console.print(f"[green]Greenhouse: {len(jobs)} listings[/green]")
    return jobs


def fetch_all_lever() -> list[dict]:
    console.print("[cyan]Fetching Lever companies...[/cyan]")
    jobs = _fetch_parallel(fetch_lever, LEVER_COMPANIES)
    console.print(f"[green]Lever: {len(jobs)} listings[/green]")
    return jobs


def fetch_all_workday() -> list[dict]:
    console.print("[cyan]Fetching Workday companies...[/cyan]")
    jobs = []
    with ThreadPoolExecutor(max_workers=5) as pool:
        futures = {pool.submit(fetch_workday, *entry): entry[0] for entry in WORKDAY_COMPANIES}
        for future in as_completed(futures):
            jobs.extend(future.result())
    console.print(f"[green]Workday: {len(jobs)} listings[/green]")
    return jobs


def scrape_platforms() -> list[dict]:
    all_jobs = []
    all_jobs.extend(fetch_all_greenhouse())
    all_jobs.extend(fetch_all_lever())
    all_jobs.extend(fetch_all_workday())
    console.print(f"[bold green]Platform scrapers: {len(all_jobs)} total[/bold green]")
    return all_jobs
