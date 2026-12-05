import { loadFrame, readLists, readObjects } from "@/frames";

type Mutation = { id: string; frame: string; css?: string; removeId?: string };

type MutationPageProps = {
	params: Promise<{ frame: string }>;
	searchParams: Promise<{ m?: string; partial?: string; noids?: string; css?: string }>;
};

// Renders a reference frame with exactly one seeded defect, for calibrating the checker.
const MutationPage = async ({ params, searchParams }: MutationPageProps) => {
	const { frame } = await params;
	const { m, partial, noids, css } = await searchParams;
	const Frame = await loadFrame("golden", frame);
	const mutation = readLists<Mutation>("mutations.json").find((item) => item.id === m);
	if (!Frame) return <p>Unknown frame</p>;
	// partial=1 keeps ids only on required nodes, like an agent that maps the minimum.
	const layoutIds = readObjects<string[]>("layout-ids.json");
	const removeIds = [...(mutation?.removeId ? [mutation.removeId] : []), ...(partial ? (layoutIds[frame] ?? []) : [])];
	// Mutation rules are copied to inline styles first, so removing an id does not silently undo the defect.
	const inlineMutation = `[...document.querySelectorAll("style[data-mutation]")].forEach((tag) => [...tag.sheet.cssRules].forEach((rule) => document.querySelectorAll(rule.selectorText).forEach((el) => { for (const prop of rule.style) el.style.setProperty(prop, rule.style.getPropertyValue(prop), "important"); })));`;
	// noids=1 turns the page into an existing page without any ids, for measuring "map": the id each element had
	// stays in data-truth-id, which the CLI never reads.
	const stripAll = `${inlineMutation}document.querySelectorAll("[data-figma-id]").forEach((el) => { el.setAttribute("data-truth-id", el.getAttribute("data-figma-id")); el.removeAttribute("data-figma-id"); });`;
	const removeScript = noids
		? stripAll
		: removeIds.length
			? `${inlineMutation}${JSON.stringify(removeIds)}.forEach((id) => document.querySelectorAll('[data-figma-id="' + id + '"]').forEach((el) => el.removeAttribute("data-figma-id")));`
			: "";
	return (
		<>
			{mutation?.css && <style data-mutation="">{mutation.css}</style>}
			{/* css=<rules>: an extra defect given in the URL (the mapping eval moves whole sections with it). */}
			{css && <style data-mutation="">{css}</style>}
			<Frame />
			{removeScript && <script dangerouslySetInnerHTML={{ __html: removeScript }} />}
		</>
	);
};

export default MutationPage;
