app [plan] { pf: platform ".out/platform/main.roc", roc: "0.1.0" }

import pf.Build

plan = [
	Build.target(
		{ name: "//hello", group: "hello", outputs: ["log"] },
		Build.task("//hello:log", "hello", Capture({ toolchain: "node.lock", argv: ["/usr/local/bin/node", "-e", "console.log('hello from six')"], env: [], inputs: [], output: "log" })),
	),
]
