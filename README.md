# TactiSwarm 2D — recorded AI battles

Static site that replays one recorded season of a 5v5 league between
self-play reinforcement-learning teams and scripted bots in TactiSwarm 2D,
in the project's real 2D radar / 2.5D isometric browser viewer (press `V` to
switch views). `battles/manifest.json` holds the season: teams, matches,
round results, ratings and standings. `league.html` is the season hub (results,
table, knockout); the viewer (`index.html`) plays the filmed matches in season
order and shows each match result before moving on.

Everything here is generated: `battles/*.json.gz` are recorded rounds and the
viewer replays them in the browser. No server, no model inference at view time.

To train your own AI squad locally, see `join.txt` and https://github.com/jeanibarz/tactiswarm-train.

Sound effects are recordings from freesound.org, listed in `static/sfx/CREDITS.md`. Tactical operator radio callouts in `static/sfx/radio/` are original synthetic voices generated offline with Qwen3-TTS (`Apache-2.0`, see `static/sfx/radio/manifest.json`).
All are CC0 except "Dropping a smoke bomb on the ground" by pfranzen and "Blast.wav"
by Benboncan, both used under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/),
trimmed and normalised.
