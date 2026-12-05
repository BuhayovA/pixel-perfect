import { loadFrame } from "@/frames";

type GoldenPageProps = { params: Promise<{ frame: string }> };

// The reference implementation of a frame: it must pass the check with zero findings.
const GoldenPage = async ({ params }: GoldenPageProps) => {
	const { frame } = await params;
	const Frame = await loadFrame("golden", frame);
	return Frame ? <Frame /> : <p>Unknown frame</p>;
};

export default GoldenPage;
