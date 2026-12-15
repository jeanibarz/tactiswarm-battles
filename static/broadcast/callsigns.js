/**
 * Fixed per-seat broadcast call-signs helper for the browser viewer.
 *
 * Reads the single source of truth `callsigns.json` sitting alongside this
 * module and derives operator role from `seat % 3` to match the C simulator
 * (`sim/tactiswarm_core.c`) and Python helper (`src/broadcast/callsigns.py`).
 */

export const MAX_SEATS_PER_TEAM = 12;
export const ROLE_NAMES = Object.freeze(["Breacher", "Smoker", "Scout"]);
export const ROLE_SHORTS = Object.freeze(["BR", "SM", "SC"]);
export const DEFAULT_CALLSIGNS_URL = new URL("./callsigns.json", import.meta.url).href;

const ASCII_LETTERS_RE = /^[A-Za-z]+$/;

/**
 * Normalize a team identifier to canonical `"red"` (sim team 0, attack) or
 * `"blue"` (sim team 1, defend).
 *
 * @param {number | string} team
 * @returns {"red" | "blue"}
 */
export function normalizeTeam(team) {
  if (team === 0) return "red";
  if (team === 1) return "blue";
  if (typeof team === "string") {
    const lower = team.toLowerCase();
    if (lower === "red" || lower === "blue") return lower;
  }
  throw new RangeError(`Invalid team identifier: ${String(team)} (expected 0/'red' or 1/'blue')`);
}

/**
 * Derive `{ role, role_short }` for a seat index `0..11` using `seat % 3`.
 *
 * @param {number} seat
 * @returns {{ role: string, role_short: string }}
 */
export function roleForSeat(seat) {
  if (!Number.isInteger(seat) || seat < 0 || seat >= MAX_SEATS_PER_TEAM) {
    throw new RangeError(
      `Invalid seat index: ${String(seat)} (expected integer 0..${MAX_SEATS_PER_TEAM - 1})`
    );
  }
  const roleIdx = seat % 3;
  return {
    role: ROLE_NAMES[roleIdx],
    role_short: ROLE_SHORTS[roleIdx],
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Build a validated, immutable lookup registry from parsed `callsigns.json` data.
 *
 * @param {object} data
 */
export function createCallsignRegistry(data) {
  if (!isPlainObject(data)) {
    throw new TypeError("callsigns data must be an object");
  }
  const teamsRaw = Object.hasOwn(data, "teams") ? data.teams : null;
  if (!isPlainObject(teamsRaw)) {
    throw new TypeError("callsigns data missing 'teams' mapping");
  }
  const teamKeys = Object.keys(teamsRaw);
  if (
    teamKeys.length !== 2 ||
    !Object.hasOwn(teamsRaw, "red") ||
    !Object.hasOwn(teamsRaw, "blue")
  ) {
    throw new RangeError("callsigns data 'teams' must have exact keys 'red' and 'blue'");
  }
  const red = Array.isArray(teamsRaw.red) ? [...teamsRaw.red] : null;
  const blue = Array.isArray(teamsRaw.blue) ? [...teamsRaw.blue] : null;
  if (!red || red.length !== MAX_SEATS_PER_TEAM || !blue || blue.length !== MAX_SEATS_PER_TEAM) {
    throw new RangeError(`Each team must define exactly ${MAX_SEATS_PER_TEAM} call-signs`);
  }
  const humanDropIn = Object.hasOwn(data, "human_drop_in") ? data.human_drop_in : null;
  if (typeof humanDropIn !== "string" || !ASCII_LETTERS_RE.test(humanDropIn)) {
    throw new TypeError("callsigns data missing valid ASCII 'human_drop_in' call-sign");
  }

  const teamNamesSet = new Set();
  const seenLower = new Set();
  for (const name of [...red, ...blue]) {
    if (typeof name !== "string" || !ASCII_LETTERS_RE.test(name)) {
      throw new TypeError(`Invalid call-sign: ${String(name)}`);
    }
    const lowered = name.toLowerCase();
    if (seenLower.has(lowered)) {
      throw new RangeError(`Duplicate call-sign: ${name}`);
    }
    teamNamesSet.add(name);
    seenLower.add(lowered);
  }
  if (seenLower.has(humanDropIn.toLowerCase())) {
    throw new RangeError(`human_drop_in '${humanDropIn}' collides with a team call-sign`);
  }

  const allNamesSet = new Set([...teamNamesSet, humanDropIn]);
  const lexiconRaw = Object.hasOwn(data, "lexicon") ? data.lexicon : null;
  if (!isPlainObject(lexiconRaw)) {
    throw new TypeError("callsigns data missing 'lexicon' mapping");
  }
  const lexiconKeys = Object.keys(lexiconRaw);
  if (lexiconKeys.length !== allNamesSet.size) {
    throw new RangeError("Lexicon keys must match call-signs exactly");
  }
  const lexiconMap = new Map();
  for (const name of allNamesSet) {
    if (!Object.hasOwn(lexiconRaw, name)) {
      throw new RangeError(`Lexicon missing pronunciation for '${name}'`);
    }
    const entry = lexiconRaw[name];
    if (
      !isPlainObject(entry) ||
      !Object.hasOwn(entry, "ipa") ||
      typeof entry.ipa !== "string" ||
      !entry.ipa.trim() ||
      !Object.hasOwn(entry, "respelling") ||
      typeof entry.respelling !== "string" ||
      !entry.respelling.trim()
    ) {
      throw new TypeError(`Invalid lexicon entry for '${name}'`);
    }
    lexiconMap.set(name, Object.freeze({ ipa: entry.ipa, respelling: entry.respelling }));
  }

  const teamsMap = new Map([
    ["red", Object.freeze(red)],
    ["blue", Object.freeze(blue)],
  ]);

  function callsignFor(team, seat, options = {}) {
    const canonicalTeam = normalizeTeam(team);
    const { role, role_short } = roleForSeat(seat);
    const isHuman = Boolean(options && options.isHuman);
    const name = isHuman ? humanDropIn : teamsMap.get(canonicalTeam)[seat];
    return { name, role, role_short, team: canonicalTeam };
  }

  function callsignForAgent(agentId, teamSize, options = {}) {
    if (!Number.isInteger(teamSize) || teamSize < 1 || teamSize > MAX_SEATS_PER_TEAM) {
      throw new RangeError(`Invalid teamSize: ${String(teamSize)} (expected integer 1..${MAX_SEATS_PER_TEAM})`);
    }
    if (!Number.isInteger(agentId) || agentId < 0 || agentId >= 2 * teamSize) {
      throw new RangeError(`Invalid agentId: ${String(agentId)} (expected integer 0..${2 * teamSize - 1})`);
    }
    const team = agentId < teamSize ? 0 : 1;
    const seat = agentId < teamSize ? agentId : agentId - teamSize;
    return callsignFor(team, seat, options);
  }

  function isKnownCallsign(name, options = {}) {
    if (typeof name !== "string") return false;
    const includeHuman = options?.includeHuman === undefined ? true : Boolean(options.includeHuman);
    return includeHuman ? allNamesSet.has(name) : teamNamesSet.has(name);
  }

  function pronunciationFor(name) {
    if (typeof name !== "string" || !lexiconMap.has(name)) {
      throw new RangeError(`Unknown call-sign: ${String(name)}`);
    }
    const entry = lexiconMap.get(name);
    return { ipa: entry.ipa, respelling: entry.respelling };
  }

  return Object.freeze({
    humanDropIn,
    callsignFor,
    callsignForAgent,
    isKnownCallsign,
    pronunciationFor,
    allCallsigns(options = {}) {
      const includeHuman = options?.includeHuman === undefined ? true : Boolean(options.includeHuman);
      return includeHuman ? [...red, ...blue, humanDropIn] : [...red, ...blue];
    },
    teamRoster(team) {
      const canonicalTeam = normalizeTeam(team);
      return Array.from({ length: MAX_SEATS_PER_TEAM }, (_, seat) => callsignFor(canonicalTeam, seat));
    },
  });
}

/**
 * Fetch and construct a call-sign registry in browser environments.
 *
 * @param {string} [url]
 * @param {typeof fetch} [fetchImpl]
 */
export async function loadCallsigns(url = DEFAULT_CALLSIGNS_URL, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetch implementation is required to load callsigns.json");
  }
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new Error(`Failed to load callsigns from ${url}: HTTP ${response.status}`);
  }
  const data = await response.json();
  return createCallsignRegistry(data);
}
