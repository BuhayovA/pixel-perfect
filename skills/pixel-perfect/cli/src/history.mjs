import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "./util.mjs";

/** Rounds of edits one frame gets before the check tells the agent to stop and hand off. */
export const DEFAULT_ROUND_BUDGET = 8;
/** Rounds a granted extension adds ("check --more-rounds", the user's decision). */
export const EXTRA_ROUNDS = 4;
/** Identical reports in a row (the code changed in between) after which further edits are not expected to help. */
export const NO_PROGRESS_ROUNDS = 3;
/** Checks of unchanged code in a row after which the agent is told that repeating the check changes nothing. */
export const SAME_CODE_REPEATS = 3;
const MAX_STORED_ROUNDS = 40;

/** @typedef {{ nodeId: string, check: string, property: string, actual: string, severity: string, consequenceOf?: string | null }} FindingLike */
/**
 * @typedef {{
 *   round: number, at: string, fingerprint: string | null, status: string, rootCauses: number,
 *   findings: Record<string, string>, repeats?: number,
 * }} HistoryRound
 * @typedef {{ version: 1, startedAt: string | null, budget: number, compareFrom?: number, rounds: HistoryRound[] }} History
 * compareFrom: rounds up to this number are not used for "no progress" and "cycle" (set when the user grants more rounds).
 */

export const historyFile = (frameOutDir) => path.join(frameOutDir, "history.json");

/** @returns {History} */
const emptyHistory = (startedAt) => ({ version: 1, startedAt: startedAt ?? null, budget: DEFAULT_ROUND_BUDGET, rounds: [] });

/**
 * History of this frame's session. A new "spec" run (another startedAt) starts an empty one; an unreadable file too.
 * @param {string} frameOutDir
 * @param {string | undefined} startedAt session start of the frame
 * @returns {History}
 */
export const loadHistory = (frameOutDir, startedAt) => {
	const file = historyFile(frameOutDir);
	try {
		if (!fs.existsSync(file)) return emptyHistory(startedAt);
		const raw = readJson(file);
		if (raw?.version !== 1 || !Array.isArray(raw.rounds)) return emptyHistory(startedAt);
		if ((raw.startedAt ?? null) !== (startedAt ?? null)) return emptyHistory(startedAt);
		return {
			version: 1,
			startedAt: raw.startedAt ?? null,
			budget: Number.isInteger(raw.budget) ? raw.budget : DEFAULT_ROUND_BUDGET,
			compareFrom: Number.isInteger(raw.compareFrom) ? raw.compareFrom : 0,
			rounds: raw.rounds,
		};
	} catch {
		return emptyHistory(startedAt);
	}
};

/** @param {string} frameOutDir @param {History} history */
export const saveHistory = (frameOutDir, history) => writeJson(historyFile(frameOutDir), { ...history, rounds: history.rounds.slice(-MAX_STORED_ROUNDS) });

/** Numbers inside a value rounded to half a pixel, so sub-pixel noise between two runs is not a change. */
const coarse = (value) => String(value ?? "").replace(/-?\d+(?:\.\d+)?/g, (n) => String(Math.round(Number(n) * 2) / 2));

/**
 * What a round's report says, as { key: page value }: one entry per root cause, one for all unmapped nodes, and
 * the pixel gate when it is the only thing left. Two rounds with equal signatures have the same report.
 * @param {{ violations: FindingLike[], pixel?: { mismatchPercent: number, sizeMismatch?: boolean, actualSize?: { width: number, height: number } } | null, summary?: { pixelFail?: boolean } }} report
 * @returns {Record<string, string>}
 */
export const signatureOf = (report) => {
	/** @type {Record<string, string>} */
	const findings = {};
	const causes = (report.violations ?? []).filter((v) => v.severity === "fail" && !v.consequenceOf);
	const unmapped = causes.filter((v) => v.check === "coverage");
	if (unmapped.length) findings["coverage|unmapped"] = `${unmapped.length} nodes`;
	for (const v of causes) {
		// The pixel gate has its own entry below, with the share rounded so render noise is not a change.
		if (v.check === "coverage" || v.check === "pixel") continue;
		findings[`${v.nodeId}|${v.check}|${v.property}`] = coarse(v.actual);
	}
	// The pixel gate counts only when nothing else is left: next to numeric findings it follows from them, and its
	// share moves a little between two renders of the same page, which would hide a report that does not change.
	if (report.summary?.pixelFail && report.pixel && !Object.keys(findings).length) {
		const size = report.pixel.sizeMismatch && report.pixel.actualSize ? ` size ${report.pixel.actualSize.width}x${report.pixel.actualSize.height}` : "";
		findings["pixel|gate"] = `${Math.round(report.pixel.mismatchPercent * 2) / 2}%${size}`;
	}
	return findings;
};

const sameFindings = (a, b) => {
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every((key) => b[key] === a[key]);
};

/**
 * Adds this check to the history. A check of the same code as the last entry replaces it (its round number stays).
 * @param {History} history
 * @param {{ round: number, sameCode: boolean, fingerprint: string | null, status: string, rootCauses: number, findings: Record<string, string>, at?: string }} entry
 * @returns {History}
 */
export const recordRound = (history, entry) => {
	const at = entry.at ?? new Date().toISOString();
	const last = history.rounds.at(-1);
	const next = { round: entry.round, at, fingerprint: entry.fingerprint, status: entry.status, rootCauses: entry.rootCauses, findings: entry.findings };
	if (entry.sameCode && last && last.round === entry.round) {
		const repeats = sameFindings(last.findings, entry.findings) ? (last.repeats ?? 1) + 1 : 1;
		return { ...history, rounds: [...history.rounds.slice(0, -1), { ...next, repeats }] };
	}
	return { ...history, rounds: [...history.rounds, { ...next, repeats: 1 }] };
};

/**
 * For how many rounds in a row (this one included) each finding has had the same page value.
 * @param {History} history history that already contains the current round as its last entry
 * @returns {Record<string, number>} finding key -> rounds
 */
export const findingAges = (history) => {
	const current = history.rounds.at(-1);
	if (!current) return {};
	/** @type {Record<string, number>} */
	const ages = {};
	for (const [key, value] of Object.entries(current.findings)) {
		let age = 0;
		for (let i = history.rounds.length - 1; i >= 0 && history.rounds[i].findings[key] === value; i--) age++;
		ages[key] = age;
	}
	return ages;
};

/**
 * Compared with the round before: which findings went away, which are new, which stayed with the same value.
 * @param {History} history history with the current round as its last entry
 * @returns {{ fixed: string[], added: string[], unchanged: string[], changed: string[] } | null} null in the first round
 */
export const progressOf = (history) => {
	const current = history.rounds.at(-1);
	const previous = history.rounds.at(-2);
	if (!current || !previous) return null;
	const now = current.findings;
	const before = previous.findings;
	return {
		fixed: Object.keys(before).filter((key) => !(key in now)),
		added: Object.keys(now).filter((key) => !(key in before)),
		unchanged: Object.keys(now).filter((key) => before[key] === now[key]),
		changed: Object.keys(now).filter((key) => key in before && before[key] !== now[key]),
	};
};

/**
 * Whether more edits make sense. Decided on a failing check only:
 * - "limit": the round budget is used up;
 * - "no-progress": the report is identical for NO_PROGRESS_ROUNDS rounds in a row although the code changed each time;
 * - "cycle": the same report came up NO_PROGRESS_ROUNDS times with other reports in between, so the edits go in circles;
 * - "same-code": the same code was checked SAME_CODE_REPEATS times in a row with the same result.
 * @param {History} history history with the current round as its last entry
 * @returns {{ reason: "limit" | "no-progress" | "cycle" | "same-code", rounds: number, since?: number } | null}
 */
export const stopVerdict = (history) => {
	const current = history.rounds.at(-1);
	if (!current || current.status !== "FAIL") return null;
	// The last round of the budget that still fails ends the loop: there is no round left to fix what it reports.
	if (current.round >= history.budget) return { reason: "limit", rounds: history.budget };
	if ((current.repeats ?? 1) >= SAME_CODE_REPEATS) return { reason: "same-code", rounds: current.repeats ?? SAME_CODE_REPEATS };
	if (!Object.keys(current.findings).length) return null;
	// Rounds from before a granted extension do not count against the new ones.
	const rounds = history.rounds.filter((r) => r.round > (history.compareFrom ?? 0));
	// How often this exact report came up since then. Three times means two rounds of edits brought nothing:
	// in a row it is "no progress", with other reports in between the edits go in circles (A, B, A, B, A).
	const visits = rounds.filter((r) => sameFindings(r.findings, current.findings));
	if (visits.length < NO_PROGRESS_ROUNDS) return null;
	const inRow = rounds.slice(-NO_PROGRESS_ROUNDS).every((r) => sameFindings(r.findings, current.findings));
	return inRow ? { reason: "no-progress", rounds: NO_PROGRESS_ROUNDS } : { reason: "cycle", rounds: visits.length, since: visits[0].round };
};

/**
 * The user granted more rounds: the budget grows past the last round, and earlier rounds no longer count for
 * "no progress" and "cycle".
 * @param {History} history
 * @param {number} [extra]
 * @returns {History}
 */
export const extendBudget = (history, extra = EXTRA_ROUNDS) => {
	const lastRound = history.rounds.at(-1)?.round ?? 0;
	return { ...history, budget: Math.max(history.budget, lastRound) + extra, compareFrom: lastRound };
};
