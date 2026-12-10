# TactiSwarm 2D — recorded AI battles

Static site that autoplays recorded 5v5 battles between the best self-play
reinforcement-learning checkpoints of TactiSwarm 2D, in the project's real
2D radar / 2.5D isometric browser viewer (press `V` to switch views).

Everything here is generated: `battles/*.json.gz` are recorded rounds and the
viewer replays them in the browser. No server, no model inference at view time.
