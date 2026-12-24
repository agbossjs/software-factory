// Two small scripts the OS sandbox writes into a run's private directory (outside the sandbox's
// view, or mounted read-only) and runs with the host's node. Plain CommonJS, node: modules only.

/**
 * Linux, inside bwrap (its own network namespace, nothing but loopback): listens on
 * 127.0.0.1:<port> and carries each connection to the model proxy's Unix socket, then runs the
 * CLI and exits with its code. `node forwarder.cjs <port> <socket> -- <command> <args…>`.
 */
export const FORWARDER_SCRIPT = String.raw`"use strict";
const net = require("node:net");
const { spawn } = require("node:child_process");
const [port, socketPath, separator, command, ...args] = process.argv.slice(2);
if (separator !== "--" || command === undefined) { process.stderr.write("forwarder: bad arguments\n"); process.exit(2); }
const server = net.createServer((client) => {
  const upstream = net.connect(socketPath);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.pipe(upstream);
  upstream.pipe(client);
});
server.on("error", (error) => { process.stderr.write("forwarder: " + error.message + "\n"); process.exit(2); });
server.listen(Number(port), "127.0.0.1", () => {
  const child = spawn(command, args, { stdio: "inherit" });
  child.on("error", (error) => { process.stderr.write("forwarder: " + error.message + "\n"); process.exit(127); });
  child.on("exit", (code, signal) => process.exit(code ?? (signal === null ? 1 : 128)));
});
`;

/**
 * macOS, outside the sandbox: the leader of the run's process group. It runs
 * `sandbox-exec … <command>` and, should the factory die (its parent changes), kills its whole
 * group — the sandboxed tree with it (the sandbox refuses setsid and setpgid). It exits with the
 * child's code. `node supervisor.cjs -- <command> <args…>`.
 */
export const SUPERVISOR_SCRIPT = String.raw`"use strict";
const { spawn } = require("node:child_process");
const [separator, command, ...args] = process.argv.slice(2);
if (separator !== "--" || command === undefined) { process.stderr.write("supervisor: bad arguments\n"); process.exit(2); }
const parent = process.ppid;
const child = spawn(command, args, { stdio: "inherit" });
const watch = setInterval(() => {
  if (process.ppid !== parent) { try { process.kill(0, "SIGKILL"); } catch {} process.exit(137); }
}, 250);
child.on("error", (error) => { clearInterval(watch); process.stderr.write("supervisor: " + error.message + "\n"); process.exit(127); });
child.on("exit", (code, signal) => { clearInterval(watch); process.exit(code ?? (signal === null ? 1 : 128)); });
`;
