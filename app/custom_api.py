"""HTTP API for the custom two-division format.

Two routers:
  * `router`        - season-scoped endpoints (explicit season id)
  * `current_router` - /api/custom/* convenience layer that operates on the
                        single current season, which is what the UI drives.
"""
from __future__ import annotations

import base64
import hashlib
import os
import random
import secrets
from datetime import datetime, timezone

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel
from sqlalchemy import text
from sqlmodel import Session, delete, select

from app import custom_league, fpldraft_client, setup_league
from app.db import ENGINE
from app.league_models import Division, Season
from app.mirror_models import MirrorEntry, MirrorLink, MirrorMatch
from app.models import Gameweek
from app.schedule_models import EntryPoints, Fixture, FixtureLineupSnapshot, LeagueMeta, Rivalry, ScoreMismatch
from app.settings_models import Setting

LEAGUE_NAME_KEY = "league_name"
DEFAULT_LEAGUE_NAME = "Branksbowl"
ADMIN_PW_KEY = "admin_password_hash"


def _league_name(s: Session) -> str:
    row = s.get(Setting, LEAGUE_NAME_KEY)
    return row.value if row and row.value else DEFAULT_LEAGUE_NAME


def _hash_password(pw: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt, 120_000)
    return f"{salt.hex()}${dk.hex()}"


def _verify_password(pw: str, stored: str) -> bool:
    try:
        salt_hex, dk_hex = stored.split("$", 1)
        dk = hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt_hex), 120_000)
        return secrets.compare_digest(dk.hex(), dk_hex)
    except Exception:
        return False

router = APIRouter(prefix="/api/seasons", tags=["custom-league"])
current_router = APIRouter(prefix="/api/custom", tags=["custom-current"])


def require_admin(authorization: str | None = Header(default=None)) -> bool:
    """HTTP Basic gate for admin actions. Username from env (default 'admin').
    Password: a hash set via the UI if present, otherwise the env/default 'admin'."""
    user = os.environ.get("ADMIN_USER", "admin")
    unauth = HTTPException(401, "Admin login required", headers={"WWW-Authenticate": "Basic"})
    if not authorization or not authorization.startswith("Basic "):
        raise unauth
    try:
        u, p = base64.b64decode(authorization.split(" ", 1)[1]).decode().split(":", 1)
    except Exception:
        raise unauth
    if not secrets.compare_digest(u, user):
        raise unauth
    with Session(ENGINE) as s:
        stored = s.get(Setting, ADMIN_PW_KEY)
    if stored and stored.value:
        if not _verify_password(p, stored.value):
            raise unauth
    elif not secrets.compare_digest(p, os.environ.get("ADMIN_PASS", "admin")):
        raise unauth
    return True


# ========================= season-scoped ================================
def _season(s: Session, season_id: int) -> Season:
    obj = s.get(Season, season_id)
    if obj is None:
        raise HTTPException(404, f"No season {season_id}")
    return obj


@router.post("/{season_id}/schedule/generate")
def generate_schedule(season_id: int, seed: int | None = None) -> dict:
    with Session(ENGINE) as s:
        try:
            return custom_league.generate_and_store_schedule(s, _season(s, season_id), seed)
        except ValueError as e:
            raise HTTPException(400, str(e))


@router.get("/{season_id}/custom-table")
def custom_table(season_id: int) -> dict:
    with Session(ENGINE) as s:
        try:
            return custom_league.standings(s, _season(s, season_id))
        except ValueError as e:
            raise HTTPException(400, str(e))


# ========================= current-season layer =========================
def _current(s: Session) -> Season | None:
    return s.exec(select(Season).order_by(Season.id.desc())).first()


def _resolve_season(s: Session, season_id: int | None) -> Season | None:
    """Explicit season_id (e.g. picking a past season) or else the current one."""
    return _season(s, season_id) if season_id is not None else _current(s)


def _ensure_season(s: Session) -> Season:
    cur = _current(s)
    return cur or setup_league.create_season(s, "Draft League", split_gameweek=35)


def _stage1_divisions(s: Session, season: Season) -> list[Division]:
    return s.exec(
        select(Division).where(Division.season_id == season.id, Division.stage == 1)
        .order_by(Division.tier)
    ).all()


def _ensure_divisions(s: Session, season: Season) -> tuple[Division, Division]:
    divs = _stage1_divisions(s, season)
    names = ["Division A", "Division B"]
    while len(divs) < 2:
        tier = len(divs) + 1
        setup_league.create_division(s, season.id, stage=1, tier=tier, name=names[tier - 1])
        divs = _stage1_divisions(s, season)
    return divs[0], divs[1]


def _division_entries(s: Session, division_id: int) -> list[dict]:
    rows = s.exec(
        select(MirrorEntry).where(MirrorEntry.division_id == division_id)
        .order_by(MirrorEntry.id)
    ).all()
    return [{"name": e.manager_name, "entry_id": e.entry_id}
            for e in rows if e.entry_id is not None]


def _status(s: Session, season: Season) -> dict:
    divs = _stage1_divisions(s, season)
    divisions = []
    for d in divs:
        entries = _division_entries(s, d.id)
        divisions.append({"division_id": d.id, "division_name": d.name,
                          "teams": len(entries), "entries": entries})
    fixtures_generated = s.exec(
        select(Fixture).where(Fixture.season_id == season.id).limit(1)).first() is not None
    points_synced = s.exec(
        select(EntryPoints).where(EntryPoints.season_id == season.id).limit(1)).first() is not None
    size = custom_league.DIVISION_SIZE
    sizes = [x["teams"] for x in divisions]
    both_filled = len(divisions) == 2 and all(n > 0 for n in sizes)
    equal = both_filled and len(set(sizes)) == 1 and sizes[0] >= 2
    # Rosters can be saved part-filled, so "ready" means every seat has a team.
    rosters_full = len(divisions) == 2 and all(n == size for n in sizes)
    teams_missing = sum(max(0, size - n) for n in sizes) + size * (2 - len(divisions))

    meta = s.get(LeagueMeta, season.id)
    return {
        "has_season": True, "season_id": season.id,
        "divisions": divisions, "both_filled": both_filled, "sizes_equal": equal,
        "division_size": size, "rosters_full": rosters_full, "teams_missing": teams_missing,
        "fixtures_generated": fixtures_generated, "points_synced": points_synced,
        "fixtures_generated_at": meta.fixtures_generated_at if meta else None,
        "points_synced_at": meta.points_synced_at if meta else None,
        "can_generate": rosters_full and not fixtures_generated,
    }


class TeamsIn(BaseModel):
    division_a: list[int]  # FPL Draft team (entry) ids
    division_b: list[int]


def _entry_name(pub: dict, entry_id: int) -> str:
    e = pub.get("entry") or pub
    nm = f"{e.get('player_first_name', '')} {e.get('player_last_name', '')}".strip()
    return nm or e.get("name") or f"Team {entry_id}"


def _team_name(pub: dict, entry_id: int) -> str:
    """The manager's own draft team name (FPL Draft's `entry.name`), as distinct
    from their real name - shown when a viewer toggles to team names."""
    e = pub.get("entry") or pub
    return e.get("name") or f"Team {entry_id}"


@current_router.get("/status")
def status(season_id: int | None = None) -> dict:
    with Session(ENGINE) as s:
        season = _resolve_season(s, season_id)
        if season is None:
            return {"has_season": False}
        return _status(s, season)


@current_router.get("/settings")
def get_settings() -> dict:
    with Session(ENGINE) as s:
        return {"league_name": _league_name(s)}


class SettingsIn(BaseModel):
    league_name: str


@current_router.post("/settings")
def set_settings(body: SettingsIn, _admin: bool = Depends(require_admin)) -> dict:
    name = body.league_name.strip()
    if not name:
        raise HTTPException(400, "League name can't be empty.")
    if len(name) > 40:
        raise HTTPException(400, "League name too long (max 40 characters).")
    with Session(ENGINE) as s:
        row = s.get(Setting, LEAGUE_NAME_KEY) or Setting(key=LEAGUE_NAME_KEY)
        row.value = name
        s.add(row)
        s.commit()
        return {"league_name": name}


class PasswordIn(BaseModel):
    new_password: str


@current_router.post("/password")
def change_password(body: PasswordIn, _admin: bool = Depends(require_admin)) -> dict:
    pw = body.new_password
    if len(pw) < 4:
        raise HTTPException(400, "Password must be at least 4 characters.")
    with Session(ENGINE) as s:
        row = s.get(Setting, ADMIN_PW_KEY) or Setting(key=ADMIN_PW_KEY)
        row.value = _hash_password(pw)
        s.add(row)
        s.commit()
    return {"ok": True}


class DivisionNameIn(BaseModel):
    name: str


@current_router.post("/divisions/{division_id}/name")
def rename_division(division_id: int, body: DivisionNameIn,
                    _admin: bool = Depends(require_admin)) -> dict:
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "Division name can't be empty.")
    if len(name) > 40:
        raise HTTPException(400, "Division name too long (max 40 characters).")
    with Session(ENGINE) as s:
        d = s.get(Division, division_id)
        if d is None:
            raise HTTPException(404, f"No division {division_id}")
        d.name = name
        s.add(d)
        s.commit()
        return {"id": division_id, "name": name}


class SwapTeamIn(BaseModel):
    old_entry_id: int
    new_entry_id: int


@current_router.post("/swap-team")
def swap_team(body: SwapTeamIn, _admin: bool = Depends(require_admin)) -> dict:
    """Replace one team with another across the current season, keeping the
    schedule intact - for fixing a wrong id or a manager who's been replaced."""
    old, new = body.old_entry_id, body.new_entry_id
    if old == new:
        raise HTTPException(400, "The two teams are the same.")
    with Session(ENGINE) as s:
        season = _current(s)
        if season is None:
            raise HTTPException(400, "No current season.")
        div_ids = [d.id for d in _stage1_divisions(s, season)]
        entry = s.exec(select(MirrorEntry).where(
            MirrorEntry.division_id.in_(div_ids), MirrorEntry.entry_id == old)).first()
        if entry is None:
            raise HTTPException(400, f"Team {old} isn't in this season.")
        if s.exec(select(MirrorEntry).where(
                MirrorEntry.division_id.in_(div_ids), MirrorEntry.entry_id == new)).first():
            raise HTTPException(400, f"Team {new} is already in this season.")
        with httpx.Client() as client:
            try:
                pub = fpldraft_client.fetch_entry_public(client, new)
                name = _entry_name(pub, new)
                team = _team_name(pub, new)
            except Exception:
                raise HTTPException(400, f"Team id {new} isn't a valid FPL Draft team.")
        entry.entry_id = new
        entry.league_entry_id = new
        entry.manager_name = name
        entry.team_name = team
        s.add(entry)
        for f in s.exec(select(Fixture).where(Fixture.season_id == season.id)).all():
            changed = False
            if f.home_entry == old:
                f.home_entry = new; changed = True
            if f.away_entry == old:
                f.away_entry = new; changed = True
            if changed:
                s.add(f)
        for r in s.exec(select(Rivalry).where(Rivalry.season_id == season.id)).all():
            changed = False
            if r.entry_a == old:
                r.entry_a = new; changed = True
            if r.entry_b == old:
                r.entry_b = new; changed = True
            if changed:
                s.add(r)
        s.exec(delete(EntryPoints).where(
            EntryPoints.season_id == season.id, EntryPoints.entry_id == old))
        s.commit()
        # Pull the incoming team's points so the tables fill back in.
        try:
            from app.sync import sync_gameweeks_only
            sync_gameweeks_only()
            custom_league.sync_points(s, season)
        except Exception:
            pass
        return {"swapped": {"old": old, "new": new, "name": name}}


@current_router.get("/seasons")
def list_seasons() -> list[dict]:
    """Every season ever created, newest first - powers the season picker."""
    with Session(ENGINE) as s:
        cur = _current(s)
        rows = s.exec(select(Season).order_by(Season.id.desc())).all()
        return [{"id": sn.id, "name": sn.name, "archived_at": sn.archived_at,
                 "is_current": cur is not None and sn.id == cur.id} for sn in rows]


class NewSeasonIn(BaseModel):
    name: str = ""


@current_router.post("/seasons/new")
def new_season(body: NewSeasonIn = NewSeasonIn(), _admin: bool = Depends(require_admin)) -> dict:
    """Archive the current season (read-only forever after) and start a fresh one."""
    with Session(ENGINE) as s:
        season = _current(s)
        has_fixtures = season is not None and s.exec(
            select(Fixture).where(Fixture.season_id == season.id).limit(1)).first() is not None
        if not has_fixtures:
            raise HTTPException(400, "Generate this season's fixtures before starting a new one.")
        season.archived_at = datetime.now(timezone.utc).isoformat()
        s.add(season)
        s.commit()
        name = body.name.strip() or "Draft League"
        new = setup_league.create_season(s, name, split_gameweek=35)
        _ensure_divisions(s, new)
        return _status(s, new)


def _purge_season(s: Session, season: Season) -> None:
    """Permanently delete every row belonging to a season, including the season
    itself. Children are cleared before their parents (all via bulk deletes, in
    order) so this is safe under Postgres' enforced foreign keys - SQLite doesn't
    enforce them, so a partial delete only shows up once hosted."""
    div_ids = [d.id for d in
               s.exec(select(Division).where(Division.season_id == season.id)).all()]
    if div_ids:
        for tbl in (MirrorEntry, MirrorLink, MirrorMatch):
            s.exec(delete(tbl).where(tbl.division_id.in_(div_ids)))
    s.exec(delete(Division).where(Division.season_id == season.id))
    s.exec(delete(Fixture).where(Fixture.season_id == season.id))
    s.exec(delete(EntryPoints).where(EntryPoints.season_id == season.id))
    s.exec(delete(Rivalry).where(Rivalry.season_id == season.id))
    s.exec(delete(LeagueMeta).where(LeagueMeta.season_id == season.id))
    s.exec(delete(FixtureLineupSnapshot).where(FixtureLineupSnapshot.season_id == season.id))
    s.exec(delete(Season).where(Season.id == season.id))


@current_router.delete("/seasons/{season_id}")
def delete_season(season_id: int, _admin: bool = Depends(require_admin)) -> dict:
    """Permanently delete an archived season and all its data. Can't touch the
    current season this way - archive it (Start new season) first."""
    with Session(ENGINE) as s:
        season = s.get(Season, season_id)
        if season is None:
            raise HTTPException(404, f"No season {season_id}")
        if not season.archived_at:
            raise HTTPException(400, "Can't delete the current season - start a new one first "
                                     "to archive it, then delete it.")
        _purge_season(s, season)
        s.commit()
        return {"deleted": season_id}


class RenameSeasonIn(BaseModel):
    name: str


@current_router.post("/seasons/{season_id}/rename")
def rename_season(season_id: int, body: RenameSeasonIn, _admin: bool = Depends(require_admin)) -> dict:
    """Rename any season (used from Setup to tidy up archived-season names)."""
    with Session(ENGINE) as s:
        season = s.get(Season, season_id)
        if season is None:
            raise HTTPException(404, f"No season {season_id}")
        name = body.name.strip()
        if not name:
            raise HTTPException(400, "Name can't be empty.")
        season.name = name
        s.add(season)
        s.commit()
        return {"id": season_id, "name": name}


@current_router.post("/teams")
def set_teams(body: TeamsIn, _admin: bool = Depends(require_admin)) -> dict:
    """Set each division's roster from team ids. Part-filled rosters are fine - save
    the ids you have and add the rest later; fixture generation stays blocked until
    both divisions are full. Names are pulled from the site; every id is validated
    first, so an invalid id blocks the save (not silently)."""
    a, b = body.division_a, body.division_b
    size = custom_league.DIVISION_SIZE
    if len(a) > size or len(b) > size:
        raise HTTPException(400, f"A division holds at most {size} teams "
                                 f"(got {len(a)} and {len(b)}).")
    ids = a + b
    if len(set(ids)) != len(ids):
        raise HTTPException(400, "Team ids must be unique - a team can't be in both divisions.")

    # Validate + resolve names up front. A bad id aborts the whole save.
    names: dict[int, str] = {}
    team_names: dict[int, str] = {}
    bad: list[int] = []
    with httpx.Client() as client:
        for eid in ids:
            try:
                pub = fpldraft_client.fetch_entry_public(client, eid)
                names[eid] = _entry_name(pub, eid)
                team_names[eid] = _team_name(pub, eid)
            except Exception:
                bad.append(eid)
    if bad:
        raise HTTPException(400, f"These team ids aren't valid FPL Draft teams: "
                                 f"{', '.join(map(str, bad))}. Check and re-enter them.")

    with Session(ENGINE) as s:
        season = _ensure_season(s)
        if s.exec(select(Fixture).where(Fixture.season_id == season.id).limit(1)).first():
            raise HTTPException(400, "Fixtures already generated and locked - start a new season to change teams.")
        div_a, div_b = _ensure_divisions(s, season)
        for div, lst in ((div_a, a), (div_b, b)):
            s.exec(delete(MirrorEntry).where(MirrorEntry.division_id == div.id))
            s.exec(delete(MirrorLink).where(MirrorLink.division_id == div.id))
            for eid in lst:
                s.add(MirrorEntry(division_id=div.id, league_entry_id=eid,
                                  entry_id=eid, manager_name=names[eid], team_name=team_names[eid]))
        # Teams changed - any existing rivalries reference old ids, so clear them.
        s.exec(delete(Rivalry).where(Rivalry.season_id == season.id))
        s.commit()
        return _status(s, season)


@current_router.get("/auth-check")
def auth_check(_admin: bool = Depends(require_admin)) -> dict:
    return {"ok": True}


@current_router.get("/lookup")
def lookup(entry_id: int) -> dict:
    """Resolve a single team id to its manager name (for live feedback in Setup)."""
    with httpx.Client() as client:
        try:
            pub = fpldraft_client.fetch_entry_public(client, entry_id)
        except Exception:
            raise HTTPException(404, f"No FPL Draft team with id {entry_id}.")
    return {"entry_id": entry_id, "name": _entry_name(pub, entry_id)}


@current_router.get("/sample-ids")
def sample_ids(n: int = 14, _admin: bool = Depends(require_admin)) -> dict:
    """Find some real, valid FPL Draft team ids (for quick testing/filling)."""
    import random
    candidates = list(range(254800, 255260))
    random.shuffle(candidates)
    out, attempts = [], 0
    with httpx.Client() as client:
        for eid in candidates:
            if len(out) >= n or attempts >= 60:
                break
            attempts += 1
            try:
                out.append({"entry_id": eid,
                            "name": _entry_name(fpldraft_client.fetch_entry_public(client, eid), eid)})
            except Exception:
                continue
    return {"ids": out}


@current_router.post("/generate")
def generate(seed: int | None = None, _admin: bool = Depends(require_admin)) -> dict:
    with Session(ENGINE) as s:
        season = _current(s)
        if season is None:
            raise HTTPException(400, "Set up your two leagues first.")
        try:
            summary = custom_league.generate_and_store_schedule(s, season, seed)
        except ValueError as e:
            raise HTTPException(400, str(e))
        return {**summary, **_status(s, season)}


@current_router.post("/extend-schedule")
def extend_schedule(seed: int | None = None, _admin: bool = Depends(require_admin)) -> dict:
    """Append one more regular-season gameweek without touching existing fixtures.

    Brings a season that was locked to a shorter schedule up to full length. Safe
    to expose because it only ever adds, and it refuses once the next gameweek
    would collide with the playoffs - so it can't be run twice by accident.
    """
    with Session(ENGINE) as s:
        season = _current(s)
        if season is None:
            raise HTTPException(400, "Set up your two leagues first.")
        try:
            added = custom_league.append_balanced_week(s, season, seed)
        except ValueError as e:
            raise HTTPException(400, str(e))
        return {**added, **_status(s, season)}


def _flag_new_mismatches(s: Session, season: Season, final_up_to: int | None) -> None:
    """Best-effort: for each gameweek FPL Draft has newly *finalised* (not just
    reached the final whistle - its official total is interim until then),
    cross-check the official score against our live estimate (see
    custom_league.record_score_mismatches). Diagnostic only - never allowed
    to fail the sync it's piggybacking on.
    """
    try:
        if not final_up_to or final_up_to < 1:
            return
        meta = s.get(LeagueMeta, season.id) or LeagueMeta(season_id=season.id)
        if meta.mismatch_checked_gw is None:
            # First run: start from now rather than back-checking every past
            # gameweek (older flags came from the interim-score bug).
            meta.mismatch_checked_gw = final_up_to
            s.add(meta)
            s.commit()
            return
        if final_up_to <= meta.mismatch_checked_gw:
            return
        with httpx.Client() as client:
            for gw in range(meta.mismatch_checked_gw + 1, final_up_to + 1):
                custom_league.record_score_mismatches(s, season, client, gw)
                meta.mismatch_checked_gw = gw  # advance only once a gameweek's check succeeded
                s.add(meta)
                s.commit()
    except Exception:
        pass


@current_router.post("/sync-points")
def sync_points(_admin: bool = Depends(require_admin)) -> dict:
    with Session(ENGINE) as s:
        season = _current(s)
        if season is None:
            raise HTTPException(400, "Set up your two leagues first.")
        try:
            from app.sync import sync_gameweeks_only
            sync_gameweeks_only()  # keep 'finished' flags current before scoring
            s.expire_all()
            result = custom_league.sync_points(s, season)
            _flag_new_mismatches(s, season, result.get("final_up_to"))
            return result
        except ValueError as e:
            raise HTTPException(400, str(e))
        except Exception as e:
            raise HTTPException(502, f"Failed to fetch points: {e}")


REFRESH_STALE_SECONDS = 1800       # 30 minutes, normally
REFRESH_STALE_SECONDS_LIVE = 180   # 3 minutes, while a gameweek is actually in play


@current_router.post("/refresh")
def refresh() -> dict:
    """Public, throttled: re-pull results only if the last sync is stale.

    Cheap no-op when fresh, so it's safe to call on every page load without
    hammering FPL. Not admin-gated - viewers keep the data current just by visiting.
    Refreshes much more often while a gameweek is live, since that's when scores
    are actually moving.
    """
    with Session(ENGINE) as s:
        season = _current(s)
        if season is None:
            return {"synced": False, "last_updated": None}
        meta = s.get(LeagueMeta, season.id)
        last = meta.points_synced_at if meta else None
        live = s.exec(select(Gameweek).where(
            Gameweek.is_current == True, Gameweek.finished == False)).first() is not None  # noqa: E712
        stale_after = REFRESH_STALE_SECONDS_LIVE if live else REFRESH_STALE_SECONDS
        if last:
            try:
                age = (datetime.now(timezone.utc) - datetime.fromisoformat(last)).total_seconds()
                if age < stale_after:
                    return {"synced": False, "last_updated": last}
            except Exception:
                pass
        try:
            from app.sync import sync_gameweeks_only
            sync_gameweeks_only()
            s.expire_all()
            result = custom_league.sync_points(s, season)
            _flag_new_mismatches(s, season, result.get("final_up_to"))
        except Exception:
            return {"synced": False, "last_updated": last}
        meta = s.get(LeagueMeta, season.id)
        return {"synced": True, "last_updated": meta.points_synced_at if meta else None}


@current_router.get("/fixtures")
def fixtures(season_id: int | None = None) -> dict:
    with Session(ENGINE) as s:
        season = _resolve_season(s, season_id)
        if season is None:
            return {"gameweeks": []}
        a, b = custom_league.collect_divisions(s, season)
        names = {e.entry_id: e.manager_name for e in a + b}
        gwmeta = {g.id: g for g in s.exec(select(Gameweek)).all()}
        pts = {(p.entry_id, p.gameweek): p.points
               for p in s.exec(select(EntryPoints).where(EntryPoints.season_id == season.id)).all()}
        # Sort by id too, not just gameweek: without it the order within a
        # gameweek is whatever the engine hands back, which differs between
        # Postgres and SQLite and can shift under Postgres after any UPDATE to
        # the table. The shuffle below seeds off this order, so it has to be
        # deterministic or the fixture list quietly reorders itself.
        rows = s.exec(
            select(Fixture).where(Fixture.season_id == season.id)
            .order_by(Fixture.gameweek, Fixture.id)).all()

        # An archived season is a frozen historic record - it must never change
        # again. Gameweek ids are reused every real-world FPL season (upserted
        # in app.sync), so trusting the live Gameweek table forever would let a
        # future season's fresh "not finished yet" flags (and even a different
        # deadline_time for the same id) bleed into an old, closed-out season's
        # fixtures. finished_gameweeks() already guards standings()/playoffs()
        # against this; the fixture list needs the same guarantee.
        archived = season.archived_at is not None

        def gw_status(gw: int) -> str:
            if archived:
                return "finished"
            g = gwmeta.get(gw)
            if g is None:
                return "upcoming"
            if g.finished:
                return "finished"
            return "current" if g.is_current else "upcoming"

        def gw_deadline(gw: int) -> str | None:
            if archived:
                return None
            return gwmeta[gw].deadline_time if gw in gwmeta else None

        # FPL Draft doesn't compute an entry's official total until its
        # gameweek is fully processed (confirmed against the live API - it
        # comes back empty mid-gameweek), so EntryPoints has nothing for a
        # "current" gameweek yet, and can briefly still have nothing for a
        # gameweek we've just marked "finished" either (see
        # _awaiting_official_points below). For both, compute a live
        # provisional total per entry the same way the fixture-lineup view
        # does - "as close to live as possible" - for whichever entries have
        # published picks; a properly finished gameweek is untouched.
        live_pts: dict[tuple[int, int], int] = {}
        # Whether a real match from a current gameweek is being played right
        # now - a much tighter signal than "gameweek is current" (which spans
        # the whole multi-day round), used by the frontend to decide whether
        # its auto-refresh ticker should actually be ticking.
        match_in_play = False
        # A gameweek we've just decided is "finished" (real matches all over -
        # see app.sync) can still be waiting on FPL Draft to publish its own
        # official total, which lands separately and isn't guaranteed to be
        # instant. Keep computing a live estimate for one of those too, same
        # as a "current" gameweek, so scores don't blank out for the gap
        # between the two - it stops being needed the moment EntryPoints
        # actually has a row for it.
        def _awaiting_official_points(gw: int) -> bool:
            entry_ids = {f.home_entry for f in rows if f.gameweek == gw} | \
                        {f.away_entry for f in rows if f.gameweek == gw}
            return bool(entry_ids) and not all((eid, gw) in pts for eid in entry_ids)

        # What the frontend should actually call this gameweek. Real matches
        # finishing (gw_status "finished") isn't the same as the gameweek
        # being *locked in* - FPL Draft's own official total can take a while
        # to land after the final whistle (see _awaiting_official_points), and
        # until it does, every score on screen is still just our live
        # estimate. Keep reporting "current" through that gap so the League
        # tab's "Live now" card and the Fixtures grid's played-count both
        # keep showing (and don't mislabel a provisional score as final) -
        # it only flips to "finished" once EntryPoints actually has a row for
        # every entry in the gameweek.
        def display_status(gw: int) -> str:
            status = gw_status(gw)
            if status == "finished" and not archived and _awaiting_official_points(gw):
                return "current"
            return status

        current_gws = [] if archived else [gw for gw in gwmeta if display_status(gw) == "current"]
        # How many of an entry's points-contributing XI (after auto-subs) have
        # kicked off so far this gameweek, out of the total - shown on the
        # Fixtures grid / League "Live now" card as e.g. "(7/11)" next to a
        # still-live score, so it's clear the total is still filling in.
        live_played: dict[tuple[int, int], tuple[int, int]] = {}
        if current_gws:
            entries_by_gw: dict[int, set[int]] = {gw: set() for gw in current_gws}
            for f in rows:
                if f.gameweek in entries_by_gw:
                    entries_by_gw[f.gameweek] |= {f.home_entry, f.away_entry}
            with httpx.Client() as client:
                for gw in current_gws:
                    if custom_league.any_match_in_play(client, gw):
                        match_in_play = True
                for gw, entry_ids in entries_by_gw.items():
                    if not entry_ids:
                        continue
                    live_stats = custom_league.live_player_stats(client, gw)
                    closed_teams = custom_league.fixture_closed_teams(s, client, gw)
                    for entry_id, (total, played, of) in custom_league.live_points_for_gameweek(
                        s, client, list(entry_ids), gw, live_stats, closed_teams
                    ).items():
                        live_pts[(entry_id, gw)] = total
                        live_played[(entry_id, gw)] = (played, of)

        def gw_points(entry_id: int, gw: int) -> int | None:
            # A gameweek that isn't finished (or live) yet shouldn't surface a
            # score at all - even if EntryPoints has a row for it from a stale
            # sync against an older real-world calendar mapping of this same
            # gameweek id. Only "finished"/"current" (live) reveal a number.
            status = gw_status(gw)
            if status == "upcoming":
                return None
            # FPL Draft's own history endpoint (what sync_points reads into
            # EntryPoints) starts publishing a row for a gameweek - stuck on 0
            # - the moment it goes live, well before the real score is final.
            # So the stored row can't be trusted as "official" until the
            # gameweek has actually finished; before that, the live estimate
            # (same one the fixture-lineup modal computes) is the only honest
            # number. Once finished, EntryPoints wins - it's the same number
            # the League table reads - falling back to the live estimate only
            # for the brief gap where it hasn't landed yet.
            if status == "finished":
                official = pts.get((entry_id, gw))
                if official is not None:
                    return official
            return live_pts.get((entry_id, gw))

        def gw_played(entry_id: int, gw: int) -> tuple[int, int] | None:
            return live_played.get((entry_id, gw))

        weeks: dict[int, list] = {}
        for f in rows:
            home_played = gw_played(f.home_entry, f.gameweek)
            away_played = gw_played(f.away_entry, f.gameweek)
            weeks.setdefault(f.gameweek, []).append({
                "home": names.get(f.home_entry, str(f.home_entry)),
                "away": names.get(f.away_entry, str(f.away_entry)),
                "home_id": f.home_entry, "away_id": f.away_entry,
                "home_points": gw_points(f.home_entry, f.gameweek),
                "away_points": gw_points(f.away_entry, f.gameweek),
                "home_played": home_played[0] if home_played else None,
                "home_of": home_played[1] if home_played else None,
                "away_played": away_played[0] if away_played else None,
                "away_of": away_played[1] if away_played else None,
                "kind": f.kind,
            })

        # Stored order is the order the scheduler's backtracking happened to
        # settle on, which favours whoever sits early in the team list - so the
        # same managers head up every gameweek card. Reshuffle per gameweek from
        # a fixed seed: still stable for everyone viewing, but nobody's default.
        for gw, m in weeks.items():
            random.Random(f"{season.id}:{gw}").shuffle(m)

        meta = s.get(LeagueMeta, season.id)
        return {
            "generated_at": meta.fixtures_generated_at if meta else None,
            "last_updated": meta.points_synced_at if meta else None,
            "match_in_play": match_in_play,
            "gameweeks": [{"gameweek": gw,
                           "deadline": gw_deadline(gw),
                           "status": display_status(gw), "matches": m}
                          for gw, m in sorted(weeks.items())],
        }


@current_router.get("/fixture-lineups")
def fixture_lineups(gameweek: int, home: int, away: int, season_id: int | None = None) -> dict:
    """Both sides of one fixture: squads, who's played, live points.

    Best-effort - a side whose picks aren't published yet (or fails to fetch)
    comes back null rather than failing the whole request.
    """
    with Session(ENGINE) as s:
        season = _resolve_season(s, season_id)
        names: dict[int, str] = {}
        if season is not None:
            a, b = custom_league.collect_divisions(s, season)
            names = {e.entry_id: e.manager_name for e in a + b}

        # An archived season is a frozen historic record - same rule the
        # fixtures list uses, so a rolled-over gameweek id's fresh "not
        # finished" flag can't un-finish an old season's fixture here either.
        archived = season is not None and season.archived_at is not None
        gw = s.get(Gameweek, gameweek)
        finished = archived or bool(gw and gw.finished)
        season_id_for_snapshot = season.id if season is not None else None

        with httpx.Client() as client:
            live_stats = custom_league.live_player_stats(client, gameweek)
            closed_teams = custom_league.fixture_closed_teams(s, client, gameweek)
            home_lineup = custom_league.entry_lineup(
                s, client, home, gameweek, live_stats, season_id_for_snapshot, finished, closed_teams)
            away_lineup = custom_league.entry_lineup(
                s, client, away, gameweek, live_stats, season_id_for_snapshot, finished, closed_teams)

        # Once a gameweek is finished, its score comes from EntryPoints - the
        # exact row the League table reads - so it can never drift from the
        # table even after a later re-sync. Until then, FPL Draft itself has
        # nothing to offer for that entry/gameweek, so the live_total each
        # lineup already computed (from real-time per-player stats) is the
        # closest thing to a live score there is.
        points_by_entry: dict[int, int] = {}
        if finished and season is not None:
            points_by_entry = {
                p.entry_id: p.points for p in s.exec(
                    select(EntryPoints).where(
                        EntryPoints.season_id == season.id,
                        EntryPoints.gameweek == gameweek,
                        EntryPoints.entry_id.in_([home, away]),
                    )
                ).all()
            }

        def side(entry_id: int, lineup: dict | None) -> dict | None:
            if lineup is None:
                return None
            # EntryPoints can lag a moment behind our own "finished" flag -
            # FPL Draft publishes its official total separately - so fall back
            # to the live-computed total rather than surfacing nothing.
            points = points_by_entry.get(entry_id)
            if points is None:
                points = lineup.get("live_total")
            # "points" last and explicit: an older frozen snapshot may still
            # carry its own stale "points"/"live_total" key from an earlier
            # schema - this computed value must always win over that.
            return {
                "entry_id": entry_id, "manager": names.get(entry_id, str(entry_id)),
                **lineup, "points": points,
            }

        return {
            "gameweek": gameweek,
            "finished": finished,
            "home": side(home, home_lineup),
            "away": side(away, away_lineup),
            "fetched_at": datetime.now(timezone.utc).isoformat(),
        }


@current_router.get("/table")
def table(season_id: int | None = None) -> dict:
    with Session(ENGINE) as s:
        season = _resolve_season(s, season_id)
        if season is None:
            return {"combined": [], "division_a": [], "division_b": []}
        meta = s.get(LeagueMeta, season.id)
        last = meta.points_synced_at if meta else None
        divs = _stage1_divisions(s, season)
        dmeta = {}
        if len(divs) == 2:
            dmeta = {"division_a_name": divs[0].name, "division_a_id": divs[0].id,
                     "division_b_name": divs[1].name, "division_b_id": divs[1].id}
        try:
            return {**custom_league.standings(s, season), **dmeta, "last_updated": last}
        except ValueError:
            return {"combined": [], "division_a": [], "division_b": [], **dmeta, "last_updated": last}


@current_router.get("/race")
def race(season_id: int | None = None) -> dict:
    """The table replayed week by week, the A v B battle and the all-play-all table."""
    empty = {"gameweeks": [], "managers": [], "battle": None, "all_play": []}
    with Session(ENGINE) as s:
        season = _resolve_season(s, season_id)
        if season is None:
            return empty
        divs = _stage1_divisions(s, season)
        dmeta = {}
        if len(divs) == 2:
            dmeta = {"division_a_name": divs[0].name, "division_b_name": divs[1].name}
        try:
            return {**custom_league.race(s, season), **dmeta}
        except ValueError:
            return {**empty, **dmeta}


@current_router.get("/playoffs")
def playoffs(season_id: int | None = None) -> dict:
    with Session(ENGINE) as s:
        season = _resolve_season(s, season_id)
        if season is None:
            return {"ready": False, "reason": "No season yet."}
        try:
            return custom_league.playoffs(s, season)
        except ValueError as e:
            return {"ready": False, "reason": str(e)}


@current_router.post("/rebalance-sides")
def rebalance_sides(seed: int | None = None, _admin: bool = Depends(require_admin)) -> dict:
    """Even out who's listed first in each fixture on an already-locked season.

    Purely presentational: it swaps the two sides of a fixture and nothing else,
    so the draw, the gameweeks and every result stand. New seasons get this at
    generation time; this is for one drawn before the balancing existed.
    """
    with Session(ENGINE) as s:
        season = _current(s)
        if season is None:
            raise HTTPException(400, "Set up your two leagues first.")
        return {**custom_league.rebalance_home_away(s, season, seed), **_status(s, season)}


@current_router.get("/managers")
def managers() -> dict:
    """Every entry id we've ever seen -> that manager's live id and name.

    FPL Draft retires an entry id when the season rolls over, so any id from a
    past season is dead: it 404s on their site and it isn't the key anything
    current is stored under. The UI folds historical ids onto the live one
    through this map so profile links keep working from anywhere on the site.
    """
    with Session(ENGINE) as s:
        return {"index": {str(eid): {"id": i.current_entry_id, "name": i.name, "team": i.team}
                          for eid, i in custom_league.identities_by_entry(s).items()}}


@current_router.get("/score-mismatches")
def score_mismatches(_admin: bool = Depends(require_admin)) -> list[dict]:
    """Un-dismissed score reconciliation flags for the current season - see
    custom_league.record_score_mismatches. Admin-only: a note about our live
    estimate, not something other managers can act on."""
    with Session(ENGINE) as s:
        season = _current(s)
        if season is None:
            return []
        rows = s.exec(
            select(ScoreMismatch)
            .where(ScoreMismatch.season_id == season.id, ScoreMismatch.dismissed == False)  # noqa: E712
            .order_by(ScoreMismatch.gameweek)
        ).all()
        return [{"id": r.id, "entry_id": r.entry_id, "gameweek": r.gameweek, "manager_name": r.manager_name,
                 "computed_points": r.computed_points, "official_points": r.official_points,
                 "detected_at": r.detected_at} for r in rows]


@current_router.post("/score-mismatches/dismiss-all")
def dismiss_all_score_mismatches(_admin: bool = Depends(require_admin)) -> dict:
    with Session(ENGINE) as s:
        season = _current(s)
        if season is None:
            return {"dismissed": 0}
        rows = s.exec(select(ScoreMismatch).where(
            ScoreMismatch.season_id == season.id, ScoreMismatch.dismissed == False)).all()  # noqa: E712
        for r in rows:
            r.dismissed = True
            s.add(r)
        s.commit()
        return {"dismissed": len(rows)}


@current_router.post("/score-mismatches/{mismatch_id}/dismiss")
def dismiss_score_mismatch(mismatch_id: int, _admin: bool = Depends(require_admin)) -> dict:
    with Session(ENGINE) as s:
        row = s.get(ScoreMismatch, mismatch_id)
        if row is None:
            raise HTTPException(404, "No such mismatch.")
        row.dismissed = True
        s.add(row)
        s.commit()
        return {"ok": True}


@current_router.get("/records")
def records() -> dict:
    with Session(ENGINE) as s:
        return custom_league.league_records(s)


@current_router.get("/trophies")
def trophies() -> list[dict]:
    with Session(ENGINE) as s:
        return custom_league.trophy_cabinet(s)


@current_router.get("/manager/{entry_id}")
def manager_profile(entry_id: int) -> dict:
    with Session(ENGINE) as s:
        profile = custom_league.manager_profile(s, entry_id)
        if profile is None:
            raise HTTPException(404, f"No manager with entry id {entry_id}.")
        return profile


@current_router.get("/export")
def export_data(_admin: bool = Depends(require_admin)) -> dict:
    """Full dump of every season's league data - teams, fixtures, results,
    rivalries - across the whole history of this app, not just the current
    season. This is the part of the site that can't be regenerated: the FPL
    reference data (players/teams/gameweeks) re-syncs on its own from the
    official API, but nobody else has a copy of your own draft/fixtures/
    results. Save this somewhere safe as a backup against the site breaking
    or needing to be re-hosted."""
    with Session(ENGINE) as s:
        return {
            "exported_at": datetime.now(timezone.utc).isoformat(),
            "seasons": [row.model_dump() for row in s.exec(select(Season)).all()],
            "divisions": [row.model_dump() for row in s.exec(select(Division)).all()],
            "mirror_entries": [row.model_dump() for row in s.exec(select(MirrorEntry)).all()],
            "mirror_links": [row.model_dump() for row in s.exec(select(MirrorLink)).all()],
            "fixtures": [row.model_dump() for row in s.exec(select(Fixture)).all()],
            "entry_points": [row.model_dump() for row in s.exec(select(EntryPoints)).all()],
            "rivalries": [row.model_dump() for row in s.exec(select(Rivalry)).all()],
            "league_meta": [row.model_dump() for row in s.exec(select(LeagueMeta)).all()],
        }


class ImportIn(BaseModel):
    seasons: list[dict] = []
    divisions: list[dict] = []
    mirror_entries: list[dict] = []
    mirror_links: list[dict] = []
    fixtures: list[dict] = []
    entry_points: list[dict] = []
    rivalries: list[dict] = []
    league_meta: list[dict] = []


def _resync_pg_sequences(s: Session) -> None:
    """After inserting rows with explicit (imported) primary keys, Postgres'
    auto-increment sequences don't know those ids were used - the next normal
    insert could then collide with one of them. SQLite doesn't need this (it
    derives the next rowid from MAX(id) itself), so only run it on Postgres."""
    if ENGINE.dialect.name != "postgresql":
        return
    for table, id_col in [("season", "id"), ("division", "id"), ("mirrorentry", "id"),
                          ("fixture", "id"), ("entrypoints", "id"), ("rivalry", "id")]:
        s.exec(text(
            f"SELECT setval(pg_get_serial_sequence('{table}', '{id_col}'), "
            f"COALESCE((SELECT MAX({id_col}) FROM {table}), 1))"
        ))


@current_router.post("/import")
def import_data(body: ImportIn, _admin: bool = Depends(require_admin)) -> dict:
    """Restore a full export, REPLACING every season currently stored - this is
    disaster recovery (re-hosting from scratch), not a merge. All rows are
    validated (constructed into their real model types) before anything is
    touched, so a malformed file is rejected without wiping existing data. The
    wipe-and-restore itself runs as one transaction, so a failure partway
    through rolls back completely rather than leaving things half-restored."""
    if not body.seasons:
        raise HTTPException(400, "This doesn't look like a Branksbowl export - no seasons found.")
    try:
        seasons = [Season(**row) for row in body.seasons]
        divisions = [Division(**row) for row in body.divisions]
        mirror_entries = [MirrorEntry(**row) for row in body.mirror_entries]
        mirror_links = [MirrorLink(**row) for row in body.mirror_links]
        fixtures = [Fixture(**row) for row in body.fixtures]
        entry_points = [EntryPoints(**row) for row in body.entry_points]
        rivalries = [Rivalry(**row) for row in body.rivalries]
        league_meta = [LeagueMeta(**row) for row in body.league_meta]
    except (TypeError, ValueError) as e:
        raise HTTPException(400, f"Malformed export file: {e}")

    with Session(ENGINE) as s:
        try:
            for model in (MirrorEntry, MirrorLink, Fixture, EntryPoints, Rivalry, LeagueMeta, Division, Season):
                s.exec(delete(model))
            for row in seasons:
                s.add(row)
            s.flush()  # parents hit the DB (within this same transaction) before children reference them
            for row in divisions:
                s.add(row)
            s.flush()
            for row in (*mirror_entries, *mirror_links):
                s.add(row)
            s.flush()
            for row in (*fixtures, *entry_points, *rivalries, *league_meta):
                s.add(row)
            s.flush()
            _resync_pg_sequences(s)
            s.commit()  # single commit - anything failing above rolls back the whole restore
        except Exception as e:
            s.rollback()
            raise HTTPException(400, f"Import failed, nothing was changed: {e}")

    return {"imported": True, "seasons": len(seasons), "divisions": len(divisions),
            "fixtures": len(fixtures), "entry_points": len(entry_points)}
