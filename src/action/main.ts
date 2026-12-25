import { runUpload } from './upload.ts';

// Entry point run by action.yml. Errors are reported by runUpload; the exit code is 1
// only when the upload failed and `fail-on-error` is `true`.
const outcome = await runUpload({ env: process.env, fetch: globalThis.fetch, log: (line) => console.log(line) });
process.exitCode = outcome.exitCode;
