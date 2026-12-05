import Link from "next/link";
import type { FC } from "react";
import { listFrames } from "@/frames";

const Home: FC = () => (
	<main className="flex flex-col gap-2 p-8 font-body">
		{listFrames().flatMap((frame) => [`/golden/${frame}`, `/tok/${frame}`, `/mut/${frame}`]).map((route) => (
			<Link key={route} href={route} className="text-primary underline">
				{route}
			</Link>
		))}
	</main>
);

export default Home;
