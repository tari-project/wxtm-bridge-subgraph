import { createRequire } from "node:module";
import Codegen from "@graphprotocol/graph-cli/dist/commands/codegen.js";
import Build from "@graphprotocol/graph-cli/dist/commands/build.js";
import Deploy from "@graphprotocol/graph-cli/dist/commands/deploy.js";

const require = createRequire(import.meta.resolve("@graphprotocol/graph-cli"));
const { Parser } = require("@oclif/core");
const [command, ...args] = process.argv.slice(2);
const Command = { codegen: Codegen, build: Build, deploy: Deploy }[command];
if (!Command) throw new Error("Unsupported Graph command fixture");
const parsed = await Parser.parse(args, { args: Command.args, flags: Command.flags });
console.log(parsed.args["subgraph-manifest"]);
