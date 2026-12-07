"""League race: table replayed per gameweek, A v B battle, all-play-all."""
from app.custom_league import compute_race

NAMES = {1: "A1", 2: "A2", 3: "B1", 4: "B2"}
DIVS = {1: "A", 2: "A", 3: "B", 4: "B"}
FIXTURES = [
    {"gameweek": 1, "home_entry": 1, "away_entry": 2, "kind": "division"},
    {"gameweek": 1, "home_entry": 3, "away_entry": 4, "kind": "division"},
    {"gameweek": 2, "home_entry": 3, "away_entry": 1, "kind": "cross"},   # B side at home
    {"gameweek": 2, "home_entry": 2, "away_entry": 4, "kind": "cross"},
    {"gameweek": 3, "home_entry": 1, "away_entry": 2, "kind": "division"},  # not finished
    {"gameweek": 3, "home_entry": 3, "away_entry": 4, "kind": "division"},
]
POINTS = {(1, 1): 60, (2, 1): 40, (3, 1): 50, (4, 1): 50,
          (1, 2): 30, (2, 2): 45, (3, 2): 70, (4, 2): 45}


def mgr(race, eid):
    return next(m for m in race["managers"] if m["entry_id"] == eid)


def test_ranks_replayed_per_finished_gameweek():
    r = compute_race(FIXTURES, POINTS, {1, 2}, NAMES, DIVS)
    assert r["gameweeks"] == [1, 2]
    assert mgr(r, 1)["rank_division"] == [1, 1]
    assert mgr(r, 1)["h2h_points"] == [3, 3]
    # GW2: B1 beat A1 -> both on 3, B1 has more PF (120 v 90) so B1 tops the combined table
    assert mgr(r, 3)["rank_combined"] == [2, 1]
    assert mgr(r, 1)["rank_combined"] == [1, 2]


def test_a_v_b_counts_cross_fixtures_only_and_orients_sides():
    r = compute_race(FIXTURES, POINTS, {1, 2}, NAMES, DIVS)
    t = r["battle"]["totals"]
    assert (t["a_wins"], t["b_wins"], t["draws"]) == (0, 1, 1)
    assert (t["a_points"], t["b_points"]) == (75, 115)
    wk1, wk2 = r["battle"]["weeks"]
    assert wk1["matches"] == []
    assert wk2["matches"][0] == {"a_entry": 1, "b_entry": 3, "a_points": 30, "b_points": 70}
    assert (wk1["a_avg"], wk1["b_avg"]) == (50.0, 50.0)
    assert r["battle"]["average_weeks"] == {"a": 0, "b": 1, "draw": 1}


def test_all_play_all_and_luck():
    r = compute_race(FIXTURES, POINTS, {1, 2}, NAMES, DIVS)
    a1 = next(x for x in r["all_play"] if x["entry_id"] == 1)
    # GW1: 60 beats 40, 50, 50; GW2: 30 loses to 45, 70, 45
    assert (a1["won"], a1["drawn"], a1["lost"]) == (3, 0, 3)
    assert a1["expected_points"] == 3.0       # 1.5 ppg x 2 games
    assert a1["luck"] == 0.0                   # actual 3
    assert [x["rank"] for x in r["all_play"]] == [1, 2, 3, 4]


def test_nothing_finished_is_empty():
    r = compute_race(FIXTURES, POINTS, set(), NAMES, DIVS)
    assert r["gameweeks"] == [] and r["battle"]["weeks"] == []
    assert all(m["rank_combined"] == [] for m in r["managers"])
