/**
 * A port of its own for a broker under test. One that is found free and let go may be taken by another process before the broker opens it:
 * with the whole suite at work it was, 2 times of 70. Here the system gives it one as it opens, whatever its configuration says.
 */
import { readFileSync, writeFileSync } from "node:fs";

/** `config`: the path of its configuration; what this needs is left beside it. `port` is known once the broker says that it is ready. */
export function ownPort(config: string): { readonly args: readonly string[]; port(): number } {
	const [preload, told] = [`${config}.port.cjs`, `${config}.port`];
	writeFileSync(preload, `const { Server } = require("net"), { writeFileSync } = require("fs");
const listen = Server.prototype.listen;
Server.prototype.listen = function (port, host, ready) {
  if (typeof port !== "number") return listen.apply(this, arguments);
  return listen.call(this, 0, host, () => { writeFileSync(${JSON.stringify(told)}, String(this.address().port)); ready(); });
};
`);
	return { args: ["--require", preload], port: () => Number(readFileSync(told, "utf8")) };
}
