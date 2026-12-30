"""
Job matcher — shortlists listings by title, skills and location, then has Claude rate how
likely each one is to lead to an interview, based on your resume (see job_fit.py).
"""

from __future__ import annotations
import hashlib
import os
import re

from dotenv import load_dotenv

from job_fit import rate_jobs, right_level, search_plan, title_match
from resume_ai import ai_enabled

load_dotenv()

# Where you'd work, separated by semicolons: "Chicago, IL; Milwaukee, WI". "anywhere" = no limit.
# Blank = Bay Area, plus elsewhere when housing or relocation is offered. Remote always counts.
JOB_LOCATIONS = [l.strip() for l in os.getenv("JOB_LOCATIONS", "").split(";") if l.strip()]
SEARCH_LOCATIONS = [
    "United States" if l.lower() == "anywhere" else l for l in JOB_LOCATIONS
] or ["San Francisco Bay Area", "United States"]

# Below this, Claude thinks an interview is unlikely
MIN_FIT_SCORE = int(os.getenv("MIN_FIT_SCORE", "60"))
# Most listings to have Claude rate per run, best keyword matches first
FIT_MAX_JOBS = int(os.getenv("FIT_MAX_JOBS", "200"))
MAX_RATED_PER_COMPANY = 10

BAY_AREA_KEYWORDS = [
    "san francisco", "sf", "bay area", "oakland", "berkeley", "san jose",
    "santa clara", "sunnyvale", "mountain view", "palo alto", "menlo park",
    "redwood city", "san mateo", "burlingame", "foster city", "fremont",
    "hayward", "walnut creek", "emeryville", "south san francisco",
    "san ramon", "pleasanton", "livermore", "concord", "richmond",
    "silicon valley", "east bay", "south bay", "peninsula", "marin",
    "sausalito", "mill valley", "san rafael", "novato", "ca, usa",
    "california", ", ca",
]

HOUSING_KEYWORDS = [
    "housing stipend", "relocation", "housing provided", "corporate housing",
    "housing assistance", "moving stipend", "relocation package",
    "housing allowance", "furnished", "intern housing", "subsidized housing",
    "housing support", "relocation assistance", "accommodation",
]

MAJOR_CITY_KEYWORDS = [
    "new york", "nyc", "seattle", "austin", "boston", "chicago",
    "los angeles", "la,", "denver", "atlanta", "raleigh", "washington dc",
    "washington, dc", "san diego", "portland", "minneapolis",
]

HIGH_STIPEND_COMPANIES = {
    "google", "meta", "apple", "amazon", "microsoft", "stripe", "airbnb",
    "uber", "lyft", "salesforce", "twitter", "netflix", "nvidia", "adobe",
    "linkedin", "pinterest", "dropbox", "square", "block", "palantir",
    "databricks", "snowflake", "figma", "notion", "coinbase", "robinhood",
    "github", "shopify", "twilio", "cloudflare", "doordash", "instacart",
    "openai", "anthropic", "scale ai", "waymo", "tesla",
}


HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/122.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.5",
}


def stable_id(text: str) -> str:
    """Same id on every run (unlike hash()), so applied.json can recognise a job later."""
    return hashlib.sha1(text.encode()).hexdigest()[:16]


def _text(job: dict) -> str:
    return " ".join([
        job.get("title", ""),
        job.get("company", ""),
        job.get("description", ""),
        job.get("location", ""),
        job.get("sponsorship", ""),
        " ".join(job.get("terms", [])),
    ]).lower()


def is_bay_area(job: dict) -> bool:
    """Local to you: in JOB_LOCATIONS if set, otherwise the Bay Area."""
    loc = job.get("location", "").lower()
    if JOB_LOCATIONS:
        return any(place.split(",")[0].lower() in loc for place in JOB_LOCATIONS)
    return any(kw in loc for kw in BAY_AREA_KEYWORDS)


def is_remote(job: dict) -> bool:
    loc = job.get("location", "").lower()
    return job.get("is_remote", False) or "remote" in loc


def has_housing_or_stipend(job: dict, text: str = None) -> bool:
    if text is None:
        text = _text(job)
    company = job.get("company", "").lower()
    if any(c in company for c in HIGH_STIPEND_COMPANIES):
        return True
    return any(kw in text for kw in HOUSING_KEYWORDS)


def is_major_city_with_stipend(job: dict) -> bool:
    loc = job.get("location", "").lower()
    company = job.get("company", "").lower()
    return (
        any(kw in loc for kw in MAJOR_CITY_KEYWORDS)
        and any(c in company for c in HIGH_STIPEND_COMPANIES)
    )


def passes_location_filter(job: dict) -> bool:
    if job.get("source") == "Handshake" and not job.get("location"):
        return True  # couldn't read the location; don't drop the job for that
    if JOB_LOCATIONS:
        return "anywhere" in [p.lower() for p in JOB_LOCATIONS] or is_bay_area(job) or is_remote(job)
    return (
        is_bay_area(job)
        or is_remote(job)
        or has_housing_or_stipend(job)
        or is_major_city_with_stipend(job)
    )


def score_job(job: dict) -> tuple[int, list[str]]:
    """Quick 0-100 keyword score, used to pick which jobs are worth a closer look."""
    if not right_level(job.get("title", "")):
        return 0, ["Wrong seniority"]
    text = _text(job)
    reasons = []

    title = title_match(job.get("title", ""))
    if title:
        reasons.append(f"Title match: {title:.0%}")
    skills = [s for s in search_plan()["skills"] if re.search(rf"(?<!\w){re.escape(s.lower())}(?!\w)", text)]
    if skills:
        reasons.append(f"Skills: {', '.join(skills[:6])}")
    if not title and not skills:
        return 0, ["Unrelated to your resume"]

    score = round(title * 50) + min(30, len(skills) * 5)
    if is_bay_area(job):
        score += 15
        reasons.append("Local")
    elif is_remote(job):
        score += 10
        reasons.append("Remote")
    if has_housing_or_stipend(job, text):
        score += 5
        reasons.append("Housing/stipend likely")
    return min(score, 100), reasons


def _shortlist(jobs: list[dict]) -> list[dict]:
    """Best keyword matches, without letting one big employer take every slot."""
    picked, per_company = [], {}
    for job in jobs:
        company = job.get("company", "").lower()
        if per_company.get(company, 0) < MAX_RATED_PER_COMPANY:
            per_company[company] = per_company.get(company, 0) + 1
            picked.append(job)
        if len(picked) == FIT_MAX_JOBS:
            break
    return picked


def filter_and_rank(jobs: list[dict], min_score: int = 25) -> list[dict]:
    """Jobs worth applying to, most likely first. match_score is Claude's rating when AI is on."""
    scored = []
    for job in jobs:
        if not passes_location_filter(job):
            continue
        score, reasons = score_job(job)
        if score >= min_score:
            job["match_score"] = job["keyword_score"] = score
            job["match_reasons"] = reasons
            job["is_bay_area"] = is_bay_area(job)
            job["is_remote"] = is_remote(job)
            job["has_housing"] = has_housing_or_stipend(job)
            scored.append(job)
    scored.sort(key=lambda j: j["match_score"], reverse=True)

    if not ai_enabled():
        print("[WARN] ANTHROPIC_API_KEY is not set, so jobs are ranked by keywords only.")
        return scored

    shortlist = _shortlist(scored)
    print(f"Rating {len(shortlist)} of {len(scored)} matching jobs against your resume...")
    ratings = rate_jobs(shortlist)
    if shortlist and not ratings:
        print("[WARN] None could be rated, so jobs are ranked by keywords only.")
        return scored

    likely = []
    for job in shortlist:
        rating = ratings.get(job["id"])
        if not rating or rating["score"] < MIN_FIT_SCORE:
            continue
        job["match_score"] = rating["score"]
        job["match_reasons"] = [rating["reason"]] + ([f"Gap: {rating['missing']}"] if rating["missing"] else [])
        likely.append(job)
    likely.sort(key=lambda j: (j["match_score"], j["keyword_score"]), reverse=True)
    print(f"{len(likely)} rated {MIN_FIT_SCORE}+ for your chances of an interview.")
    return likely
