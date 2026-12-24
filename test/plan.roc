app [plan] { pf: platform ".out/platform/main.roc", roc: "0.1.0" }

import pf.Build
import pf.Ci
import pf.Plan

hello = Build.target(
	{ name: "//hello", group: "hello", outputs: ["log"] },
	Build.task("//hello:log", "hello", Capture({ toolchain: "node.lock", argv: ["/usr/local/bin/node", "-e", "console.log('hello from six')"], env: [], inputs: [], output: "log" })),
)

plan : Plan
plan = {
	outputs: [hello],
	workflows: [Ci.workflow("ci", { on: [Push("main"), PullRequest], jobs: [Ci.job("hello", [hello])] })],
}
