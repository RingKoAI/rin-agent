import { parseAppArgs, type AppArgs } from "./src/args.ts";
import {
  executeAppCommand,
  type AppIo,
  type ExecuteCommandOptions,
} from "./src/commands.ts";

const DEFAULT_IO: AppIo = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

export async function runApp(
  argv: readonly string[],
  io: AppIo = DEFAULT_IO,
  options: ExecuteCommandOptions = {},
): Promise<number> {
  let parsed: AppArgs;
  try {
    parsed = parseAppArgs(argv);
  } catch (error) {
    io.err(error instanceof Error ? error.message : "Invalid arguments.");
    return 2;
  }
  return executeAppCommand(parsed, io, options);
}

if (import.meta.main) {
  runApp(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
