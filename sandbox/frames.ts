import fs from "node:fs";
import path from "node:path";
import type { FC } from "react";

/**
 * The component of a frame: components/<set>/<frame>.tsx exports exactly one component.
 * A frame whose file is not in this checkout does not resolve, so extra frames can live next to the public one.
 */
export const loadFrame = async (set: "golden" | "tok", frame: string): Promise<FC | null> => {
	if (!/^[a-z0-9-]+$/.test(frame)) return null;
	const first = (mod: Record<string, unknown>) => (Object.values(mod).find((value) => typeof value === "function") as FC | undefined) ?? null;
	try {
		return first(set === "golden" ? await import(`@/components/golden/${frame}.tsx`) : await import(`@/components/tok/${frame}.tsx`));
	} catch {
		// Not a public frame: private-frames/ is git-ignored and holds reference pages of designs that are not public.
	}
	try {
		return first(set === "golden" ? await import(`@/private-frames/golden/${frame}.tsx`) : await import(`@/private-frames/tok/${frame}.tsx`));
	} catch {
		return null;
	}
};

/** Frames that have a reference implementation in this checkout. */
export const listFrames = (): string[] =>
	["components", "private-frames"]
		.map((folder) => path.join(process.cwd(), folder, "golden"))
		.filter((folder) => fs.existsSync(folder))
		.flatMap((folder) => fs.readdirSync(folder))
		.filter((file) => file.endsWith(".tsx"))
		.map((file) => file.replace(/\.tsx$/, ""))
		.sort();

/** A JSON list from the sandbox root plus its optional ".private" twin (seeded defects of frames that are not public). */
export const readLists = <T,>(name: string): T[] =>
	[name, name.replace(/\.json$/, ".private.json")].flatMap((file) => {
		const full = path.join(process.cwd(), file);
		return fs.existsSync(full) ? (JSON.parse(fs.readFileSync(full, "utf8")) as T[]) : [];
	});

/** The same for a JSON object: keys of the private file are added. */
export const readObjects = <T,>(name: string): Record<string, T> =>
	Object.assign(
		{},
		...[name, name.replace(/\.json$/, ".private.json")].map((file) => {
			const full = path.join(process.cwd(), file);
			return fs.existsSync(full) ? (JSON.parse(fs.readFileSync(full, "utf8")) as Record<string, T>) : {};
		}),
	);
