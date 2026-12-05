import { loadFrame } from "@/frames";

type TokPageProps = { params: Promise<{ frame: string }> };

// Token-aware scaffolds: must pass exactly like the raw ones.
const TokPage = async ({ params }: TokPageProps) => {
	const { frame } = await params;
	const Frame = await loadFrame("tok", frame);
	return Frame ? <Frame /> : <p>Unknown frame</p>;
};

export default TokPage;
