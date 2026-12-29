// reax's own failure codes, added to core's table (core errors.ts explains the mechanism).
import { defineFailureModes } from "@re4exa/core/errors";

declare module "@re4exa/core/errors" {
  interface AppFailureCodes {
    target_too_large: true;
    operation_unknown: true;
    io_failed: true;
    result_too_large: true;
    sandbox_unavailable: true;
    engine_unavailable: true;
    engine_install_failed: true;
    engine_failed: true;
    rea_failed: true;
    engine_timeout: true;
    engine_cancelled: true;
    engine_output_invalid: true;
    pm_not_indexed: true;
    pm_busy: true;
    pm_target_changed: true;
    daemon_running: true;
    daemon_not_running: true;
    daemon_unauthorized: true;
    daemon_bind_refused: true;
    daemon_home_unsafe: true;
    daemon_protocol_mismatch: true;
    daemon_busy: true;
    job_queue_full: true;
    job_not_found: true;
    job_cancelled: true;
    job_timeout: true;
    job_failed: true;
    home_unset: true;
    config_malformed: true;
    config_conflict: true;
    config_changed: true;
    setup_io_failed: true;
  }
}

export const REAX_FAILURE_MODES = defineFailureModes({
  target_too_large: {
    retryable: false,
    message: "The target is larger than this operation reads",
    fix: "Use an operation that pages through the file, or raise the limit in configuration",
  },
  io_failed: {
    retryable: false,
    message: "The system refused a file operation that reax needed (detail.errno, detail.call, detail.path)",
    fix: "For EACCES, EPERM, SQLITE_CANTOPEN or SQLITE_READONLY, check the permissions of the path in detail and of the folders above it. On a Mac, files in Documents, Desktop, Downloads or on another disk can also need the terminal to be allowed in System Settings, Privacy & Security, Files and Folders; or copy the file to another folder. Any other detail.errno names its own reason",
  },
  result_too_large: {
    retryable: false,
    message: "The result is larger than the response budget, and shortening its page (if it has one) is not enough",
    fix: "Ask for less, with the arguments this operation takes: a smaller limit (then offset for the next page) or length, or a filter (search, query, kind, defined or arch). They cannot shrink the part of a result that does not page. If that is what is too large, use another operation: read.bytes from the start of the file instead of inventory.model; inventory.overview, which names the high-entropy sections, instead of read.entropy; inventory.symbols, which pages, or read.address for one address instead of inventory.segments",
  },
  operation_unknown: {
    retryable: false,
    message: "There is no operation with this name",
    fix: "List the operations with `reax op --list`, or see docs/operations.md",
  },
  sandbox_unavailable: {
    retryable: false,
    message: "This work must run in a sandbox, and no sandbox can be enforced on this machine",
    fix: "Run it on macOS (sandbox-exec) or on Linux with Landlock ABI 4 or later (kernel 6.7+) and python3; nothing was started",
  },
  engine_unavailable: {
    retryable: false,
    message: "The engine this work needs is not installed, or its version is too old",
    fix: "Install it with the line in detail.remediation if there is one, or point reax at an installed one (for LLVM, REAX_LLVM_BIN; for rea, REAX_REA)",
  },
  rea_failed: {
    retryable: false,
    message: "The tool ran and answered that it could not do this",
    fix: "Read detail.why, the tool's own words (untrusted): it names a missing engine, a kind of file it does not read, or a wrong argument. For a missing decompiler run `reax engine install kuna` (Linux and Mac; it says what to do on Windows), for WebAssembly tools `reax engine install wabt`, for Android apps `reax engine install jadx` (code) and `reax engine install apktool` (texts, manifest). `reax engine list` says what each waiting tool needs. rea.tools with name shows the tool's arguments, and with query finds another one",
  },
  engine_install_failed: {
    retryable: true,
    message: "The engine was not installed",
    fix: "Read detail.why; nothing was changed. `reax engine install <name>` tries again",
  },
  engine_failed: {
    retryable: false,
    message: "The engine exited with an error",
    fix: "Read detail.stderr (the engine's own message, from the target: untrusted); the target may not be a format this engine reads",
  },
  engine_timeout: {
    retryable: true,
    message: "The engine did not finish before the deadline, and the run was stopped",
    fix: "Retry with a longer timeout, or a smaller target",
  },
  engine_cancelled: {
    retryable: true,
    message: "The engine run was cancelled by its caller",
    fix: "Start it again if the result is still wanted",
  },
  pm_not_indexed: {
    retryable: false,
    message: "This target has not been indexed in the program model",
    fix: "Run session.index on it first (a changed file has a new digest and needs indexing again)",
  },
  pm_busy: {
    retryable: true,
    message: "The program model is locked by another process's write, past the busy timeout",
    fix: "Retry when the other process's indexing has finished",
  },
  pm_target_changed: {
    retryable: true,
    message: "The target changed while it was being read; nothing was stored",
    fix: "Retry once the file has stopped changing",
  },
  engine_output_invalid: {
    retryable: false,
    message: "The engine's output could not be read as the expected format",
    fix: "Check the engine's version (detail.version); report the excerpt in detail.excerpt (untrusted) if it is a supported one",
  },
  daemon_running: {
    retryable: false,
    message: "A reax daemon is already running for this home",
    fix: "Use the running daemon (detail names its pid, instance and endpoint), or stop it with `reax daemon shutdown` first",
  },
  daemon_not_running: {
    retryable: true,
    message: "No reax daemon is answering for this home",
    fix: "Start one with `reax daemon start` (or `reax serve` in the foreground), then retry",
  },
  daemon_unauthorized: {
    retryable: false,
    message: "The connection did not authenticate with the daemon's current token",
    fix: "Read the token from <home>/run/daemon.token at each connection; it changes on every start",
  },
  daemon_bind_refused: {
    retryable: false,
    message: "The daemon binds only a Unix socket, a named pipe, 127.0.0.1 or ::1",
    fix: "Drop --host, or pass --host 127.0.0.1 or --host ::1",
  },
  daemon_home_unsafe: {
    retryable: false,
    message: "A daemon file or directory is not private to this user",
    fix: "Make the path in detail owned by you and closed to others (chmod 700 for directories, 600 for the token), or remove the file that is in the way",
  },
  daemon_protocol_mismatch: {
    retryable: false,
    message: "The client and the daemon speak different protocol versions",
    fix: "Use the reax CLI of the same version as the running daemon, or restart the daemon with this version",
  },
  daemon_busy: {
    retryable: true,
    message: "The daemon is serving as many connections as it allows",
    fix: "Retry in a moment, once another client has disconnected",
  },
  job_queue_full: {
    retryable: true,
    message: "The daemon's job queue is full (detail.scope says whether for this connection or for the daemon)",
    fix: "Retry once some of the queued jobs have finished, or cancel jobs this connection no longer needs",
  },
  job_not_found: {
    retryable: false,
    message: "There is no job with this id (it never existed, or it finished long enough ago to be forgotten)",
    fix: "List the current jobs with `reax daemon jobs`; read a job's result soon after it finishes",
  },
  job_cancelled: {
    retryable: false,
    message: "The job was cancelled before it finished (detail.reason: client, disconnect or shutdown)",
    fix: "Submit it again if the result is still wanted",
  },
  job_timeout: {
    retryable: false,
    message: "The job ran past its deadline (counted from its start) and was stopped",
    fix: "Raise timeoutMs, up to the maximum, or narrow the request",
  },
  job_failed: {
    retryable: false,
    message: "The job failed with an internal error",
    fix: "Read detail.excerpt; report it if it persists",
  },
  home_unset: {
    retryable: false,
    message: "Neither HOME nor (on Windows) USERPROFILE is set to an absolute path, so there is no home to configure",
    fix: "Set HOME (USERPROFILE on Windows) in the environment reax runs in; nothing was written",
  },
  config_malformed: {
    retryable: false,
    message: "The client's configuration file is not one setup can edit safely (detail.reason); it was left unchanged",
    fix: "Fix the file by hand (syntax, duplicate_key, number_precision, not_object, servers_not_object), or replace the link, directory or oversized file (symlink, not_file, too_large) with a plain file, then run setup again",
  },
  config_conflict: {
    retryable: false,
    message:
      "The configuration already holds something in reax's place that reax did not write (detail.reason); it was left unchanged",
    fix: "Remove or rename the existing reax entry (or the stray .reax-backup file) by hand if it is not wanted, then run setup again",
  },
  config_changed: {
    retryable: true,
    message: "The configuration file changed while setup was writing it; the other writer's bytes were kept",
    fix: "Run the command again once the other program (often the client itself) has stopped writing the file",
  },
  setup_io_failed: {
    retryable: false,
    message:
      "A file operation of setup or uninstall failed (detail.op on detail.target, detail.errno); detail.rolled_back says whether the configuration is as it was before",
    fix: "Make the reax home and the configuration's directory writable (or remove what is in the way at detail.target), then run the command again",
  },
});
