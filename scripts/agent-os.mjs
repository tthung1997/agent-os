import { AgentOSStore } from "../src/store.mjs";

const command = process.argv[2] ?? "state";
const store = new AgentOSStore();

try {
  if (command === "state") {
    process.stdout.write(`${JSON.stringify(store.getSnapshot({ auditLimit: 100 }), null, 2)}\n`);
  } else if (command === "plan") {
    process.stdout.write(`${JSON.stringify(store.planDispatch(), null, 2)}\n`);
  } else if (command === "health") {
    process.stdout.write(`${JSON.stringify(store.health(), null, 2)}\n`);
  } else {
    process.stderr.write("Usage: node scripts/agent-os.mjs [state|plan|health]\n");
    process.exitCode = 2;
  }
} finally {
  store.close();
}
