import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const GIT_DIR_NAME = ".pi-checkpoints.git";

const DEFAULT_EXCLUDES = [
	".pi-checkpoints.git",
	"node_modules",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".cache",
	"dist",
	"build",
	".next",
	".turbo",
	".parcel-cache",
	"target",
	"*.log",
	"*.pyc",
];

function gitDirFor(cwd) {
	return path.join(cwd, GIT_DIR_NAME);
}

function git(cwd, args, opts = {}) {
	const gitDir = gitDirFor(cwd);
	const res = spawnSync(
		"git",
		[`--git-dir=${gitDir}`, `--work-tree=${cwd}`, ...args],
		{ cwd, encoding: "utf8", ...opts },
	);
	if (res.status !== 0 && !opts.allowFailure) {
		throw new Error(
			`git ${args.join(" ")} failed (${res.status}): ${res.stderr?.trim() ?? ""}`,
		);
	}
	return res;
}

function ensureRepo(cwd) {
	const gitDir = gitDirFor(cwd);
	if (fs.existsSync(path.join(gitDir, "HEAD"))) return false;
	fs.mkdirSync(gitDir, { recursive: true });
	spawnSync("git", [`--git-dir=${gitDir}`, "init", "-q"], { cwd });
	git(cwd, ["config", "user.email", "pi-checkpoint@local"]);
	git(cwd, ["config", "user.name", "pi checkpoint"]);
	git(cwd, ["config", "commit.gpgsign", "false"]);
	const excludePath = path.join(gitDir, "info", "exclude");
	fs.mkdirSync(path.dirname(excludePath), { recursive: true });
	fs.writeFileSync(excludePath, DEFAULT_EXCLUDES.join("\n") + "\n");
	return true;
}

function shortPrompt(text, max = 120) {
	const collapsed = text.replace(/\s+/g, " ").trim();
	return collapsed.length > max ? collapsed.slice(0, max - 1) + "…" : collapsed;
}

async function takeCheckpoint(cwd, label, body = "") {
	ensureRepo(cwd);
	git(cwd, ["add", "-A"], { allowFailure: true });
	const summary = shortPrompt(label) || "(no label)";
	const message = body ? `${summary}\n\n${body}` : summary;
	git(cwd, ["commit", "--allow-empty", "-q", "-m", message], {
		allowFailure: true,
	});
}

export default function (pi) {
	pi.on("before_agent_start", async (event, ctx) => {
		try {
			const prompt = event.prompt ?? "";
			await takeCheckpoint(ctx.cwd, `pi: ${prompt}`, `full prompt:\n${prompt}`);
		} catch (err) {
			console.error(`[checkpoint] ${err.message}`);
		}
	});

	pi.registerCommand("checkpoint-now", {
		description:
			"Manually save the current working tree as a checkpoint. Usage: /checkpoint-now [message]",
		handler: async (args, ctx) => {
			const label = args.trim() || "manual snapshot";
			try {
				await takeCheckpoint(ctx.cwd, `manual: ${label}`);
				ctx.ui.notify(`Saved checkpoint: ${label}`, "info");
			} catch (err) {
				ctx.ui.notify(`checkpoint-now failed: ${err.message}`, "error");
			}
		},
	});

	pi.registerCommand("checkpoints", {
		description: "List pi checkpoints (recent first). Marks the one matching the current working tree.",
		handler: async (args, ctx) => {
			const limit = Math.max(1, Math.min(parseInt(args.trim()) || 30, 200));
			try {
				ensureRepo(ctx.cwd);
				git(ctx.cwd, ["add", "-A"], { allowFailure: true });
				const treeRes = git(ctx.cwd, ["write-tree"], { allowFailure: true });
				const currentTree = treeRes.stdout?.trim() ?? "";
				const logRes = git(
					ctx.cwd,
					["log", `--pretty=%h\t%T\t%s`, `-n${limit}`],
					{ allowFailure: true },
				);
				const raw = logRes.stdout?.trim();
				if (!raw) {
					ctx.ui.notify("(no checkpoints yet)", "info");
					return;
				}
				let matched = false;
				const lines = raw.split("\n").map((line) => {
					const [hash, tree, ...subjectParts] = line.split("\t");
					const subject = subjectParts.join("\t");
					if (tree === currentTree && !matched) {
						matched = true;
						return `${hash} ${subject}  ← current`;
					}
					return `${hash} ${subject}`;
				});
				if (!matched) {
					lines.unshift(
						"(working tree doesn't match any checkpoint — uncommitted changes exist)",
						"",
					);
				}
				ctx.ui.notify(lines.join("\n"), "info");
			} catch (err) {
				ctx.ui.notify(`checkpoints: ${err.message}`, "error");
			}
		},
	});

	pi.registerCommand("rollback", {
		description:
			"Rollback working tree to a checkpoint. Usage: /rollback <short-hash>",
		handler: async (args, ctx) => {
			const hash = args.trim();
			if (!hash) {
				ctx.ui.notify("usage: /rollback <short-hash>", "warning");
				return;
			}
			const ok = await ctx.ui.confirm(
				"Rollback?",
				`Restore working tree to checkpoint ${hash}? Current state will be auto-saved as a checkpoint first so you can return to it.`,
			);
			if (!ok) return;
			try {
				ensureRepo(ctx.cwd);
				await takeCheckpoint(ctx.cwd, `pre-rollback (was about to restore ${hash})`);
				git(ctx.cwd, ["checkout", hash, "--", "."]);
				ctx.ui.notify(
					`Rolled back to ${hash}. Pre-rollback state saved as the previous checkpoint — /checkpoints to see it.`,
					"info",
				);
			} catch (err) {
				ctx.ui.notify(`rollback failed: ${err.message}`, "error");
			}
		},
	});

	pi.registerCommand("checkpoint-prune", {
		description:
			"Remove checkpoints by hash prefix(es) OR subject regex (rewrites sidecar history). Usage: /checkpoint-prune [hash...|pattern]  (default: ^pre-rollback)",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const isHexPrefix = (s) => /^[0-9a-f]{4,40}$/i.test(s);
			const mode =
				tokens.length === 0
					? "regex"
					: tokens.every(isHexPrefix)
					? "hash"
					: "regex";

			let matcher;
			let label;
			if (mode === "hash") {
				const lowered = tokens.map((t) => t.toLowerCase());
				matcher = (c) => lowered.some((t) => c.hash.toLowerCase().startsWith(t));
				label = `hash ∈ {${tokens.join(", ")}}`;
			} else {
				const pattern = tokens.length === 0 ? "^pre-rollback" : tokens.join(" ");
				let regex;
				try {
					regex = new RegExp(pattern);
				} catch (err) {
					ctx.ui.notify(`Invalid regex: ${err.message}`, "error");
					return;
				}
				matcher = (c) => regex.test(c.subject);
				label = `/${pattern}/`;
			}

			try {
				ensureRepo(ctx.cwd);
				const logRes = git(
					ctx.cwd,
					["log", "--reverse", "--pretty=%H\t%T\t%s"],
					{ allowFailure: true },
				);
				const raw = logRes.stdout?.trim();
				if (!raw) {
					ctx.ui.notify("(no checkpoints)", "info");
					return;
				}
				const commits = raw.split("\n").map((line) => {
					const [hash, tree, ...rest] = line.split("\t");
					return { hash, tree, subject: rest.join("\t") };
				});
				const toDrop = commits.filter(matcher);
				if (toDrop.length === 0) {
					ctx.ui.notify(`No checkpoints match ${label}`, "info");
					return;
				}
				const preview = toDrop
					.slice(0, 10)
					.map((c) => `  ${c.hash.slice(0, 7)} ${c.subject}`)
					.join("\n");
				const more = toDrop.length > 10 ? `\n  …and ${toDrop.length - 10} more` : "";
				const ok = await ctx.ui.confirm(
					`Prune ${toDrop.length} checkpoints?`,
					`Will rewrite sidecar history. Dropping:\n${preview}${more}`,
				);
				if (!ok) return;

				let parent = null;
				let kept = 0;
				for (const c of commits) {
					if (matcher(c)) continue;
					const msgRes = git(ctx.cwd, ["log", "-1", "--format=%B", c.hash]);
					const fullMsg = msgRes.stdout.replace(/\n+$/, "");
					const ctArgs = ["commit-tree", c.tree, "-m", fullMsg];
					if (parent) ctArgs.push("-p", parent);
					const res = git(ctx.cwd, ctArgs);
					parent = res.stdout.trim();
					kept++;
				}
				if (parent) {
					git(ctx.cwd, ["update-ref", "HEAD", parent]);
				} else {
					git(ctx.cwd, ["update-ref", "-d", "HEAD"], { allowFailure: true });
				}
				git(ctx.cwd, ["reflog", "expire", "--expire=now", "--all"], {
					allowFailure: true,
				});
				git(ctx.cwd, ["gc", "--prune=now", "--quiet"], { allowFailure: true });
				ctx.ui.notify(
					`Pruned ${toDrop.length}, kept ${kept}. Run /checkpoints to verify.`,
					"info",
				);
			} catch (err) {
				ctx.ui.notify(`prune failed: ${err.message}`, "error");
			}
		},
	});

	pi.registerCommand("checkpoint-diff", {
		description:
			"Show diff between two checkpoints. Usage: /checkpoint-diff <hash1> [hash2]",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length < 1) {
				ctx.ui.notify(
					"usage: /checkpoint-diff <hash1> [hash2]",
					"warning",
				);
				return;
			}
			const range =
				parts.length === 1 ? [`${parts[0]}~1`, parts[0]] : parts.slice(0, 2);
			try {
				ensureRepo(ctx.cwd);
				const res = git(ctx.cwd, ["diff", "--stat", ...range], {
					allowFailure: true,
				});
				ctx.ui.notify(res.stdout?.trim() || "(no diff)", "info");
			} catch (err) {
				ctx.ui.notify(`diff failed: ${err.message}`, "error");
			}
		},
	});
}
