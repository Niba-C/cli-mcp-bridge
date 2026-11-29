#!/usr/bin/env node
import { unlinkSync } from "node:fs";
import { prepareNativeDeleteCommand } from "../src/backend/native-delete.ts";

const workspace = process.env.ZB_OPENCODE_DELETE_ROOT;
const [flag, command, ...rest] = process.argv.slice(2);
const deletion = flag === "-c" && rest.length === 0 && workspace !== undefined && process.cwd() === workspace
  ? prepareNativeDeleteCommand({ command }, workspace, "bash") : null;

if (deletion === null) {
  process.stderr.write("This OpenCode edit worker accepts only a single workspace text file deletion.\n");
  process.exitCode = 2;
} else {
  try {
    unlinkSync(deletion.filePath);
  } catch {
    process.stderr.write("Could not delete the workspace file.\n");
    process.exitCode = 1;
  }
}
