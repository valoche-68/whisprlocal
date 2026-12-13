#!/usr/bin/env node
const { operations } = require("./operations.cjs");
const { invoke } = require("./bridgeClient.cjs");
async function main(args = process.argv.slice(2)) {
  if (args[0] === "--mcp" || args[0] === "mcp") return require("./mcp.cjs").serve();
  if (args[0] === "--cli") args.shift();
  if (args[0] === "profile" && args[1] === "migrate") {
    if (!args[2])
      throw new Error("Usage: whisprlocal --cli profile migrate <source-profile> [target-profile]");
    const path = require("node:path"),
      os = require("node:os");
    const target =
      args[3] ||
      path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "whisprlocal");
    console.log(
      JSON.stringify(
        await require("./profileMigration.cjs").migrate({ source: args[2], target }),
        null,
        2
      )
    );
    return;
  }

  if (!args.length || args.includes("--help")) {
    console.log(
      "WhisprLocal — local API client (application must be open)\nUsage: whisprlocal --cli <group> <operation> [id] [--key value] [--json '{...}']\n       whisprlocal --mcp\n\nOperations:\n" +
        operations.map((o) => "  " + o.name.replaceAll("_", " ")).join("\n")
    );
    return;
  }
  // The documented commands can share a prefix, as in "history delete audio".
  let operation;
  let consumed = 0;
  let prefix = "";
  for (const [index, word] of args.entries()) {
    prefix = prefix ? prefix + "_" + word : word;
    const match = operations.find(({ name }) => name === prefix);
    if (match) {
      operation = match;
      consumed = index + 1;
    }
    if (!operations.some(({ name }) => name.startsWith(prefix + "_"))) break;
  }
  if (!operation) throw new Error("Unknown operation");

  const { name, inputSchema } = operation;
  const positionalKey = name === "transcribe_file" ? "path" : "id";
  const values = Object.create(null);
  const setArgument = (key, value) => {
    if (key === positionalKey && Object.hasOwn(values, key)) {
      throw new Error(`Duplicate argument: ${key}`);
    }
    values[key] = value;
  };
  args = args.slice(consumed);
  while (args.length) {
    const flag = args.shift();
    if (flag === "--json") {
      const parsed = JSON.parse(args.shift());
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("--json must contain an object");
      }
      for (const [key, value] of Object.entries(parsed)) setArgument(key, value);
      continue;
    }
    if (!flag.startsWith("--")) {
      const prop = inputSchema.properties[positionalKey];
      if (!prop) throw new Error("Unexpected positional argument");
      setArgument(positionalKey, prop.type === "integer" ? Number(flag) : flag);
      continue;
    }
    const key = flag.slice(2).replaceAll("-", "_");
    const raw = args.shift();
    if (raw === undefined) throw new Error(`Missing value for ${flag}`);
    const prop = inputSchema.properties[key];
    setArgument(
      key,
      prop?.type === "integer" ? Number(raw) : prop?.type === "array" ? JSON.parse(raw) : raw
    );
  }
  console.log(JSON.stringify(await invoke(name, values), null, 2));
}
if (require.main === module)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
module.exports = { main };
