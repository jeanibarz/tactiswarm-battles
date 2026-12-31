// Pure, zero-DOM frame/map/state builder & ONNX policy contract helpers for
// TactiSwarm client-side Live Mode (RFC Slice S2).
//
// Works identically in Web Workers, browsers, and Node.js (UMD export:
// `globalThis.TSLiveFrameBuilder` and `module.exports`).
//
// Exact byte offsets, preset rule flags, map catalog, win reasons, tracer hit
// labels, and action encodings are generated from `sim/contract.py`,
// `viewer/server.py`, and `src/model.py` by `tools/gen_live_meta.py --write`
// (verified by `tools/gen_live_meta.py --check` and tests/test_live_client.py).
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  root.TSLiveFrameBuilder = api;
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  // BEGIN:GENERATED_LIVE_META
  const META = {"ABI_VERSION":5,"SIZEOF_SNAPSHOT":9212,"SIZEOF_EVENT":16,"SIZEOF_STATS":180,"SIZEOF_COMMS_EVENT":24,"SIZEOF_COMMS_STATS":128,"TS_MAP_W":128,"TS_MAP_CELLS":16384,"SELF_OBS_DIM":70,"RAY_FEAT_DIM":2,"MAX_TOKENS":32,"TOKEN_DIM":25,"NAV_OBS_DIM":32,"RULE_CARD_DIM":16,"OBS_POS_SCALE":64,"SLAM_GRID":16,"SLAM_CELLS":256,"SLAM_CHANNELS":3,"MAX_AGENTS":24,"MAX_SMOKES":12,"MAX_SOUNDS":16,"MAX_PINGS":8,"MAX_BULLETS":32,"MAX_TRACERS":48,"MAX_FLASHES":16,"MAX_DROPS":24,"MAX_EVENTS":48,"MAX_COMMS_EVENTS":16,"COMMS_EV_QUEUED":0,"COMMS_EV_DELIVERED":1,"COMMS_EV_COVERED":2,"COMMS_EV_DROPPED":3,"COMMS_EV_COLLISION_LOST":4,"COMMS_EV_DIRECT":5,"COMMS_EV_MASK_FAILED":6,"NUM_RAYS":24,"POLICY_HZ":20,"DEFAULT_FUSE_TICKS":440,"DEFAULT_DEFUSE_TICKS":180,"DEFAULT_RULE_FLAGS":82614272,"MOVE_EGO_FLAG":128,"NUM_MOVE_DIRS":9,"NUM_AIM_DELTAS":7,"NUM_AIM_DELTAS_FINE":11,"NUM_STANCE_ACTS":5,"NUM_STANCE_ACTS_DYN":8,"NUM_STANCE_ACTS_HE":9,"NUM_CALLOUT_ACTS":20,"SLOT_PRIMARY":0,"SLOT_PISTOL":1,"ACT_MELEE":5,"ACT_SWITCH_SIDEARM":6,"ACT_EVADE":7,"ACT_HE":8,"SO_HE_CHARGES":69,"DYN_TEMP_POSTURE_BIT":2,"AIM_IDX_ZERO":3,"AIM_QUANT_BASE":64,"AIM_QUANT_ZERO":154,"AIM_QUANT_MAX":244,"RULES":{"PROXIMITY_RADIO":2,"COMMS_BLACKOUT":4,"TACTICAL_REALISM":4096,"FINE_AIM":524288,"HUMAN_CONT_AIM":1048576,"SMOKE_CQB_LOS":2097152,"AMMO_CQB":4194304,"DYNAMIC_MOVEMENT":16777216,"TEAM_COMMS":67108864,"COMMS_VOICE_ONLY":268435456,"LEGACY_FLASH":1073741824,"LEGACY_LOADOUT":2147483648},"PRESET_RULE_FLAGS":{"0":82614272,"1":82614272,"2":82614273,"3":82614274,"4":82614280,"5":82614272,"6":82614288,"7":82614272,"8":82614272},"PRESETS":{"0":{"id":"classic_5v5","name":"Classic 5v5","protocol":"Canonical","desc":"5v5 tactical site assault & defense. 100° vision cones, 2× flank damage, smokes, HE frag grenades & sound rings."},"1":{"id":"total_blackout","name":"Total Blackout","protocol":"Protocol A/B","desc":"Narrow 60° flashlight cones + 1.6× louder footstep ripples. Pure acoustic swarm stalking."},"2":{"id":"paper_walls","name":"Paper Walls","protocol":"Protocol B (Rule-Card)","desc":"Thin cover blocks sightlines, but bullets pierce at 50% damage for wall-bang ambushes."},"3":{"id":"proximity_radio","name":"Proximity Radio","protocol":"Protocol B/C","desc":"Teammate radar muted beyond 14 m unless actively pinged. Forces squad comms discipline."},"4":{"id":"ricochet_arena","name":"Ricochet Breach","protocol":"Protocol C (JEPA-TTT)","desc":"Projectiles ricochet once off solid walls — unlocks bank-shot corner clears."},"5":{"id":"glass_cannon","name":"Glass Cannon","protocol":"Protocol A (Blind)","desc":"0.35× HP, 1.25× speed, slippery 0.45 friction — ultra-fast lethal tactical duels."},"6":{"id":"friendly_fire","name":"Friendly Fire ON","protocol":"Protocol B (Rule-Card)","desc":"Teammate bullets deal full damage — punishes sloppy stacking & forces clean crossfires."},"7":{"id":"swarm_8v8","name":"Swarm 8v8","protocol":"Zero-Shot Scale","desc":"16 live agents contesting both sites simultaneously — stress-tests permutation-invariant policy."},"8":{"id":"explosive_breach","name":"Explosive Breach","protocol":"Protocol B (Rule-Card)","desc":"HE frag grenades (ON by default in Classic 5v5): each Breacher carries 2 bouncing explosive frags alongside 2 flashes (ACT_HE=8); Scouts carry 1 smoke."}},"MAPS":{"0":{"id":"outpost","name":"Outpost","pool":"small","width":64,"height":64,"inspiration":"Classic Compound","orientation":"SW → NE","spotlight":"Balanced","desc":"Classic 3-lane compound with A-Long, Mid Plaza, B-Tunnel and three breachable rooms.","theme":{"floor":"#272c34","floorIndoor":"#373a43","wall":"#253147","wallSide":"#3a3f47","wallTop":"#8d949c","coverWood":"#8b6a45","coverStone":"#6b7079","door":"#7c5c3e","grid":"rgba(56, 189, 248, 0.055)","accent":"#38bdf8","keyLight":"#ffe6c4","skyFill":"#9cc4ff","groundBounce":"#2a2622","shadowTint":[0.22,0.28,0.42],"tableTop":"#181c24","style":"asphalt"},"callouts":[{"label":"A-SITE","x":46,"y":21},{"label":"B-WAREHOUSE","x":46,"y":43},{"label":"MID-COURT","x":32,"y":31},{"label":"A-LONG","x":24,"y":8},{"label":"B-TUNNEL","x":24,"y":55},{"label":"CONNECTOR","x":32,"y":19}]},"1":{"id":"sandgate","name":"Sandgate","pool":"small","width":64,"height":64,"inspiration":"Dust2 Trident","orientation":"S → N","spotlight":"Scout / Smoker","desc":"South-to-North trident featuring smokeable Mid Doors, X-Box, Long A flash-bank and B Tunnels.","theme":{"floor":"#9a8262","floorIndoor":"#7a664d","wall":"#6d573d","wallSide":"#8d7456","wallTop":"#c4b092","coverWood":"#92673d","coverStone":"#a8967d","door":"#7c502b","grid":"rgba(245, 198, 120, 0.06)","accent":"#f59e0b","keyLight":"#fff0d0","skyFill":"#9fc5ff","groundBounce":"#5f4c35","shadowTint":[0.28,0.26,0.38],"tableTop":"#241d15","style":"sandstone"},"callouts":[{"label":"A-PLAZA","x":50,"y":23},{"label":"B-CITADEL","x":13,"y":10},{"label":"MID-DOORS","x":29,"y":27},{"label":"X-BOX","x":31,"y":39},{"label":"A-LONG","x":54,"y":41},{"label":"CATWALK","x":40,"y":22},{"label":"B-TUNNELS","x":11,"y":35}]},"2":{"id":"bazaar","name":"Bazaar","pool":"small","width":64,"height":64,"inspiration":"Mirage Market","orientation":"E → W","spotlight":"Smoker / Scout","desc":"Carved East-to-West market plaza with a Watchtower room, Mid pillar and Jungle/Palace splits.","theme":{"floor":"#a38361","floorIndoor":"#81664c","wall":"#785842","wallSide":"#9d7a5e","wallTop":"#cfb396","coverWood":"#946238","coverStone":"#b5a085","door":"#7d4f2d","grid":"rgba(251, 146, 60, 0.06)","accent":"#fb923c","keyLight":"#ffebd1","skyFill":"#8fb8f5","groundBounce":"#624632","shadowTint":[0.27,0.24,0.37],"tableTop":"#241a15","style":"sandstone"},"callouts":[{"label":"A-COURT","x":30,"y":43},{"label":"B-MARKET","x":16,"y":9},{"label":"MID-COURT","x":37,"y":24},{"label":"WINDOW","x":21,"y":28},{"label":"PALACE","x":44,"y":44},{"label":"A-RAMP","x":44,"y":53},{"label":"APARTMENTS","x":37,"y":9}]},"3":{"id":"old_town","name":"Old Town","pool":"small","width":64,"height":64,"inspiration":"Inferno Banana","orientation":"W → E","spotlight":"Breacher","desc":"Curved North Banana choke with vaultable Car versus a breachable Boiler, Library Closet and South Apartments wing.","theme":{"floor":"#6d625a","floorIndoor":"#5a4d47","wall":"#6b4d44","wallSide":"#8d6a5c","wallTop":"#b58b75","coverWood":"#865d3b","coverStone":"#8c847c","door":"#6f492d","grid":"rgba(244, 114, 182, 0.05)","accent":"#f472b6","keyLight":"#ffd8b2","skyFill":"#98b4e8","groundBounce":"#49382e","shadowTint":[0.25,0.24,0.36],"tableTop":"#21191a","style":"cobble"},"callouts":[{"label":"B-FOUNTAIN","x":42,"y":9},{"label":"A-PIAZZA","x":39,"y":42},{"label":"BANANA","x":18,"y":11},{"label":"BELL-MID","x":24,"y":35},{"label":"BOILER","x":36,"y":35},{"label":"APARTMENTS","x":24,"y":52}]},"4":{"id":"reactor","name":"Reactor","pool":"small","width":64,"height":64,"inspiration":"Nuke / R6 Fortress","orientation":"NW → SE","spotlight":"Breacher / Smoker","desc":"Diagonal fortress around a 2-door Central Reactor hub and two soft-wall drywall bomb chambers.","theme":{"floor":"#3b4651","floorIndoor":"#4a5663","wall":"#2c3c4c","wallSide":"#495d70","wallTop":"#8ea1b3","coverWood":"#78664e","coverStone":"#6d7885","door":"#526578","grid":"rgba(34, 211, 238, 0.06)","accent":"#22d3ee","keyLight":"#e6f5ff","skyFill":"#8ac6f2","groundBounce":"#252f38","shadowTint":[0.19,0.27,0.4],"tableTop":"#141d26","style":"steel"},"callouts":[{"label":"A-HALL","x":46,"y":11},{"label":"B-VAULT","x":19,"y":40},{"label":"REACTOR","x":30,"y":25},{"label":"NORTH-YARD","x":30,"y":8},{"label":"WEST-YARD","x":8,"y":30},{"label":"SILO","x":20,"y":16}]},"5":{"id":"depot","name":"Depot","pool":"small","width":64,"height":64,"inspiration":"Cache Pinwheel","orientation":"N → S","spotlight":"Smoker / Scout","desc":"Inverted North-to-South logistics yard with a CW/CCW pinwheel container mid, Squeaky and Vent flanks.","theme":{"floor":"#343b42","floorIndoor":"#434b54","wall":"#313942","wallSide":"#4c5661","wallTop":"#8e98a3","coverWood":"#856542","coverStone":"#6e7780","door":"#645748","grid":"rgba(148, 163, 184, 0.06)","accent":"#94a3b8","keyLight":"#f2ede4","skyFill":"#9db8dc","groundBounce":"#292e33","shadowTint":[0.22,0.26,0.36],"tableTop":"#171c22","style":"asphalt"},"callouts":[{"label":"A-YARD","x":47,"y":33},{"label":"B-CHECKERS","x":16,"y":29},{"label":"PINWHEEL","x":31,"y":24},{"label":"SQUEAKY","x":44,"y":15},{"label":"VENT-ROOM","x":16,"y":23},{"label":"A-MAIN","x":53,"y":20}]},"6":{"id":"carousel","name":"Carousel","pool":"small","width":64,"height":64,"inspiration":"Ancient Sanctum Ring","orientation":"S → N","spotlight":"Breacher / Scout","desc":"Continuous outer ring road around a 2-door breachable central Sanctum that cuts rotation time in half.","theme":{"floor":"#414e44","floorIndoor":"#333f37","wall":"#2c4036","wallSide":"#475c50","wallTop":"#7f9484","coverWood":"#786244","coverStone":"#67786a","door":"#5b5139","grid":"rgba(52, 211, 153, 0.06)","accent":"#34d399","keyLight":"#eef5d8","skyFill":"#8ac9be","groundBounce":"#263329","shadowTint":[0.19,0.29,0.3],"tableTop":"#14201b","style":"moss"},"callouts":[{"label":"A-SHRINE","x":14,"y":16},{"label":"B-RUINS","x":50,"y":27},{"label":"SANCTUM","x":31,"y":26},{"label":"WEST-RING","x":7,"y":38},{"label":"EAST-RING","x":55,"y":46},{"label":"NORTH-ARCH","x":33,"y":13}]},"7":{"id":"switchyard","name":"Switchyard","pool":"small","width":64,"height":64,"inspiration":"Train Freight Yard","orientation":"E → W","spotlight":"Scout / Breacher","desc":"Two parallel boxcar tracks extended by 1-tile vaultable flatcars, Pop-Dog Switch House and Signal Cabin.","theme":{"floor":"#353642","floorIndoor":"#424452","wall":"#313244","wallSide":"#4b4d63","wallTop":"#8f92ab","coverWood":"#7c6148","coverStone":"#6f7185","door":"#595566","grid":"rgba(167, 139, 250, 0.055)","accent":"#a78bfa","keyLight":"#ede8ff","skyFill":"#9ca6f2","groundBounce":"#282733","shadowTint":[0.23,0.24,0.4],"tableTop":"#181822","style":"steel"},"callouts":[{"label":"A-DEPOT","x":29,"y":8},{"label":"B-YARD","x":21,"y":43},{"label":"POP-DOG","x":22,"y":38},{"label":"SIGNAL","x":14,"y":33},{"label":"NORTH-RAIL","x":44,"y":11},{"label":"SOUTH-RAIL","x":43,"y":52}]},"8":{"id":"canal","name":"Canal","pool":"small","width":64,"height":64,"inspiration":"Overpass Trench","orientation":"SW → NE","spotlight":"Scout / Smoker","desc":"Vaultable drained canal trench with three bridges, Lockhouse hub, open A-Plaza and CQB B-Sluice.","theme":{"floor":"#2d3b46","floorIndoor":"#394854","wall":"#22394a","wallSide":"#3c5669","wallTop":"#7f9aad","coverWood":"#7b644a","coverStone":"#697a85","door":"#5c574d","grid":"rgba(56, 189, 248, 0.065)","accent":"#0ea5e9","keyLight":"#e6f2ff","skyFill":"#89c4f0","groundBounce":"#212e36","shadowTint":[0.18,0.27,0.39],"tableTop":"#131d26","style":"asphalt"},"callouts":[{"label":"A-PLAZA","x":17,"y":9},{"label":"B-SLUICE","x":46,"y":39},{"label":"LOCKHOUSE","x":31,"y":25},{"label":"W-BRIDGE","x":13,"y":26},{"label":"E-BRIDGE","x":49,"y":26},{"label":"CANAL","x":28,"y":32}]},"9":{"id":"killhouse","name":"Killhouse","pool":"small","width":64,"height":64,"inspiration":"Pool Day / Shoothouse","orientation":"SE → NW","spotlight":"Breacher CQB","desc":"Compact 52×52 CQB training house with murder-window rooms, 4 breach doors and electric 2.5s first contact.","theme":{"floor":"#31303f","floorIndoor":"#3f3e52","wall":"#33334c","wallSide":"#4f4e6d","wallTop":"#9291ad","coverWood":"#946f49","coverStone":"#73728a","door":"#78583e","grid":"rgba(251, 113, 133, 0.06)","accent":"#fb7185","keyLight":"#ffecee","skyFill":"#a0b0ed","groundBounce":"#2b2530","shadowTint":[0.24,0.23,0.38],"tableTop":"#191826","style":"asphalt"},"callouts":[{"label":"A-SHOOTHOUSE","x":42,"y":10},{"label":"B-POOL-DECK","x":16,"y":36},{"label":"KILLHOUSE","x":31,"y":22},{"label":"N-RUNWAY","x":26,"y":10},{"label":"S-RUNWAY","x":32,"y":54},{"label":"MID-BREACH","x":31,"y":36}]},"10":{"id":"bella_italia","name":"Bella Italia","pool":"large","width":128,"height":128,"max_ticks":1300,"inspiration":"CS Italy Market","orientation":"S → N","spotlight":"Scout / Breacher","desc":"Sun-drenched 128×128 Tuscan market village with cobblestone alleys, cellar arches, terracotta roofs and grand piazza fights.","theme":{"floor":"#8f8574","floorIndoor":"#756756","wall":"#9e7b5e","wallSide":"#c49f7b","wallTop":"#b55d40","coverWood":"#7d5535","coverStone":"#9e9484","door":"#69442a","grid":"rgba(217, 155, 82, 0.065)","accent":"#d97706","keyLight":"#ffdfa8","skyFill":"#9cc4ff","groundBounce":"#5e4a35","shadowTint":[0.27,0.25,0.4],"tableTop":"#241d17","style":"cobble"},"callouts":[{"label":"A-PIAZZA","x":93,"y":54},{"label":"B-CELLAR","x":32,"y":35},{"label":"BELL-TOWER","x":57,"y":58},{"label":"W-APTS","x":34,"y":76},{"label":"EAST-ST","x":96,"y":46},{"label":"WINE-VAULT","x":14,"y":41},{"label":"VILLA","x":108,"y":109}]},"11":{"id":"corporate","name":"Corporate","pool":"large","width":112,"height":112,"max_ticks":1300,"inspiration":"CS Office Complex","orientation":"W → E","spotlight":"Breacher CQB","desc":"Sprawling 112×112 corporate floorplan with blue-grey carpet wings, cubicle bays, mahogany desks, conference suites and breachable doors.","theme":{"floor":"#4a5868","floorIndoor":"#59697a","wall":"#788591","wallSide":"#a8b3bd","wallTop":"#d5dde5","coverWood":"#6b3c28","coverStone":"#7e8a96","door":"#5c3624","grid":"rgba(125, 211, 252, 0.06)","accent":"#0ea5e9","keyLight":"#e8f8ff","skyFill":"#a8d8f0","groundBounce":"#2c3844","shadowTint":[0.2,0.27,0.39],"tableTop":"#16202b","style":"office"},"callouts":[{"label":"A-BOARDROOM","x":89,"y":61},{"label":"B-PROJECTOR","x":68,"y":20},{"label":"COURTYARD","x":15,"y":56},{"label":"CUBICLES","x":64,"y":63},{"label":"CONF-NW","x":22,"y":27},{"label":"BREAKROOM","x":38,"y":74},{"label":"DOCK","x":79,"y":99}]},"12":{"id":"mirage_grand","name":"Mirage Grand","pool":"large","width":128,"height":128,"max_ticks":1400,"inspiration":"CS Mirage Full","orientation":"E → W","spotlight":"Smoker / Scout","desc":"Full-scale 128×128 desert stronghold with golden sandstone courts, carved limestone facades, sniper nest, palace and cobalt trim.","theme":{"floor":"#b0926a","floorIndoor":"#8c7252","wall":"#8d704e","wallSide":"#b5966f","wallTop":"#d9c2a0","coverWood":"#8c5c33","coverStone":"#baa688","door":"#754b28","grid":"rgba(59, 130, 246, 0.06)","accent":"#2563eb","keyLight":"#ffebd0","skyFill":"#84b6fa","groundBounce":"#665038","shadowTint":[0.24,0.26,0.42],"tableTop":"#241d15","style":"sandstone"},"callouts":[{"label":"A-SITE","x":53,"y":84},{"label":"B-SITE","x":33,"y":18},{"label":"WINDOW","x":38,"y":62},{"label":"CONNECTOR","x":53,"y":77},{"label":"PALACE","x":77,"y":87},{"label":"B-APTS","x":68,"y":19},{"label":"MARKET","x":23,"y":43},{"label":"UNDERPASS","x":41,"y":45}]},"13":{"id":"dust_valley","name":"Dust Valley","pool":"large","width":128,"height":128,"max_ticks":1500,"inspiration":"CS Dust2 Full","orientation":"S → N","spotlight":"Scout / Smoker","desc":"Expansive 128×128 sun-bleached desert basin with sweeping A-Long duels, mid double-doors, short catwalk and deep B-tunnels.","theme":{"floor":"#bd9f74","floorIndoor":"#967d59","wall":"#947451","wallSide":"#bd9970","wallTop":"#dec6a4","coverWood":"#94643a","coverStone":"#bfa989","door":"#7a522d","grid":"rgba(245, 158, 11, 0.06)","accent":"#ea580c","keyLight":"#fff4d9","skyFill":"#92c0fa","groundBounce":"#70593e","shadowTint":[0.27,0.25,0.39],"tableTop":"#261f16","style":"sandstone"},"callouts":[{"label":"A-SITE","x":102,"y":38},{"label":"B-SITE","x":24,"y":19},{"label":"MID-DOORS","x":57,"y":49},{"label":"X-BOX","x":60,"y":66},{"label":"A-LONG","x":110,"y":72},{"label":"CATWALK","x":80,"y":42},{"label":"UPPER-B","x":22,"y":58},{"label":"LOWER-B","x":42,"y":60}]},"14":{"id":"inferno_manor","name":"Inferno Manor","pool":"large","width":112,"height":112,"max_ticks":1400,"inspiration":"CS Inferno Full","orientation":"W → E","spotlight":"Breacher / Smoker","desc":"Dusk-lit 112×112 brick manor featuring a contested Banana choke, cozy cobblestone lanes, boiler apartments and fountain ruins.","theme":{"floor":"#7a685b","floorIndoor":"#635147","wall":"#7d4a3a","wallSide":"#a3634e","wallTop":"#ba7252","coverWood":"#7d5333","coverStone":"#94887c","door":"#633e25","grid":"rgba(251, 146, 60, 0.06)","accent":"#f97316","keyLight":"#ffcca0","skyFill":"#8ca6e0","groundBounce":"#4d362a","shadowTint":[0.24,0.22,0.37],"tableTop":"#211714","style":"cobble"},"callouts":[{"label":"A-PIAZZA","x":67,"y":74},{"label":"B-FOUNTAIN","x":75,"y":17},{"label":"BANANA","x":36,"y":16},{"label":"BOILER","x":63,"y":61},{"label":"LIBRARY","x":97,"y":72},{"label":"APARTMENTS","x":41,"y":94},{"label":"PIT","x":77,"y":91}]},"15":{"id":"overpass_park","name":"Overpass Park","pool":"large","width":128,"height":128,"max_ticks":1300,"inspiration":"CS Overpass Full","orientation":"SW → NE","spotlight":"Scout / Smoker","desc":"Layered 128×128 civic park & canal viaduct pairing crisp urban asphalt walkways, mossy concrete embankments and teal accents.","theme":{"floor":"#41484d","floorIndoor":"#4d575c","wall":"#3c5459","wallSide":"#587075","wallTop":"#8ea3a6","coverWood":"#785e42","coverStone":"#6e7d7b","door":"#4c5c5e","grid":"rgba(20, 184, 166, 0.06)","accent":"#14b8a6","keyLight":"#e6f5f2","skyFill":"#92c4e0","groundBounce":"#283635","shadowTint":[0.19,0.28,0.34],"tableTop":"#141f21","style":"asphalt"},"callouts":[{"label":"A-TRUCK","x":42,"y":21},{"label":"B-SLUICE","x":88,"y":69},{"label":"RESTROOMS","x":45,"y":48},{"label":"CONNECTOR","x":66,"y":62},{"label":"BANK","x":64,"y":34},{"label":"MONSTER","x":57,"y":112},{"label":"PLAYGROUND","x":18,"y":74}]},"16":{"id":"vertigo_deck","name":"Vertigo Deck","pool":"large","width":96,"height":96,"max_ticks":1200,"inspiration":"CS Vertigo Highrise","orientation":"S → N","spotlight":"Breacher / Scout","desc":"High-altitude 96×96 skyscraper construction deck with brushed steel plates, unfinished drywall shafts and hazard-yellow barricades.","theme":{"floor":"#454d56","floorIndoor":"#575f69","wall":"#5b626b","wallSide":"#7c848f","wallTop":"#b0b8c2","coverWood":"#9e733b","coverStone":"#757d87","door":"#b58518","grid":"rgba(250, 204, 21, 0.06)","accent":"#eab308","keyLight":"#fff6e0","skyFill":"#91c9ff","groundBounce":"#2e353d","shadowTint":[0.21,0.27,0.4],"tableTop":"#171d24","style":"steel"},"callouts":[{"label":"A-CRANE","x":74,"y":36},{"label":"B-STAIRS","x":22,"y":21},{"label":"W-ELEVATOR","x":30,"y":45},{"label":"E-ELEVATOR","x":60,"y":45},{"label":"CRANE-PAD","x":48,"y":59},{"label":"A-RAMP","x":80,"y":66},{"label":"B-SCAFFOLD","x":12,"y":60}]},"17":{"id":"cobblestone","name":"Cobblestone","pool":"large","width":128,"height":128,"max_ticks":1300,"inspiration":"CS Cbble Castle","orientation":"NW → SE","spotlight":"Scout / Breacher","desc":"Fortified 128×128 medieval castle keep with ashlar limestone ramparts, flagstone courtyards, dark oak timbers and long sightlines.","theme":{"floor":"#7a766d","floorIndoor":"#5f5b53","wall":"#5d5a53","wallSide":"#7f7b71","wallTop":"#a8a296","coverWood":"#5c3f26","coverStone":"#8c877c","door":"#4a321e","grid":"rgba(214, 180, 128, 0.055)","accent":"#c08457","keyLight":"#ffebd2","skyFill":"#9cb9e3","groundBounce":"#3d3a33","shadowTint":[0.23,0.25,0.36],"tableTop":"#1b1a17","style":"cobble"},"callouts":[{"label":"A-CLOISTER","x":95,"y":33},{"label":"B-PLATFORM","x":44,"y":82},{"label":"DROP-ROOM","x":63,"y":55},{"label":"GATEHOUSE","x":52,"y":23},{"label":"TOWER","x":112,"y":72},{"label":"CHICKEN-COOP","x":20,"y":58},{"label":"LONG-A","x":68,"y":16}]},"18":{"id":"ziggurat","name":"Ziggurat","pool":"large","width":112,"height":112,"max_ticks":1300,"inspiration":"CS Aztec / Ancient","orientation":"N → S","spotlight":"Smoker / Breacher","desc":"Overgrown 112×112 jungle temple complex crafted from mossy weathered basalt, carved jade water channels and sunlit stone plazas.","theme":{"floor":"#4e5c4d","floorIndoor":"#3c473c","wall":"#384d3f","wallSide":"#526957","wallTop":"#829980","coverWood":"#6b5438","coverStone":"#697d6e","door":"#4f4631","grid":"rgba(16, 185, 129, 0.06)","accent":"#10b981","keyLight":"#e9f5d5","skyFill":"#7ec9be","groundBounce":"#28382a","shadowTint":[0.18,0.3,0.28],"tableTop":"#132118","style":"moss"},"callouts":[{"label":"A-ALTAR","x":84,"y":62},{"label":"B-SHRINE","x":29,"y":65},{"label":"SANCTUM","x":56,"y":56},{"label":"W-BRIDGE","x":22,"y":43},{"label":"MID-BRIDGE","x":56,"y":43},{"label":"E-BRIDGE","x":87,"y":43},{"label":"TEMPLE","x":54,"y":22}]},"19":{"id":"agency","name":"Agency","pool":"large","width":96,"height":96,"max_ticks":1000,"inspiration":"CS Agency Penthouse","orientation":"E → W","spotlight":"Breacher / Scout","desc":"Sleek 96×96 glass-and-marble executive penthouse featuring dark polished stone floors, frosted slate partitions and warm brass trim.","theme":{"floor":"#2b3038","floorIndoor":"#383f4a","wall":"#3c4654","wallSide":"#5d6a7a","wallTop":"#a3b0bf","coverWood":"#6b472b","coverStone":"#586270","door":"#8c6f3e","grid":"rgba(212, 175, 55, 0.06)","accent":"#d4af37","keyLight":"#fff2d9","skyFill":"#94bdf5","groundBounce":"#21252c","shadowTint":[0.19,0.23,0.35],"tableTop":"#12151a","style":"marble"},"callouts":[{"label":"A-HELIPAD","x":41,"y":13},{"label":"B-ARCHIVE","x":37,"y":63},{"label":"ATRIUM","x":50,"y":41},{"label":"SECURITY","x":75,"y":24},{"label":"EXECUTIVE","x":75,"y":79},{"label":"VAULTS","x":12,"y":72},{"label":"GALLERY","x":34,"y":88}]},"20":{"id":"horizon_64","name":"Horizon-64","pool":"custom","width":64,"height":64,"inspiration":"Brigen","orientation":"","spotlight":"","desc":"Horizon réduite à 64×64 : lignes et colonnes retirées, accès, box, recoins et entrées conservés.","theme":{"floor":"#272c34","floorIndoor":"#373a43","wall":"#253147","wallSide":"#3a3f47","wallTop":"#8d949c","coverWood":"#8b6a45","coverStone":"#6b7079","door":"#7c5c3e","grid":"rgba(56, 189, 248, 0.055)","accent":"#38bdf8","keyLight":"#ffe6c4","skyFill":"#9cc4ff","groundBounce":"#2a2622","shadowTint":[0.22,0.28,0.42],"tableTop":"#181c24","style":"asphalt"},"callouts":[{"label":"SPAWN CT","x":38,"y":57},{"label":"SPAWN T","x":38,"y":8},{"label":"B-LOBBY","x":41,"y":12},{"label":"B-MAIN","x":56,"y":15},{"label":"B-BOBA","x":53,"y":49},{"label":"B-MARKET","x":48,"y":24},{"label":"B-SITE","x":58,"y":31},{"label":"A-SITE","x":12,"y":40},{"label":"MID","x":38,"y":30},{"label":"MID-TOP","x":37,"y":47},{"label":"MID-BOTTOM","x":38,"y":16},{"label":"A-LOBBY","x":14,"y":18},{"label":"A-ELBOW","x":2,"y":38},{"label":"A-LINK","x":19,"y":48},{"label":"A-MAIN","x":14,"y":29},{"label":"MID-TILES","x":23,"y":26},{"label":"A-ALLEY","x":12,"y":53}]}},"SCRIPTED_BOTS":["tactical","rush","hold"],"BOT_META":{"tactical":{"name":"Tacticians","model":"BOT · tactical","model_full":"Scripted tactical bot","kind":"scripted","elo":1400,"eval_wr_pct":null,"train_step":null},"rush":{"name":"Blitz","model":"BOT · rush","model_full":"Scripted rush bot","kind":"scripted","elo":1400,"eval_wr_pct":null,"train_step":null},"hold":{"name":"Bunker","model":"BOT · hold","model_full":"Scripted hold bot","kind":"scripted","elo":1400,"eval_wr_pct":null,"train_step":null}},"WIN_REASONS":{"0":"ongoing","1":"blue_eliminated","2":"red_eliminated","3":"site_detonated","4":"bomb_defused","5":"timeout"},"TRACER_HIT_LABELS":{"0":"miss","1":"wall","2":"thin_cover","3":"flesh","4":"flank_flesh","5":"ricochet","6":"helmet_dink","7":"shield_block","8":"ally_block","9":"melee_slash","10":"melee_backstab","11":"melee_miss"},"CALLOUT_NAMES":["silent","contact","heard","enemy_down","clear","bomb","not_here","go","hold","fall_back","rotate","regroup","need_heal","need_smoke","need_flash","cover_me","util_out","i_take","yes","no"],"COMMS_BUBBLE_SPEC":{"1":[0,"combat","CONTACT",96],"2":[0,"combat","HEARD",88],"3":[0,"combat","DOWN",90],"4":[2,"move","CLEAR",72],"5":[20,"utility","BOMB",98],"6":[2,"move","NOT HERE",84],"7":[4,"move","GO!",92],"8":[2,"move","HOLD",90],"9":[5,"move","FALL BACK",92],"10":[8,"move","ROTATE",90],"11":[3,"move","REGROUP",86],"12":[18,"medical","NEED HEAL",88],"13":[14,"utility","NEED SMOKE",86],"14":[12,"utility","NEED FLASH",86],"15":[11,"combat","COVER ME",86],"16":[14,"utility","UTIL OUT",85],"17":[4,"move","I TAKE",80],"18":[3,"move","ROGER",74],"19":[2,"move","NEGATIVE",74]},"DEFAULT_WEAPON_MAG":{"0":8,"1":24,"2":8,"3":12,"4":1},"SNAP_OFF":{"tick":0,"max_ticks":2,"fuse_remaining":4,"plant_fuse_ticks":6,"defuse_ticks":8,"armed_site":10,"done":11,"winner":12,"win_reason":13,"team_size":14,"n_agents":15,"site_a":16,"site_b":28,"site_a_prog":40,"site_b_prog":44,"defuse_prog":48,"fov_deg":52,"vision_range":56,"rule_flags":60,"ax":64,"ay":160,"aaim":256,"ahp":352,"amax_hp":448,"astamina":544,"ateam":640,"arole":664,"aalive":688,"asmokes":712,"alast_act":736,"aaim_spread":760,"areload_prog":856,"aammo":952,"amax_ammo":976,"aweapon":1000,"asuppression":1024,"ain_cover":1120,"aarmor":1144,"amax_armor":1240,"amed_pool":1336,"ahas_helmet":1432,"acrouched":1456,"avaulting":1480,"ablind_ticks":1504,"ahealing_target":1528,"ashield_hp":1552,"amax_shield_hp":1648,"ashield_up":1744,"ray_end_x":1768,"ray_end_y":4072,"smoke_xyr":6376,"smoke_ttl":6520,"smoke_active":6544,"sound_xyr":6556,"sound_ttl":6748,"sound_kind":6780,"sound_active":6796,"ping_xy":6812,"ping_team":6876,"ping_active":6884,"bullet_xy":6892,"bullet_team":7148,"bullet_active":7180,"tracer_xy":7212,"tracer_hit_kind":7980,"tracer_weapon":8028,"tracer_team":8076,"tracer_count":8124,"map_dirty":8125,"map_id":8126,"_pad_snap":8127,"flash_xy":8128,"flash_ttl":8256,"flash_popped":8288,"flash_team":8304,"flash_active":8320,"drop_xy":8336,"drop_weapon":8528,"drop_ammo":8552,"drop_active":8576,"stats":8600,"aactive_slot":8780,"aprimary_weapon":8804,"aprimary_mag":8828,"aprimary_reserve":8852,"apistol_mag":8876,"apistol_reserve":8900,"amelee_anim":8924,"adraw_cd":8948,"ain_smoke":8972,"drop_reserve":8996,"tracer_owner":9020,"aevade_kind":9068,"aevade_ticks":9092,"agun_ready_cd":9116,"asteady_focus_q8":9140,"adyn_flags":9164,"ahe_charges":9188},"STATS_OFF":{"shots_fired":0,"hits_landed":4,"flank_hits":8,"kills_blue":12,"kills_red":16,"smokes_thrown":20,"smoke_los_blocks":24,"crossfire_assists":28,"pings_sent":32,"friendly_fire_hits":36,"reloads_started":40,"suppression_assists":44,"cover_blocks":48,"doors_breached":52,"flashes_thrown":56,"enemies_blinded":60,"helmet_dinks":64,"hp_healed":68,"weapons_scavenged":72,"vaults_performed":76,"shield_blocks":80,"friendly_blinds":84,"friendly_blinds_blue":88,"friendly_blinds_red":92,"self_blinds":96,"flashes_blue":100,"flashes_red":104,"enemies_blinded_by_blue":108,"enemies_blinded_by_red":112,"smoke_los_blocks_blue":116,"smoke_los_blocks_red":120,"cover_blocks_blue":124,"cover_blocks_red":128,"shield_blocks_blue":132,"shield_blocks_red":136,"armed_site":140,"defused":141,"detonated":142,"win_reason":143,"winner":144,"_pad":145,"he_enemy_dmg_blue":148,"he_enemy_dmg_red":152,"he_self_dmg":156,"he_ff_dmg":160,"he_thrown_blue":164,"he_thrown_red":166,"he_kills_blue":168,"he_kills_red":170,"he_doors_breached":172,"he_self_kills":174,"he_team_kills":176,"_pad_he":178},"EV_OFF":{"x":0,"y":4,"tick":8,"kind":10,"actor":11,"target":12,"flags":13,"team":14,"detail":15},"COMMS_EV_OFF":{"anchor_x":0,"anchor_y":4,"receiver_mask":8,"tick":12,"speaker":14,"team":15,"kind":16,"outcome":17,"payload":18,"flags":19,"addressee":20,"net_id":21,"_pad":22},"COMMS_STATS_OFF":{"calls_requested":0,"calls_delivered":8,"calls_direct":16,"calls_covered":24,"calls_expired":32,"calls_replaced":40,"calls_mask_failed":48,"collisions_lost":56,"net_busy_ticks":64,"voice_sound_drops":72,"token_drops":80,"k2_token_drops":88,"flank_kills":96,"total_kills":104,"calls_during_duel":112,"calls_in_clutch":120}};
  const AIM_DELTAS_DEG = [-45.0, -15.0, -5.0, 0.0, 5.0, 15.0, 45.0];
  const AIM_DELTAS_FINE_DEG = [-45.0, -15.0, -5.0, 0.0, 5.0, 15.0, 45.0, -2.0, -0.5, 0.5, 2.0];
  const WEAPON_SHORT_CODES = { 0: "SG", 1: "AR", 2: "DMR", 3: "PIS", 4: "KNIFE" };
  const AIM_BARY_TABLE = [
    [1, 0, 0, 0, 0, 0, 0],
    [0, 1, 0, 0, 0, 0, 0],
    [0, 0, 1, 0, 0, 0, 0],
    [0, 0, 0, 1, 0, 0, 0],
    [0, 0, 0, 0, 1, 0, 0],
    [0, 0, 0, 0, 0, 1, 0],
    [0, 0, 0, 0, 0, 0, 1],
    [0, 0, 0.4, 0.6, 0, 0, 0],
    [0, 0, 0.1, 0.9, 0, 0, 0],
    [0, 0, 0, 0.9, 0.1, 0, 0],
    [0, 0, 0, 0.6, 0.4, 0, 0],
  ];
  const STANCE_OH_TABLE = [
    [1, 0, 0, 0, 0],
    [0, 1, 0, 0, 0],
    [0, 0, 1, 0, 0],
    [0, 0, 0, 1, 0],
    [0, 0, 0, 0, 1],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 1, 0, 0, 0],
    [0, 0, 0, 1, 0],
  ];
  // END:GENERATED_LIVE_META

  const {
    ABI_VERSION,
    SIZEOF_SNAPSHOT,
    SIZEOF_EVENT,
    SIZEOF_STATS,
    SIZEOF_COMMS_EVENT,
    SIZEOF_COMMS_STATS,
    TS_MAP_W,
    TS_MAP_CELLS,
    SELF_OBS_DIM,
    RAY_FEAT_DIM,
    MAX_TOKENS,
    TOKEN_DIM,
    NAV_OBS_DIM,
    RULE_CARD_DIM,
    OBS_POS_SCALE,
    SLAM_GRID,
    SLAM_CELLS,
    SLAM_CHANNELS,
    MAX_AGENTS,
    MAX_SMOKES,
    MAX_SOUNDS,
    MAX_PINGS,
    MAX_BULLETS,
    MAX_TRACERS,
    MAX_FLASHES,
    MAX_DROPS,
    MAX_EVENTS,
    MAX_COMMS_EVENTS,
    COMMS_EV_QUEUED,
    COMMS_EV_DELIVERED,
    COMMS_EV_COVERED,
    COMMS_EV_DROPPED,
    COMMS_EV_COLLISION_LOST,
    COMMS_EV_DIRECT,
    COMMS_EV_MASK_FAILED,
    NUM_RAYS,
    POLICY_HZ,
    DEFAULT_FUSE_TICKS,
    DEFAULT_DEFUSE_TICKS,
    DEFAULT_RULE_FLAGS,
    MOVE_EGO_FLAG,
    NUM_MOVE_DIRS,
    NUM_AIM_DELTAS,
    NUM_AIM_DELTAS_FINE,
    NUM_STANCE_ACTS,
    NUM_STANCE_ACTS_DYN,
    NUM_STANCE_ACTS_HE,
    NUM_CALLOUT_ACTS,
    SLOT_PRIMARY,
    SLOT_PISTOL,
    ACT_MELEE,
    ACT_SWITCH_SIDEARM,
    ACT_EVADE,
    ACT_HE,
    DYN_TEMP_POSTURE_BIT,
    AIM_IDX_ZERO,
    AIM_QUANT_BASE,
    AIM_QUANT_ZERO,
    AIM_QUANT_MAX,
    RULES,
    PRESET_RULE_FLAGS,
    PRESETS,
    MAPS,
    SCRIPTED_BOTS,
    BOT_META,
    WIN_REASONS,
    TRACER_HIT_LABELS,
    CALLOUT_NAMES,
    COMMS_BUBBLE_SPEC,
    DEFAULT_WEAPON_MAG,
    SNAP_OFF,
    STATS_OFF,
    EV_OFF,
    COMMS_EV_OFF,
    COMMS_STATS_OFF,
  } = META;

  const EV_NONE_AGENT = 0xff;
  const WEAPON_KNIFE = 4;
  const EV_FLASH_ENEMY_BLIND = 1;
  const EV_KILL = 4;
  const EV_SHIELD_BLOCK = 5;
  const EV_DOOR_BREACH = 6;
  const EV_SCAVENGE = 8;
  const EV_SUPPRESS_ASSIST = 9;
  const EV_FRIENDLY_FIRE = 13;
  const EV_HELMET_DINK = 14;
  const EVF_FLANK = 1 << 0;
  const EVF_CROSSFIRE = 1 << 1;
  const EVF_VICTIM_RELOADING = 1 << 2;
  const EVF_VICTIM_BLINDED = 1 << 3;
  const EVF_VICTIM_SUPPRESSED = 1 << 4;
  const EVF_MELEE = 1 << 5;
  const EVF_BACKSTAB = 1 << 6;
  const EVF_PISTOL = 1 << 7;
  const EVD_HE = 1;
  const EVD_SHIELD_RUSH = 2;
  const SOUND_HE_BLAST = 12;
  const TILE_WALL = 1;
  const TILE_THIN_COVER = 2;
  const TILE_LOW_COVER = 7;
  const TILE_DOOR = 8;
  const ACTION_OH_DIM = NUM_MOVE_DIRS + NUM_AIM_DELTAS + NUM_STANCE_ACTS; // 21

  function roundN(x, n) {
    const f = Math.pow(10, n);
    return Math.round(Number(x) * f) / f;
  }

  function wrapPi(angle) {
    let a = (angle + Math.PI) % (2 * Math.PI);
    if (a < 0) a += 2 * Math.PI;
    return a - Math.PI;
  }

  function decodeCanisterKind(rawActive) {
    const k = (rawActive >> 1) & 3;
    return k === 1 ? "smoke" : k === 2 ? "he" : "flash";
  }

  function weaponShortCode(w) {
    if (typeof w === "string") {
      if (w === "BACKSTAB") return "KNIFE";
      return w === "SG" || w === "AR" || w === "DMR" || w === "HE" || w === "PIS" || w === "KNIFE" || w === "RUSH"
        ? w
        : null;
    }
    if (w === null || w === undefined) return null;
    return WEAPON_SHORT_CODES[w] || "AR";
  }

  function decodeKillFlags(mask) {
    const flags = [];
    if (mask & EVF_FLANK) flags.push("flank");
    if (mask & EVF_CROSSFIRE) flags.push("crossfire");
    if (mask & EVF_VICTIM_RELOADING) flags.push("victim_reloading");
    if (mask & EVF_VICTIM_BLINDED) flags.push("victim_blinded");
    if (mask & EVF_VICTIM_SUPPRESSED) flags.push("victim_suppressed");
    if (mask & EVF_MELEE) flags.push("melee");
    if (mask & EVF_BACKSTAB) flags.push("backstab");
    if (mask & EVF_PISTOL) flags.push("pistol");
    return flags;
  }

  function makeView(bytes, offset) {
    return new DataView(bytes.buffer, bytes.byteOffset + (offset || 0));
  }

  function parseStats(bytes, offset) {
    const dv = makeView(bytes, offset);
    const o = STATS_OFF;
    return {
      shots_fired: dv.getUint32(o.shots_fired, true),
      hits_landed: dv.getUint32(o.hits_landed, true),
      flank_hits: dv.getUint32(o.flank_hits, true),
      kills_blue: dv.getUint32(o.kills_blue, true),
      kills_red: dv.getUint32(o.kills_red, true),
      smokes_thrown: dv.getUint32(o.smokes_thrown, true),
      smoke_los_blocks: dv.getUint32(o.smoke_los_blocks, true),
      crossfire_assists: dv.getUint32(o.crossfire_assists, true),
      suppression_assists: dv.getUint32(o.suppression_assists, true),
      cover_blocks: dv.getUint32(o.cover_blocks, true),
      doors_breached: dv.getUint32(o.doors_breached, true),
      flashes_thrown: dv.getUint32(o.flashes_thrown, true),
      enemies_blinded: dv.getUint32(o.enemies_blinded, true),
      helmet_dinks: dv.getUint32(o.helmet_dinks, true),
      hp_healed: roundN(dv.getFloat32(o.hp_healed, true), 1),
      weapons_scavenged: dv.getUint32(o.weapons_scavenged, true),
      vaults_performed: dv.getUint32(o.vaults_performed, true),
      shield_blocks: dv.getUint32(o.shield_blocks, true),
      smoke_los_blocks_blue: dv.getUint32(o.smoke_los_blocks_blue, true),
      smoke_los_blocks_red: dv.getUint32(o.smoke_los_blocks_red, true),
      cover_blocks_blue: dv.getUint32(o.cover_blocks_blue, true),
      cover_blocks_red: dv.getUint32(o.cover_blocks_red, true),
      shield_blocks_blue: dv.getUint32(o.shield_blocks_blue, true),
      shield_blocks_red: dv.getUint32(o.shield_blocks_red, true),
      pings_sent: dv.getUint32(o.pings_sent, true),
      friendly_fire_hits: dv.getUint32(o.friendly_fire_hits, true),
      armed_site: dv.getUint8(o.armed_site),
      defused: dv.getUint8(o.defused) !== 0,
      detonated: dv.getUint8(o.detonated) !== 0,
      win_reason: dv.getUint8(o.win_reason),
      winner: dv.getInt8(o.winner),
      he_enemy_dmg_blue: roundN(dv.getFloat32(o.he_enemy_dmg_blue, true), 2),
      he_enemy_dmg_red: roundN(dv.getFloat32(o.he_enemy_dmg_red, true), 2),
      he_self_dmg: roundN(dv.getFloat32(o.he_self_dmg, true), 2),
      he_ff_dmg: roundN(dv.getFloat32(o.he_ff_dmg, true), 2),
      he_thrown_blue: dv.getUint16(o.he_thrown_blue, true),
      he_thrown_red: dv.getUint16(o.he_thrown_red, true),
      he_kills_blue: dv.getUint16(o.he_kills_blue, true),
      he_kills_red: dv.getUint16(o.he_kills_red, true),
      he_doors_breached: dv.getUint16(o.he_doors_breached, true),
      he_self_kills: dv.getUint16(o.he_self_kills, true),
      he_team_kills: dv.getUint16(o.he_team_kills, true),
    };
  }

  function parseEvents(bytes, offset, count) {
    const out = [];
    const n = Math.max(0, Math.min(MAX_EVENTS, count | 0));
    const dv = makeView(bytes, offset);
    for (let i = 0; i < n; i++) {
      const b = i * SIZEOF_EVENT;
      out.push({
        x: dv.getFloat32(b + EV_OFF.x, true),
        y: dv.getFloat32(b + EV_OFF.y, true),
        tick: dv.getUint16(b + EV_OFF.tick, true),
        kind: dv.getUint8(b + EV_OFF.kind),
        actor: dv.getUint8(b + EV_OFF.actor),
        target: dv.getUint8(b + EV_OFF.target),
        flags: dv.getUint8(b + EV_OFF.flags),
        team: dv.getUint8(b + EV_OFF.team),
        detail: dv.getUint8(b + EV_OFF.detail),
      });
    }
    return out;
  }

  function parseCommsEvents(bytes, offset, count) {
    const out = [];
    const n = Math.max(0, Math.min(MAX_COMMS_EVENTS, count | 0));
    const dv = makeView(bytes, offset);
    const o = COMMS_EV_OFF;
    for (let i = 0; i < n; i++) {
      const b = i * SIZEOF_COMMS_EVENT;
      const kind = dv.getUint8(b + o.kind);
      const outcome = dv.getUint8(b + o.outcome);
      out.push({
        id: i,
        tick: dv.getUint16(b + o.tick, true),
        speaker: dv.getUint8(b + o.speaker),
        team: dv.getUint8(b + o.team),
        kind,
        kind_name: kind >= 0 && kind < CALLOUT_NAMES.length ? CALLOUT_NAMES[kind] : `call_${kind}`,
        outcome,
        payload: dv.getUint8(b + o.payload),
        flags: dv.getUint8(b + o.flags),
        addressee: dv.getUint8(b + o.addressee),
        net_id: dv.getUint8(b + o.net_id),
        receiver_mask: dv.getUint32(b + o.receiver_mask, true),
        x: roundN(dv.getFloat32(b + o.anchor_x, true), 2),
        y: roundN(dv.getFloat32(b + o.anchor_y, true), 2),
        direct: outcome === COMMS_EV_DIRECT,
        queued: outcome === COMMS_EV_QUEUED,
        collision: outcome === COMMS_EV_COLLISION_LOST,
        covered: outcome === COMMS_EV_COVERED,
        dropped: outcome === COMMS_EV_DROPPED || outcome === COMMS_EV_MASK_FAILED,
      });
    }
    return out;
  }

  function parseCommsStats(bytes, offset) {
    const dv = makeView(bytes, offset);
    const o = COMMS_STATS_OFF;
    const pair = (off) => [dv.getUint32(off, true), dv.getUint32(off + 4, true)];
    return {
      calls_requested: pair(o.calls_requested),
      calls_delivered: pair(o.calls_delivered),
      calls_direct: pair(o.calls_direct),
      calls_covered: pair(o.calls_covered),
      calls_expired: pair(o.calls_expired),
      calls_replaced: pair(o.calls_replaced),
      calls_mask_failed: pair(o.calls_mask_failed),
      collisions_lost: pair(o.collisions_lost),
      net_busy_ticks: pair(o.net_busy_ticks),
      voice_sound_drops: pair(o.voice_sound_drops),
      token_drops: pair(o.token_drops),
      k2_token_drops: pair(o.k2_token_drops),
      flank_kills: pair(o.flank_kills),
      total_kills: pair(o.total_kills),
      calls_during_duel: pair(o.calls_during_duel),
      calls_in_clutch: pair(o.calls_in_clutch),
    };
  }

  function formatCommsBubbleEntry(kind, payload) {
    const spec = COMMS_BUBBLE_SPEC[String(kind | 0)];
    if (!spec) return null;
    const code = spec[0];
    const category = spec[1];
    let label = spec[2];
    const prio = spec[3];
    if ((kind | 0) === 1 && (payload | 0) > 1) {
      label = `CONTACT ×${payload | 0}`;
    } else if ((kind | 0) === 5 || (kind | 0) === 6 || (kind | 0) === 10) {
      const site = (payload | 0) === 1 ? "A" : (payload | 0) === 2 ? "B" : "";
      if (site) label = `${label} ${site}`;
    }
    return { prio, entry: { id: code, label, category, emergent: false } };
  }

  class CommsCalloutTracker {
    constructor(opts) {
      this.ttlTicks = (opts && Number.isInteger(opts.ttlTicks)) ? opts.ttlTicks : 28;
      this.maxPerTeam = (opts && Number.isInteger(opts.maxPerTeam)) ? opts.maxPerTeam : 2;
      this._active = new Map();
    }
    reset() {
      this._active.clear();
    }
    update(curSnap, commsEvents) {
      if (!curSnap || ((curSnap.rule_flags >>> 0) & RULES.COMMS_BLACKOUT) !== 0) {
        this._active.clear();
        return [];
      }
      const aliveById = new Map();
      const agents = curSnap.agents || [];
      for (let i = 0; i < agents.length; i++) {
        const ag = agents[i];
        if (ag && ag.alive) aliveById.set(ag.id, ag);
      }
      for (const [agId, b] of Array.from(this._active.entries())) {
        if (!aliveById.has(agId)) {
          this._active.delete(agId);
          continue;
        }
        b.ttl -= 1;
        if (b.ttl <= 0) this._active.delete(agId);
      }
      const candidates = [];
      const evList = Array.isArray(commsEvents) ? commsEvents : [];
      for (let i = 0; i < evList.length; i++) {
        const ev = evList[i];
        if (!ev) continue;
        const outcome = ev.outcome | 0;
        if (outcome !== COMMS_EV_DELIVERED && outcome !== COMMS_EV_DIRECT) continue;
        const sp = ev.speaker | 0;
        const ag = aliveById.get(sp);
        if (!ag) continue;
        const formatted = formatCommsBubbleEntry(ev.kind, ev.payload);
        if (!formatted) continue;
        candidates.push({ prio: formatted.prio, agId: sp, team: ag.team | 0, entry: formatted.entry });
      }
      candidates.sort((a, b) => (b.prio - a.prio) || (a.agId - b.agId));
      // Keep the highest-priority bubble if a speaker emits two delivered events on the same tick.
      const seenSpeakers = new Set();
      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        if (seenSpeakers.has(cand.agId)) continue;
        seenSpeakers.add(cand.agId);
        const teamActive = [];
        for (const b of this._active.values()) {
          if (b.team === cand.team && b.agent_id !== cand.agId) teamActive.push(b);
        }
        if (teamActive.length >= this.maxPerTeam) {
          let victim = teamActive[0];
          for (let j = 1; j < teamActive.length; j++) {
            const t = teamActive[j];
            if (t._prio < victim._prio || (t._prio === victim._prio && t.ttl < victim.ttl)) {
              victim = t;
            }
          }
          if (cand.prio <= victim._prio) continue;
          this._active.delete(victim.agent_id);
        }
        this._active.set(cand.agId, {
          agent_id: cand.agId,
          team: cand.team,
          code: cand.entry.id,
          label: cand.entry.label,
          category: cand.entry.category,
          emergent: Boolean(cand.entry.emergent),
          ttl: this.ttlTicks,
          _prio: cand.prio,
        });
      }
      return Array.from(this._active.values())
        .sort((a, b) => (a.team - b.team) || (a.agent_id - b.agent_id))
        .map((b) => ({
          agent_id: b.agent_id,
          team: b.team,
          code: b.code,
          label: b.label,
          category: b.category,
          emergent: b.emergent,
          ttl: b.ttl,
        }));
    }
  }

  function parseSnapshot(bytes, offset) {
    const dv = makeView(bytes, offset);
    const o = SNAP_OFF;
    const nAgents = Math.max(0, Math.min(MAX_AGENTS, dv.getUint8(o.n_agents)));
    const agents = [];
    for (let i = 0; i < nAgents; i++) {
      const alive = dv.getUint8(o.aalive + i) !== 0;
      const role = dv.getUint8(o.arole + i);
      const weapon = dv.getUint8(o.aweapon + i);
      const defaultMag = DEFAULT_WEAPON_MAG[weapon] ?? 24;
      const maxAmmo = dv.getUint8(o.amax_ammo + i) || defaultMag;
      const ammo = dv.getUint8(o.aammo + i);
      const rawCrouched = dv.getUint8(o.acrouched + i);
      const rays = [];
      if (alive) {
        const rb = i * NUM_RAYS;
        for (let r = 0; r < NUM_RAYS; r++) {
          rays.push([
            roundN(dv.getFloat32(o.ray_end_x + (rb + r) * 4, true), 2),
            roundN(dv.getFloat32(o.ray_end_y + (rb + r) * 4, true), 2),
          ]);
        }
      }
      agents.push({
        id: i,
        x: roundN(dv.getFloat32(o.ax + i * 4, true), 3),
        y: roundN(dv.getFloat32(o.ay + i * 4, true), 3),
        aim: roundN(dv.getFloat32(o.aaim + i * 4, true), 4),
        hp: roundN(dv.getFloat32(o.ahp + i * 4, true), 2),
        max_hp: roundN(dv.getFloat32(o.amax_hp + i * 4, true), 2),
        stamina: roundN(dv.getFloat32(o.astamina + i * 4, true), 3),
        team: dv.getUint8(o.ateam + i),
        role,
        alive,
        smokes: dv.getUint8(o.asmokes + i),
        he_charges: dv.getUint8(o.ahe_charges + i),
        last_act: dv.getUint8(o.alast_act + i),
        weapon,
        spread_rad: roundN(dv.getFloat32(o.aaim_spread + i * 4, true), 4),
        ammo,
        max_ammo: maxAmmo,
        reload_prog: roundN(dv.getFloat32(o.areload_prog + i * 4, true), 3),
        suppression: roundN(dv.getFloat32(o.asuppression + i * 4, true), 3),
        in_cover: dv.getUint8(o.ain_cover + i) !== 0,
        armor: roundN(dv.getFloat32(o.aarmor + i * 4, true), 2),
        max_armor: roundN(dv.getFloat32(o.amax_armor + i * 4, true), 2),
        has_helmet: dv.getUint8(o.ahas_helmet + i) !== 0,
        crouched: (rawCrouched & 1) !== 0,
        prone: (rawCrouched & 8) !== 0,
        posture_shift: (rawCrouched & 16) !== 0,
        prone_revealed: (rawCrouched & 32) !== 0,
        prone_concealed: (rawCrouched & 64) !== 0,
        lean: rawCrouched & 2 ? -1 : rawCrouched & 4 ? 1 : 0,
        vaulting: dv.getUint8(o.avaulting + i) !== 0,
        blind_ticks: dv.getUint8(o.ablind_ticks + i),
        healing_target: dv.getInt8(o.ahealing_target + i),
        med_pool: roundN(dv.getFloat32(o.amed_pool + i * 4, true), 2),
        shield_hp: roundN(dv.getFloat32(o.ashield_hp + i * 4, true), 2),
        max_shield_hp: roundN(dv.getFloat32(o.amax_shield_hp + i * 4, true), 2),
        shield_up: dv.getUint8(o.ashield_up + i) !== 0,
        active_slot: dv.getUint8(o.aactive_slot + i),
        primary_weapon: dv.getUint8(o.aprimary_weapon + i),
        primary_mag: dv.getUint8(o.aprimary_mag + i),
        primary_reserve: dv.getUint8(o.aprimary_reserve + i),
        pistol_mag: dv.getUint8(o.apistol_mag + i),
        pistol_reserve: dv.getUint8(o.apistol_reserve + i),
        melee_anim: dv.getUint8(o.amelee_anim + i),
        draw_cd: dv.getUint8(o.adraw_cd + i),
        in_smoke: dv.getUint8(o.ain_smoke + i) !== 0,
        evade_kind: dv.getUint8(o.aevade_kind + i),
        evade_ticks: dv.getUint8(o.aevade_ticks + i),
        temp_posture: (dv.getUint8(o.adyn_flags + i) & DYN_TEMP_POSTURE_BIT) !== 0,
        gun_ready_cd: dv.getUint8(o.agun_ready_cd + i),
        steady_focus: roundN(dv.getUint8(o.asteady_focus_q8 + i) / 255.0, 3),
        rays,
      });
    }

    const smokes = [];
    for (let i = 0; i < MAX_SMOKES; i++) {
      if (dv.getUint8(o.smoke_active + i)) {
        smokes.push({
          id: i,
          x: roundN(dv.getFloat32(o.smoke_xyr + (i * 3 + 0) * 4, true), 2),
          y: roundN(dv.getFloat32(o.smoke_xyr + (i * 3 + 1) * 4, true), 2),
          r: roundN(dv.getFloat32(o.smoke_xyr + (i * 3 + 2) * 4, true), 2),
          ttl: dv.getUint16(o.smoke_ttl + i * 2, true),
        });
      }
    }

    const sounds = [];
    for (let i = 0; i < MAX_SOUNDS; i++) {
      if (dv.getUint8(o.sound_active + i)) {
        sounds.push({
          id: i,
          x: roundN(dv.getFloat32(o.sound_xyr + (i * 3 + 0) * 4, true), 2),
          y: roundN(dv.getFloat32(o.sound_xyr + (i * 3 + 1) * 4, true), 2),
          r: roundN(dv.getFloat32(o.sound_xyr + (i * 3 + 2) * 4, true), 2),
          ttl: dv.getUint16(o.sound_ttl + i * 2, true),
          kind: dv.getUint8(o.sound_kind + i),
        });
      }
    }

    const pings = [];
    for (let i = 0; i < MAX_PINGS; i++) {
      if (dv.getUint8(o.ping_active + i)) {
        pings.push({
          id: i,
          x: roundN(dv.getFloat32(o.ping_xy + (i * 2 + 0) * 4, true), 2),
          y: roundN(dv.getFloat32(o.ping_xy + (i * 2 + 1) * 4, true), 2),
          team: dv.getUint8(o.ping_team + i),
        });
      }
    }

    const bullets = [];
    for (let i = 0; i < MAX_BULLETS; i++) {
      if (dv.getUint8(o.bullet_active + i)) {
        bullets.push({
          id: i,
          x: roundN(dv.getFloat32(o.bullet_xy + (i * 2 + 0) * 4, true), 2),
          y: roundN(dv.getFloat32(o.bullet_xy + (i * 2 + 1) * 4, true), 2),
          team: dv.getUint8(o.bullet_team + i),
        });
      }
    }

    const nTracers = Math.min(dv.getUint8(o.tracer_count), MAX_TRACERS);
    const tracers = [];
    for (let i = 0; i < nTracers; i++) {
      tracers.push({
        x0: roundN(dv.getFloat32(o.tracer_xy + (i * 4 + 0) * 4, true), 2),
        y0: roundN(dv.getFloat32(o.tracer_xy + (i * 4 + 1) * 4, true), 2),
        x1: roundN(dv.getFloat32(o.tracer_xy + (i * 4 + 2) * 4, true), 2),
        y1: roundN(dv.getFloat32(o.tracer_xy + (i * 4 + 3) * 4, true), 2),
        hit_kind: dv.getUint8(o.tracer_hit_kind + i),
        weapon: dv.getUint8(o.tracer_weapon + i),
        team: dv.getUint8(o.tracer_team + i),
        owner: dv.getUint8(o.tracer_owner + i),
      });
    }

    const flashes = [];
    for (let i = 0; i < MAX_FLASHES; i++) {
      const rawAct = dv.getUint8(o.flash_active + i);
      if (rawAct & 1) {
        flashes.push({
          id: i,
          x: roundN(dv.getFloat32(o.flash_xy + (i * 2 + 0) * 4, true), 2),
          y: roundN(dv.getFloat32(o.flash_xy + (i * 2 + 1) * 4, true), 2),
          ttl: dv.getUint16(o.flash_ttl + i * 2, true),
          popped: dv.getUint8(o.flash_popped + i) !== 0,
          team: dv.getUint8(o.flash_team + i),
          kind: decodeCanisterKind(rawAct),
        });
      }
    }

    const drops = [];
    for (let i = 0; i < MAX_DROPS; i++) {
      if (dv.getUint8(o.drop_active + i)) {
        drops.push({
          id: i,
          x: roundN(dv.getFloat32(o.drop_xy + (i * 2 + 0) * 4, true), 2),
          y: roundN(dv.getFloat32(o.drop_xy + (i * 2 + 1) * 4, true), 2),
          weapon: dv.getUint8(o.drop_weapon + i),
          ammo: dv.getUint8(o.drop_ammo + i),
          reserve_ammo: dv.getUint8(o.drop_reserve + i),
        });
      }
    }

    const winReason = dv.getUint8(o.win_reason);
    return {
      tick: dv.getUint16(o.tick, true),
      max_ticks: dv.getUint16(o.max_ticks, true),
      fuse_remaining: dv.getUint16(o.fuse_remaining, true),
      plant_fuse_ticks: dv.getUint16(o.plant_fuse_ticks, true) || DEFAULT_FUSE_TICKS,
      defuse_ticks: dv.getUint16(o.defuse_ticks, true) || DEFAULT_DEFUSE_TICKS,
      armed_site: dv.getUint8(o.armed_site),
      done: dv.getUint8(o.done) !== 0,
      winner: dv.getInt8(o.winner),
      win_reason: winReason,
      win_reason_label: WIN_REASONS[winReason] || "ongoing",
      team_size: dv.getUint8(o.team_size),
      n_agents: nAgents,
      site_a: [
        roundN(dv.getFloat32(o.site_a + 0, true), 2),
        roundN(dv.getFloat32(o.site_a + 4, true), 2),
        roundN(dv.getFloat32(o.site_a + 8, true), 2),
      ],
      site_b: [
        roundN(dv.getFloat32(o.site_b + 0, true), 2),
        roundN(dv.getFloat32(o.site_b + 4, true), 2),
        roundN(dv.getFloat32(o.site_b + 8, true), 2),
      ],
      site_a_prog: roundN(dv.getFloat32(o.site_a_prog, true), 3),
      site_b_prog: roundN(dv.getFloat32(o.site_b_prog, true), 3),
      defuse_prog: roundN(dv.getFloat32(o.defuse_prog, true), 3),
      fov_deg: roundN(dv.getFloat32(o.fov_deg, true), 1),
      vision_range: roundN(dv.getFloat32(o.vision_range, true), 2),
      rule_flags: dv.getUint32(o.rule_flags, true),
      agents,
      smokes,
      sounds,
      pings,
      bullets,
      tracers,
      flashes,
      drops,
      map_dirty: dv.getUint8(o.map_dirty) !== 0,
      stats: parseStats(bytes, (offset || 0) + o.stats),
    };
  }

  function readSnapMapId(bytes, offset) {
    return makeView(bytes, offset).getUint8(SNAP_OFF.map_id);
  }

  // Extracts logical (mapDim x mapDim) tiles from the 128x128 row-strided WASM tile grid.
  function extractMapTiles(bytes, offset, mapDim) {
    const dim = Math.max(1, Math.min(TS_MAP_W, mapDim | 0));
    const base = offset || 0;
    const out = new Array(dim * dim);
    for (let y = 0; y < dim; y++) {
      const srcRow = base + y * TS_MAP_W;
      const dstRow = y * dim;
      for (let x = 0; x < dim; x++) {
        out[dstRow + x] = bytes[srcRow + x];
      }
    }
    return out;
  }

  function defaultVoiceStatus() {
    return {
      mode: "unsupported",
      use_voice_film: false,
      has_hypernet: false,
      active: false,
      requested_backend: "none",
      effective_backend: "none",
      encoder_model: "",
      error: null,
    };
  }

  function resolveTeamMeta(ctrlName, kind) {
    if (BOT_META[ctrlName]) return { ...BOT_META[ctrlName] };
    const isBot = kind === "bot";
    return {
      name: String(ctrlName || (isBot ? "Tacticians" : "ONNX Policy")),
      model: isBot ? `BOT · ${ctrlName}` : `ONNX · ${ctrlName}`,
      model_full: isBot ? `Scripted ${ctrlName} bot` : `Browser ONNX policy (${ctrlName})`,
      kind: isBot ? "scripted" : "onnx",
      elo: isBot ? 1400 : null,
      eval_wr_pct: null,
      train_step: null,
    };
  }

  function buildMapPayload(opts) {
    const mapId = Number(opts.mapId) || 0;
    const mapMeta = MAPS[mapId] || MAPS[0];
    const payload = {
      type: "map",
      map_version: opts.mapVersion | 0,
      width: opts.width | 0,
      height: opts.height | 0,
      tiles: opts.tiles,
      site_a: opts.siteA || [16.0, 16.0, 4.5],
      site_b: opts.siteB || [48.0, 48.0, 4.5],
      map_id: mapId,
      map_name: mapMeta.name,
      map_meta: mapMeta,
      theme: mapMeta.theme,
      callouts: mapMeta.callouts,
      map_seed: opts.mapSeed >>> 0,
      preset_id: opts.presetId | 0,
      rule_flags: opts.ruleFlags >>> 0,
    };
    if (opts.reason !== undefined && opts.reason !== null) {
      payload.reason = opts.reason;
    }
    return payload;
  }

  function buildStatePayload(opts) {
    const presetId = opts.presetId | 0;
    const mapId = opts.mapId | 0;
    const presets = Object.keys(PRESETS)
      .map(Number)
      .sort((a, b) => a - b)
      .map((pid) => ({ preset_id: pid, ...PRESETS[pid] }));
    const maps = Object.keys(MAPS)
      .map(Number)
      .sort((a, b) => a - b)
      .map((mid) => ({ map_id: mid, ...MAPS[mid] }));
    const blueCtrl = opts.blueCtrl || "tactical";
    const redCtrl = opts.redCtrl || "tactical";
    const blueKind = opts.blueKind || "bot";
    const redKind = opts.redKind || "bot";
    return {
      preset_id: presetId,
      preset: PRESETS[presetId] || PRESETS[0],
      map_id: mapId,
      map: MAPS[mapId] || MAPS[0],
      maps,
      map_seed: opts.mapSeed >>> 0,
      map_version: opts.mapVersion | 0,
      blue_ctrl: blueCtrl,
      red_ctrl: redCtrl,
      blue_kind: blueKind,
      red_kind: redKind,
      // Issue #69 cross-pairing: displayed Blue/CT = engine team 1 (red_ctrl); Red/T = engine team 0 (blue_ctrl).
      team_meta: {
        blue: resolveTeamMeta(redCtrl, redKind),
        red: resolveTeamMeta(blueCtrl, blueKind),
      },
      blue_error: opts.blueError ?? null,
      red_error: opts.redError ?? null,
      human_seat: opts.humanSeat ?? -1,
      human_caller_optin: Boolean(opts.humanCallerOptin),
      team_comms_override: opts.teamCommsOverride ?? null,
      team_comms_active: Boolean(opts.teamCommsActive),
      comms_voice_only: Boolean(opts.commsVoiceOnly),
      callout_names: CALLOUT_NAMES.slice(),
      paused: Boolean(opts.paused),
      speed: Number(opts.speed) || 1,
      scoreboard: opts.scoreboard || { blue_rounds: 0, red_rounds: 0, draws: 0, round_num: 1 },
      coach: opts.coach || {
        blue_directive: "",
        red_directive: "",
        blue_tactic_axes: { aggression: 0, flank_b: 0, flash_safety: 0, cohesion: 0 },
        red_tactic_axes: { aggression: 0, flank_b: 0, flash_safety: 0, cohesion: 0 },
        round_complaints: [],
        presets: [],
        blue_voice: defaultVoiceStatus(),
        red_voice: defaultVoiceStatus(),
      },
      presets,
      scripted_bots: SCRIPTED_BOTS.slice(),
      checkpoints: opts.checkpoints || [],
      ws_available: Boolean(opts.wsAvailable),
      engine_ready: Boolean(opts.engineReady),
      engine_error: opts.engineError ?? null,
    };
  }

  function buildFramePayload(opts) {
    return {
      type: "frame",
      server_ts: opts.serverTs ?? 0,
      map_version: opts.mapVersion | 0,
      preset_id: opts.presetId | 0,
      map_id: opts.mapId | 0,
      map_seed: opts.mapSeed >>> 0,
      human_seat: opts.humanSeat ?? -1,
      paused: Boolean(opts.paused),
      speed: Number(opts.speed) || 1,
      blue_ctrl: opts.blueCtrl || "tactical",
      red_ctrl: opts.redCtrl || "tactical",
      scoreboard: opts.scoreboard || { blue_rounds: 0, red_rounds: 0, draws: 0, round_num: 1 },
      coach: opts.coach || {
        blue_directive: "",
        red_directive: "",
        blue_tactic_axes: { aggression: 0, flank_b: 0, flash_safety: 0, cohesion: 0 },
        red_tactic_axes: { aggression: 0, flank_b: 0, flash_safety: 0, cohesion: 0 },
        round_complaints: [],
        presets: [],
        blue_voice: defaultVoiceStatus(),
        red_voice: defaultVoiceStatus(),
      },
      radio_callouts: Array.isArray(opts.radioCallouts) ? opts.radioCallouts : [],
      comms: opts.comms || { enabled: false },
      ghosts: Array.isArray(opts.ghosts) ? opts.ghosts : [],
      belief_grids: opts.beliefGrids && typeof opts.beliefGrids === "object" ? opts.beliefGrids : {},
      belief_meta: opts.beliefMeta && typeof opts.beliefMeta === "object" ? opts.beliefMeta : {},
      events: Array.isArray(opts.events) ? opts.events : [],
      ...opts.snap,
    };
  }

  function diffEvents(prev, cur, coreEvents, opts) {
    if (!prev || !cur) return [];
    const includeCoreDoorBreach = !opts || opts.includeCoreDoorBreach !== false;
    const events = [];
    const pAgents = prev.agents || [];
    const cAgents = cur.agents || [];
    const n = Math.min(pAgents.length, cAgents.length);
    const prevById = new Map();
    const curById = new Map();
    for (const a of pAgents) prevById.set(a.id, a);
    for (const a of cAgents) curById.set(a.id, a);
    const rawCore = Array.isArray(coreEvents) ? coreEvents : [];

    const scavenged = new Set();
    for (const ce of rawCore) {
      if (ce.kind === EV_SCAVENGE && ce.actor !== EV_NONE_AGENT) scavenged.add(ce.actor);
    }

    const validId = (id) => (id === null || id === undefined || id < 0 || id === EV_NONE_AGENT ? null : id);
    const agentTeam = (aid, fallback) => {
      if (aid !== null) {
        const ag = curById.get(aid) || prevById.get(aid);
        if (ag && ag.team !== undefined) return ag.team;
      }
      return fallback !== undefined && fallback !== null && fallback !== EV_NONE_AGENT ? fallback : null;
    };
    const shooterWeapon = (aid) => {
      if (aid === null) return null;
      const ag = scavenged.has(aid) ? prevById.get(aid) || curById.get(aid) : curById.get(aid) || prevById.get(aid);
      if (!ag) return null;
      return weaponShortCode(ag.weapon !== undefined ? ag.weapon : ag.role);
    };
    const agentXy = (aid, fx, fy) => {
      if (aid !== null) {
        const ag = curById.get(aid) || prevById.get(aid);
        if (ag) return [ag.x, ag.y];
      }
      return [roundN(fx, 2), roundN(fy, 2)];
    };

    const coreKillsByVictim = new Map();
    const coreFfByVictim = new Map();
    for (const ce of rawCore) {
      const vid = validId(ce.target);
      if (ce.kind === EV_KILL && vid !== null && !coreKillsByVictim.has(vid)) coreKillsByVictim.set(vid, ce);
      else if (ce.kind === EV_FRIENDLY_FIRE && vid !== null) coreFfByVictim.set(vid, ce);
    }

    const buildKillEvent = (kind, vid, kid, flags, fbTeam, fbX, fbY, wOverride) => {
      const va = curById.get(vid) || prevById.get(vid);
      const kTeam = agentTeam(kid, fbTeam);
      const vFallback = kind === "team_kill" ? kTeam : kTeam === 0 || kTeam === 1 ? 1 - kTeam : null;
      const vTeam = agentTeam(vid, vFallback);
      return {
        kind,
        id: vid,
        x: va ? va.x : roundN(fbX, 2),
        y: va ? va.y : roundN(fbY, 2),
        aim: va ? va.aim : 0.0,
        team: vTeam !== null ? vTeam : -1,
        role: va ? va.role : 1,
        killer: kid,
        victim: vid,
        killer_team: kTeam,
        victim_team: vTeam,
        weapon: wOverride !== null && wOverride !== undefined ? weaponShortCode(wOverride) : shooterWeapon(kid),
        flags,
      };
    };

    const flankDelta = (cur.stats?.flank_hits || 0) - (prev.stats?.flank_hits || 0);
    const shotsDelta = (cur.stats?.shots_fired || 0) - (prev.stats?.shots_fired || 0);
    const curTracers = Array.isArray(cur.tracers) ? cur.tracers : [];
    const tracerOwnersKnown = curTracers.some((tr) => (tr.owner ?? EV_NONE_AGENT) !== EV_NONE_AGENT);
    const tracerWeaponsByOwner = new Map();
    for (const tr of curTracers) {
      const ow = tr.owner ?? EV_NONE_AGENT;
      if (ow !== EV_NONE_AGENT && tr.weapon !== WEAPON_KNIFE) {
        if (!tracerWeaponsByOwner.has(ow)) tracerWeaponsByOwner.set(ow, new Set());
        tracerWeaponsByOwner.get(ow).add(tr.weapon);
      }
    }

    let anyAmmoDrop = false;
    for (let i = 0; i < n; i++) {
      if (cAgents[i].alive && cAgents[i].weapon === pAgents[i].weapon && cAgents[i].ammo < pAgents[i].ammo) {
        anyAmmoDrop = true;
        break;
      }
    }

    const shotWeapon = new Map();
    const ownedUnexplained = [];
    for (let i = 0; i < n; i++) {
      const pa = pAgents[i];
      const ca = cAgents[i];
      if (!ca.alive) continue;
      const owned = tracerWeaponsByOwner.get(ca.id);
      if (ca.weapon === pa.weapon && ca.ammo < pa.ammo) {
        shotWeapon.set(i, ca.weapon);
      } else if (owned && owned.has(pa.weapon) && (ca.weapon !== pa.weapon || scavenged.has(ca.id))) {
        shotWeapon.set(i, pa.weapon);
      } else if (owned && owned.has(ca.weapon) && ca.last_act === 2) {
        ownedUnexplained.push(i);
      }
    }
    if (tracerOwnersKnown) {
      const cap = Math.max(0, shotsDelta - shotWeapon.size);
      for (let k = 0; k < Math.min(cap, ownedUnexplained.length); k++) {
        const i = ownedUnexplained[k];
        shotWeapon.set(i, cAgents[i].weapon);
      }
    } else if (!anyAmmoDrop && shotsDelta > 0) {
      for (let i = 0; i < n; i++) {
        const ca = cAgents[i];
        if (ca.alive && ca.last_act === 2 && ca.reload_prog <= 0 && !shotWeapon.has(i)) {
          shotWeapon.set(i, ca.weapon);
        }
      }
    }

    const damaged = [];
    const emittedDeaths = new Set();
    for (let i = 0; i < n; i++) {
      const pa = pAgents[i];
      const ca = cAgents[i];
      const w = shotWeapon.has(i) ? shotWeapon.get(i) : ca.weapon;
      if (shotWeapon.has(i)) {
        events.push({ kind: "shot", id: ca.id, x: ca.x, y: ca.y, aim: ca.aim, team: ca.team, weapon: w });
      }
      if (ca.alive && pa.reload_prog <= 0 && ca.reload_prog > 0) {
        events.push({ kind: "reload", id: ca.id, x: ca.x, y: ca.y, team: ca.team, weapon: w });
      }
      const drop = pa.hp - ca.hp;
      if (drop > 0.5) damaged.push([drop, ca]);
      if (pa.alive && !ca.alive) {
        const vid = ca.id;
        emittedDeaths.add(vid);
        if (coreKillsByVictim.has(vid)) {
          const ce = coreKillsByVictim.get(vid);
          const kid = validId(ce.actor);
          const wOv =
            ce.detail === EVD_HE
              ? "HE"
              : ce.detail === EVD_SHIELD_RUSH
                ? "RUSH"
                : ce.flags & EVF_MELEE
                  ? "KNIFE"
                  : ce.flags & EVF_PISTOL
                    ? "PIS"
                    : null;
          events.push(buildKillEvent("kill", vid, kid, decodeKillFlags(ce.flags), ce.team, ce.x, ce.y, wOv));
        } else if (coreFfByVictim.has(vid)) {
          const ce = coreFfByVictim.get(vid);
          const kid = validId(ce.actor);
          const isHe = ce.detail === EVD_HE;
          const wOv = isHe ? "HE" : ce.flags & EVF_MELEE ? "KNIFE" : ce.flags & EVF_PISTOL ? "PIS" : null;
          const ffFlags = isHe && kid !== null && kid === vid ? ["self_kill"] : [];
          events.push(buildKillEvent("team_kill", vid, kid, ffFlags, ce.team, ce.x, ce.y, wOv));
        } else {
          events.push({
            kind: "kill",
            id: vid,
            x: ca.x,
            y: ca.y,
            aim: ca.aim,
            team: ca.team,
            role: ca.role,
            killer: null,
            victim: vid,
            killer_team: null,
            victim_team: ca.team,
            weapon: null,
            flags: [],
          });
        }
      }
    }

    for (const [vid, ce] of coreKillsByVictim.entries()) {
      if (emittedDeaths.has(vid)) continue;
      emittedDeaths.add(vid);
      const kid = validId(ce.actor);
      const wOv =
        ce.detail === EVD_HE
          ? "HE"
          : ce.detail === EVD_SHIELD_RUSH
            ? "RUSH"
            : ce.flags & EVF_MELEE
              ? "KNIFE"
              : ce.flags & EVF_PISTOL
                ? "PIS"
                : null;
      events.push(buildKillEvent("kill", vid, kid, decodeKillFlags(ce.flags), ce.team, ce.x, ce.y, wOv));
    }

    for (const ce of rawCore) {
      if (ce.kind === EV_HELMET_DINK) {
        const vid = validId(ce.actor);
        const sid = validId(ce.target);
        const [vx, vy] = agentXy(vid, ce.x, ce.y);
        const vTeam = agentTeam(vid, ce.team);
        events.push({
          kind: "helmet_break",
          shooter: sid,
          victim: vid,
          shooter_team: agentTeam(sid),
          victim_team: vTeam,
          weapon: shooterWeapon(sid),
          x: vx,
          y: vy,
          team: vTeam !== null ? vTeam : -1,
        });
      } else if (ce.kind === EV_SHIELD_BLOCK) {
        const aid = validId(ce.actor);
        const sid = validId(ce.target);
        const [ax, ay] = agentXy(aid, ce.x, ce.y);
        const aTeam = agentTeam(aid, ce.team);
        events.push({
          kind: "shield_block",
          actor: aid,
          shooter: sid,
          actor_team: aTeam,
          shooter_team: agentTeam(sid),
          team: aTeam !== null ? aTeam : -1,
          x: ax,
          y: ay,
        });
      } else if (ce.kind === EV_FLASH_ENEMY_BLIND) {
        const aid = validId(ce.actor);
        const tid = validId(ce.target);
        const [tx, ty] = agentXy(tid, ce.x, ce.y);
        const aTeam = agentTeam(aid, ce.team);
        events.push({
          kind: "flash_enemy_blind",
          actor: aid,
          target: tid,
          actor_team: aTeam,
          target_team: agentTeam(tid),
          team: aTeam !== null ? aTeam : -1,
          x: tx,
          y: ty,
        });
      } else if (ce.kind === EV_SUPPRESS_ASSIST) {
        const aid = validId(ce.actor);
        const tid = validId(ce.target);
        const [tx, ty] = agentXy(tid, ce.x, ce.y);
        const aTeam = agentTeam(aid, ce.team);
        events.push({
          kind: "suppress_assist",
          actor: aid,
          target: tid,
          actor_team: aTeam,
          target_team: agentTeam(tid),
          team: aTeam !== null ? aTeam : -1,
          x: tx,
          y: ty,
        });
      } else if (ce.kind === EV_DOOR_BREACH && includeCoreDoorBreach) {
        const aid = validId(ce.actor);
        const aTeam = agentTeam(aid, ce.team);
        events.push({
          kind: "door_breach",
          actor: aid,
          team: aTeam !== null ? aTeam : -1,
          x: roundN(ce.x, 2),
          y: roundN(ce.y, 2),
        });
      }
    }

    const dinkSpots = [];
    for (const tr of curTracers) {
      if (tr.hit_kind > 0) {
        events.push({
          kind: "tracer",
          x0: tr.x0,
          y0: tr.y0,
          x1: tr.x1,
          y1: tr.y1,
          hit_kind: tr.hit_kind,
          hit: TRACER_HIT_LABELS[tr.hit_kind] || "miss",
          weapon: tr.weapon,
          team: tr.team,
        });
        if (tr.hit_kind === 6) {
          dinkSpots.push([tr.x1, tr.y1]);
          events.push({ kind: "dink", x: tr.x1, y: tr.y1, team: tr.team });
        } else if (tr.hit_kind === 7) {
          events.push({ kind: "shield_clang", x: tr.x1, y: tr.y1, team: tr.team });
        }
      }
    }

    for (let i = 0; i < n; i++) {
      const pa = pAgents[i];
      const ca = cAgents[i];
      if (pa.has_helmet && !ca.has_helmet && ca.alive) {
        if (!dinkSpots.some(([sx, sy]) => Math.hypot(ca.x - sx, ca.y - sy) < 1.8)) {
          dinkSpots.push([ca.x, ca.y]);
          events.push({ kind: "dink", id: ca.id, x: ca.x, y: ca.y, team: ca.team });
        }
      }
      if (ca.alive && ca.healing_target >= 0 && pa.healing_target !== ca.healing_target) {
        const tgt = curById.get(ca.healing_target);
        events.push({
          kind: "heal",
          healer_id: ca.id,
          target_id: ca.healing_target,
          x: tgt ? tgt.x : ca.x,
          y: tgt ? tgt.y : ca.y,
          team: ca.team,
        });
      }
    }

    damaged.sort((a, b) => b[0] - a[0]);
    for (let rank = 0; rank < damaged.length; rank++) {
      const [drop, ca] = damaged[rank];
      events.push({
        kind: "dmg",
        id: ca.id,
        x: ca.x,
        y: ca.y,
        amount: roundN(drop, 1),
        flank: rank < flankDelta,
        team: ca.team,
      });
    }

    const prevSmokeIds = new Set((prev.smokes || []).map((s) => s.id));
    for (const s of cur.smokes || []) {
      if (!prevSmokeIds.has(s.id)) events.push({ kind: "smoke", x: s.x, y: s.y });
    }

    const prevFlashPop = new Map((prev.flashes || []).map((f) => [f.id, Boolean(f.popped)]));
    const flashPopSpots = [];
    const hePopSpots = [];
    for (const f of cur.flashes || []) {
      if (!f.popped || prevFlashPop.get(f.id)) continue;
      if (f.kind === "flash") {
        flashPopSpots.push([f.x, f.y]);
        events.push({ kind: "flash_pop", x: f.x, y: f.y, team: f.team });
      } else if (f.kind === "he") {
        hePopSpots.push([f.x, f.y]);
        events.push({ kind: "he_detonate", x: f.x, y: f.y, team: f.team });
      }
    }
    for (const s of cur.sounds || []) {
      if (s.kind === 5) {
        const prevSame = (prev.sounds || []).find((ps) => ps.id === s.id && ps.kind === 5);
        if (!prevSame || s.ttl > prevSame.ttl) {
          if (!flashPopSpots.some(([px, py]) => Math.hypot(s.x - px, s.y - py) < 2.5)) {
            flashPopSpots.push([s.x, s.y]);
            events.push({ kind: "flash_pop", x: s.x, y: s.y, team: 0 });
          }
        }
      } else if (s.kind === SOUND_HE_BLAST) {
        const prevSame = (prev.sounds || []).find((ps) => ps.id === s.id && ps.kind === SOUND_HE_BLAST);
        if (!prevSame || s.ttl > prevSame.ttl) {
          if (!hePopSpots.some(([px, py]) => Math.hypot(s.x - px, s.y - py) < 2.5)) {
            hePopSpots.push([s.x, s.y]);
            events.push({ kind: "he_detonate", x: s.x, y: s.y, team: 0 });
          }
        }
      }
    }

    const prevPingIds = new Set((prev.pings || []).map((p) => p.id));
    for (const p of cur.pings || []) {
      if (!prevPingIds.has(p.id)) events.push({ kind: "ping", x: p.x, y: p.y, team: p.team });
    }

    if ((prev.armed_site || 0) === 0 && (cur.armed_site || 0) > 0) {
      events.push({ kind: "armed", site: cur.armed_site });
    }
    if (!prev.done && cur.done) {
      events.push({
        kind: "round_end",
        winner: cur.winner,
        win_reason: cur.win_reason,
        win_reason_label: cur.win_reason_label,
      });
    }
    return events;
  }

  function encodeSimMoveDir(moveId, egoMoveFrame) {
    if (!egoMoveFrame) return moveId | 0;
    const d = moveId & 0x7f;
    return d >= 1 && d < NUM_MOVE_DIRS ? (d | MOVE_EGO_FLAG) : 0;
  }

  // Exact 21-D prev_act layout matching tools/export_policy_onnx.py:encode_prev_act.
  function encodePrevAct(moveIds, aimIds, stanceIds, opts) {
    const bsz = moveIds.length;
    const numAim = (opts && opts.numAimDeltas) || NUM_AIM_DELTAS_FINE;
    const numStance = (opts && opts.numStanceActs) || NUM_STANCE_ACTS_DYN;
    const out = new Float32Array(bsz * ACTION_OH_DIM);
    for (let i = 0; i < bsz; i++) {
      const m = moveIds[i] | 0;
      if (m < 0 || m >= NUM_MOVE_DIRS) {
        throw new RangeError(`move_id must be in [0, 8] without MOVE_EGO_FLAG (got ${m})`);
      }
      const base = i * ACTION_OH_DIM;
      out[base + m] = 1.0;
      const a = aimIds[i] | 0;
      if (numAim === NUM_AIM_DELTAS) {
        const ca = Math.max(0, Math.min(NUM_AIM_DELTAS - 1, a));
        out[base + NUM_MOVE_DIRS + ca] = 1.0;
      } else {
        const ca = Math.max(0, Math.min(NUM_AIM_DELTAS_FINE - 1, a));
        const row = AIM_BARY_TABLE[ca];
        for (let k = 0; k < NUM_AIM_DELTAS; k++) out[base + NUM_MOVE_DIRS + k] = row[k];
      }
      const sOff = base + NUM_MOVE_DIRS + NUM_AIM_DELTAS;
      const s = stanceIds[i] | 0;
      if (numStance === NUM_STANCE_ACTS) {
        const cs = Math.max(0, Math.min(NUM_STANCE_ACTS - 1, s));
        out[sOff + cs] = 1.0;
      } else {
        const cs = Math.max(0, Math.min(NUM_STANCE_ACTS_HE - 1, s));
        const row = STANCE_OH_TABLE[cs];
        for (let k = 0; k < NUM_STANCE_ACTS; k++) out[sOff + k] = row[k];
      }
    }
    return out;
  }

  function bestAimIdx(currentAim, targetAim, fineAim) {
    const table = fineAim ? AIM_DELTAS_FINE_DEG : AIM_DELTAS_DEG;
    const diffDeg = (wrapPi(targetAim - currentAim) * 180.0) / Math.PI;
    let bestI = AIM_IDX_ZERO;
    let bestErr = Infinity;
    for (let i = 0; i < table.length; i++) {
      const err = Math.abs(table[i] - diffDeg);
      if (err < bestErr) {
        bestErr = err;
        bestI = i;
      }
    }
    return bestI;
  }

  function encodeHumanAimIdx(currentAim, targetAim, ruleFlags) {
    const rf = ruleFlags >>> 0;
    if ((rf & RULES.HUMAN_CONT_AIM) !== 0) {
      const diffDeg = (wrapPi(targetAim - currentAim) * 180.0) / Math.PI;
      const clamped = Math.max(-45.0, Math.min(45.0, diffDeg));
      const q = AIM_QUANT_ZERO + Math.round(clamped * 2.0);
      return Math.max(AIM_QUANT_BASE, Math.min(AIM_QUANT_MAX, q));
    }
    return bestAimIdx(currentAim, targetAim, (rf & RULES.FINE_AIM) !== 0);
  }

  // Convert either a continuous human aim code (64..244, 0.5°/step centered at 154=0°)
  // or a discrete policy aim index back to the nearest coarse (7) / fine (11) aim bin
  // so team-0 ONNX policy `prev_act` stays aligned with realized human aiming.
  function decodeAimCodeToPolicyIdx(aimCode, numAimDeltas) {
    const nAim = numAimDeltas === NUM_AIM_DELTAS ? NUM_AIM_DELTAS : NUM_AIM_DELTAS_FINE;
    const code = aimCode | 0;
    if (code >= AIM_QUANT_BASE && code <= AIM_QUANT_MAX) {
      const diffDeg = (code - AIM_QUANT_ZERO) * 0.5;
      const table = nAim === NUM_AIM_DELTAS ? AIM_DELTAS_DEG : AIM_DELTAS_FINE_DEG;
      let bestI = AIM_IDX_ZERO;
      let bestErr = Infinity;
      for (let i = 0; i < table.length; i++) {
        const err = Math.abs(table[i] - diffDeg);
        if (err < bestErr) {
          bestErr = err;
          bestI = i;
        }
      }
      return bestI;
    }
    return Math.max(0, Math.min(nAim - 1, code));
  }

  function clampHumanMoveDir(rawMoveDir) {
    if (!Number.isInteger(rawMoveDir) || rawMoveDir < 0 || rawMoveDir > 0xff) return 0;
    const egoBit = (rawMoveDir & MOVE_EGO_FLAG) !== 0 ? MOVE_EGO_FLAG : 0;
    const d = Math.max(0, Math.min(NUM_MOVE_DIRS - 1, rawMoveDir & 0x7f));
    return d > 0 ? (d | egoBit) : 0;
  }

  // Exact mirror of src/vq_radio.py:RadioChannel.compute_mask (B x B bool row-major).
  function computeRadioMask(rxXy, rxAlive, rxTeam, prevState, ruleFlags, radioRange, ruleCard) {
    const b = rxAlive.length;
    const out = new Uint8Array(b * b);
    if (!prevState || !prevState.radioHasPrev) return out;
    const rf = ruleFlags >>> 0;
    let blackout = (rf & RULES.COMMS_BLACKOUT) !== 0;
    let prox = (rf & RULES.PROXIMITY_RADIO) !== 0;
    if (ruleCard && ruleCard.length >= 11) {
      if (ruleCard[9] > 0.5) prox = true;
      if (ruleCard[10] > 0.5) blackout = true;
    }
    if (blackout) return out;
    const rng = Number.isFinite(radioRange) ? radioRange : 14.0;
    const rngSq = rng * rng;
    for (let i = 0; i < b; i++) {
      if (!rxAlive[i]) continue;
      const ix = rxXy[i * 2];
      const iy = rxXy[i * 2 + 1];
      for (let j = 0; j < b; j++) {
        if (i === j || !prevState.radioPrevAlive[j]) continue;
        if (rxTeam[i] !== prevState.radioPrevTeam[j]) continue;
        if (prox) {
          const dx = ix - prevState.radioPrevXy[j * 2];
          const dy = iy - prevState.radioPrevXy[j * 2 + 1];
          if (dx * dx + dy * dy > rngSq) continue;
        }
        out[i * b + j] = 1;
      }
    }
    return out;
  }

  // Map-agnostic local steering fallback bots for zero-NN browser live play & headless tests.
  // Reads only each agent's own snapshot state, nav_obs, and visible entity tokens (zero map waypoints).
  function stepFallbackBots(snap, navObs, tokens, tokenMask, opts) {
    const n = snap.n_agents;
    const move = new Int32Array(MAX_AGENTS);
    const aim = new Int32Array(MAX_AGENTS).fill(AIM_IDX_ZERO);
    const stance = new Int32Array(MAX_AGENTS);
    const maxTok = (opts && opts.maxTokens) || 32;
    const tokDim = (opts && opts.tokenDim) || TOKEN_DIM;
    const navDim = (opts && opts.navObsDim) || 32;
    const fineAim = ((snap.rule_flags >>> 0) & RULES.FINE_AIM) !== 0;

    for (let i = 0; i < n; i++) {
      const ag = snap.agents[i];
      if (!ag || !ag.alive) continue;
      const style = (opts && opts[ag.team]) || "tactical";

      // 1. Scan own honest tokens for nearest visible enemy.
      let bestDistSq = Infinity;
      let ex = 0;
      let ey = 0;
      let hasEnemy = false;
      const rowBase = i * maxTok;
      for (let k = 0; k < maxTok; k++) {
        if (!tokenMask[rowBase + k]) continue;
        const tBase = (rowBase + k) * tokDim;
        if (tokens[tBase + 1] > 0.5) {
          const dx = tokens[tBase + 6] * 32.0;
          const dy = tokens[tBase + 7] * 32.0;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            ex = dx;
            ey = dy;
            hasEnemy = true;
          }
        }
      }

      if (hasEnemy) {
        const tgtAngle = Math.atan2(ey, ex);
        aim[i] = bestAimIdx(ag.aim, tgtAngle, fineAim);
        const err = Math.abs(wrapPi(tgtAngle - ag.aim));
        stance[i] = err < 0.28 && ag.reload_prog <= 0 ? 2 : style === "rush" ? 1 : 0;
        if (style === "hold") {
          move[i] = 0;
        } else {
          const dist = Math.sqrt(bestDistSq);
          move[i] = dist > (style === "rush" ? 4.0 : 9.0) ? (1 | MOVE_EGO_FLAG) : (3 | MOVE_EGO_FLAG);
        }
        continue;
      }

      // 2. No visible enemy: follow own local nav_obs objective gradient (ego dirs 0..7 -> move 1..8).
      let targetSiteX = snap.site_a[0];
      let targetSiteY = snap.site_a[1];
      if (snap.armed_site === 2 || (snap.armed_site === 0 && (ag.id % 2 === 1))) {
        targetSiteX = snap.site_b[0];
        targetSiteY = snap.site_b[1];
      }
      const sDx = targetSiteX - ag.x;
      const sDy = targetSiteY - ag.y;
      const sDist = Math.hypot(sDx, sDy);
      const wantAngle = Math.atan2(sDy, sDx);
      aim[i] = bestAimIdx(ag.aim, wantAngle, fineAim);

      if (style === "hold" && sDist < 6.0) {
        move[i] = 0;
        stance[i] = 0;
        continue;
      }

      let bestDir = 1;
      let bestScore = -1e9;
      const nBase = i * navDim;
      const dirUx = sDist > 1e-4 ? sDx / sDist : Math.cos(ag.aim);
      const dirUy = sDist > 1e-4 ? sDy / sDist : Math.sin(ag.aim);
      for (let d = 0; d < 8; d++) {
        const clear = navObs[nBase + d];
        const ang = ag.aim + d * (Math.PI / 4);
        const align = Math.cos(ang) * dirUx + Math.sin(ang) * dirUy;
        const score = align + (clear > 0.25 ? 0.6 : -2.0) + clear * 0.4;
        if (score > bestScore) {
          bestScore = score;
          bestDir = d + 1;
        }
      }
      move[i] = bestDir | MOVE_EGO_FLAG;
      stance[i] = style === "rush" && ag.stamina > 0.25 ? 1 : 0;
    }

    return { move, aim, stance };
  }

  class MemoryGhostTracker {
    constructor() {
      this.memories = [new Map(), new Map()];
      this.prevPos = new Map();
    }
    reset() {
      this.memories = [new Map(), new Map()];
      this.prevPos = new Map();
    }
    _canSee(ally, enemy, fovDeg, visRange, tiles, w, h) {
      if (!ally.alive || ally.blind_ticks > 0) return false;
      const dx = enemy.x - ally.x;
      const dy = enemy.y - ally.y;
      const d = Math.hypot(dx, dy);
      if (d > visRange) return false;
      const halfFov = ((fovDeg * 0.5) * Math.PI) / 180.0;
      if (Math.abs(wrapPi(Math.atan2(dy, dx) - ally.aim)) > halfFov) return false;
      const steps = Math.max(1, Math.ceil(d * 2.0));
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        const tx = Math.floor(ally.x + dx * t);
        const ty = Math.floor(ally.y + dy * t);
        if (tx < 0 || tx >= w || ty < 0 || ty >= h) return false;
        const cell = tiles[ty * w + tx];
        if (cell === TILE_WALL || cell === TILE_THIN_COVER || cell === TILE_DOOR) return false;
      }
      return true;
    }
    update(snap, tiles, wantTeams, mapW, mapH) {
      const tick = snap.tick;
      const agents = snap.agents || [];
      const vel = new Map();
      for (const ag of agents) {
        const p = this.prevPos.get(ag.id);
        vel.set(ag.id, p ? [ag.x - p[0], ag.y - p[1]] : [0, 0]);
        this.prevPos.set(ag.id, [ag.x, ag.y]);
      }
      const byTeam = [[], []];
      for (const ag of agents) byTeam[ag.team === 1 ? 1 : 0].push(ag);
      const ghosts = [];
      const maxAge = POLICY_HZ * 10;
      for (const obsTeam of [0, 1]) {
        const enemyTeam = 1 - obsTeam;
        const memMap = this.memories[obsTeam];
        for (const enemy of byTeam[enemyTeam]) {
          if (!enemy.alive) {
            memMap.delete(enemy.id);
            continue;
          }
          const seen = byTeam[obsTeam].some((ally) =>
            this._canSee(ally, enemy, snap.fov_deg, snap.vision_range, tiles, mapW, mapH)
          );
          if (seen) {
            const v = vel.get(enemy.id) || [0, 0];
            memMap.set(enemy.id, { x: enemy.x, y: enemy.y, vx: v[0], vy: v[1], tick });
            continue;
          }
          const entry = memMap.get(enemy.id);
          if (!entry) continue;
          const age = tick - entry.tick;
          if (age > maxAge || age < 0) {
            memMap.delete(enemy.id);
            continue;
          }
          if (age <= 30) {
            const nx = entry.x + entry.vx * 0.35;
            const ny = entry.y + entry.vy * 0.35;
            const tx = Math.floor(nx);
            const ty = Math.floor(ny);
            if (tx >= 0 && tx < mapW && ty >= 0 && ty < mapH) {
              const cell = tiles[ty * mapW + tx];
              if (cell !== TILE_WALL && cell !== TILE_THIN_COVER && cell !== TILE_LOW_COVER && cell !== TILE_DOOR) {
                entry.x = nx;
                entry.y = ny;
              }
            }
            entry.vx *= 0.88;
            entry.vy *= 0.88;
          }
          if (wantTeams && wantTeams[obsTeam]) {
            if (age < 4) continue;
            const distBody = Math.hypot(entry.x - enemy.x, entry.y - enemy.y);
            if (age < 10 && distBody < 0.85) continue;
            const conf = Math.max(0.14, 0.94 * Math.exp(-age / 95.0));
            ghosts.push({
              x: roundN(entry.x, 2),
              y: roundN(entry.y, 2),
              conf: roundN(conf, 2),
              team: enemyTeam,
              observer_team: obsTeam,
              target_id: enemy.id,
              visible_to_observer: false,
              overlap_body: distBody < 1.15,
              age_s: roundN(age / POLICY_HZ, 1),
              source: "memory",
            });
          }
        }
      }
      return ghosts;
    }
  }

  return {
    ...META,
    ACTION_OH_DIM,
    AIM_DELTAS_DEG,
    AIM_DELTAS_FINE_DEG,
    WEAPON_SHORT_CODES,
    AIM_BARY_TABLE,
    STANCE_OH_TABLE,
    parseSnapshot,
    readSnapMapId,
    parseStats,
    parseEvents,
    parseCommsEvents,
    parseCommsStats,
    formatCommsBubbleEntry,
    CommsCalloutTracker,
    extractMapTiles,
    defaultVoiceStatus,
    buildMapPayload,
    buildStatePayload,
    buildFramePayload,
    diffEvents,
    encodeSimMoveDir,
    encodePrevAct,
    encodeHumanAimIdx,
    decodeAimCodeToPolicyIdx,
    clampHumanMoveDir,
    bestAimIdx,
    computeRadioMask,
    stepFallbackBots,
    MemoryGhostTracker,
  };
});
