import { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, mock } from "node:test";

/** Exercise the real child process and pipes without a shell or an installed CLI.
 * Windows CreateProcess does not run shebang scripts. Redirect only the
 * fixture's executable, before the native spawn, preserving cwd and stdio. */
export function installAgyFixture(bin: string, script: string) {
	const windows = process.platform === "win32";
	const executable = join(bin, windows ? "agy.exe" : "agy");
	writeFileSync(
		executable,
		windows ? "" : `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
		{ mode: 0o700 },
	);
	const oldPath = process.env.PATH;
	const oldBinary = process.env.LH_AGY_BINARY;
	delete process.env.LH_AGY_BINARY;
	process.env.PATH = [bin, oldPath].join(delimiter);
	const prototype = ChildProcess.prototype as ChildProcess & {
		spawn(options: { file: string; args: string[] }): number;
	};
	const spawn = prototype.spawn;
	const patch = mock.method(prototype, "spawn", function (this: ChildProcess, options: Parameters<typeof spawn>[0]) {
		if (options.file === executable) {
			options.file = process.execPath;
			options.args = [process.execPath, script, ...options.args.slice(1)];
		}
		return spawn.call(this, options);
	});
	after(() => {
		patch.mock.restore();
		if (oldBinary !== undefined) process.env.LH_AGY_BINARY = oldBinary;
		if (oldPath === undefined) delete process.env.PATH;
		else process.env.PATH = oldPath;
	});
}
