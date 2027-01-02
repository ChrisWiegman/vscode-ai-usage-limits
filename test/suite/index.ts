import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import Mocha from "mocha";

export async function run(): Promise<void> {
	// Keep tests that miss a stub away from the real sign-ins and cache files.
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-usage-limits-test-"));

	process.env.HOME = process.env.USERPROFILE = home;
	delete process.env.CLAUDE_CONFIG_DIR;
	delete process.env.CODEX_HOME;

	const mocha = new Mocha({ ui: "tdd", color: true, timeout: 10_000 });

	const testsRoot = path.resolve(__dirname, ".");
	const files = fs.readdirSync(testsRoot).filter((f) => f.endsWith(".test.js"));
	files.forEach((f) => mocha.addFile(path.resolve(testsRoot, f)));

	return new Promise<void>((resolve, reject) => {
		mocha.run((failures) => {
			fs.rmSync(home, { recursive: true, force: true });

			if (failures > 0) {
				reject(new Error(`${failures} test(s) failed.`));
			} else {
				resolve();
			}
		});
	});
}
