import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const open = fs.openSync;
fs.openSync = (path, flags, mode) => {
  const fd = open(path, flags, mode);
  if (typeof path === "string" && path.endsWith(".sb.exit") && typeof flags === "number" &&
    (flags & fs.constants.O_WRONLY) === 0 && fs.fstatSync(fd).size > 0) {
    process.kill(process.pid, "SIGKILL");
  }
  return fd;
};
syncBuiltinESMExports();
