import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { activityMonitor } from "./activity.ts";
import type { ExtractedContent } from "./extract.ts";
import type { SearchOptions, SearchResponse } from "./perplexity.ts";

const execFileAsync = promisify(execFile);
const SEARCH_TIMEOUT_MS = 180_000;
const MAX_CONTENT_CHARS = 4000;
const MAX_STDOUT_BYTES = 20 * 1024 * 1024;

interface KetchResult {
	title?: string;
	url?: string;
	description?: string;
	content?: string;
}

interface KetchSearchOptions extends SearchOptions {
	includeContent?: boolean;
}

let cachedBinary: string | null | undefined;

// Resolve the ketch binary: $KETCH_BIN, then PATH, then ~/.local/bin/ketch
// (cron environments often lack ~/.local/bin on PATH).
function getKetchBinary(): string | null {
	if (cachedBinary !== undefined) return cachedBinary;
	const candidates = [
		process.env.KETCH_BIN,
		"ketch",
		join(homedir(), ".local", "bin", "ketch"),
	];
	for (const candidate of candidates) {
		if (!candidate) continue;
		if (candidate !== "ketch" && !existsSync(candidate)) continue;
		try {
			execFileSync(candidate, ["--version"], { stdio: "ignore" });
			cachedBinary = candidate;
			return cachedBinary;
		} catch {
			// try next candidate
		}
	}
	cachedBinary = null;
	return cachedBinary;
}

export function isKetchAvailable(): boolean {
	return getKetchBinary() !== null;
}

function normalizeCount(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 5;
	return Math.max(1, Math.min(Math.floor(value), 20));
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function mapResults(results: KetchResult[], numResults: number): SearchResponse["results"] {
	const mapped: SearchResponse["results"] = [];
	for (const result of results) {
		if (mapped.length >= numResults) break;
		const title = typeof result.title === "string" ? result.title.trim() : "";
		const url = typeof result.url === "string" ? result.url.trim() : "";
		if (!title || !url) continue;
		const description = typeof result.description === "string" ? result.description.trim() : "";
		const content = typeof result.content === "string" ? result.content.trim() : "";
		mapped.push({
			title,
			url,
			snippet: description || content.slice(0, 300),
		});
	}
	return mapped;
}

// With --scrape, ketch replaces each result's `content` with extracted page
// markdown; surface it as inline content so the model gets evidence without
// follow-up fetches (mirrors exa's content-in-response behavior).
function mapInlineContent(results: KetchResult[], numResults: number): ExtractedContent[] {
	const mapped: ExtractedContent[] = [];
	for (const result of results) {
		if (mapped.length >= numResults) break;
		const url = typeof result.url === "string" ? result.url.trim() : "";
		const content = typeof result.content === "string" ? result.content.trim() : "";
		if (!url || !content) continue;
		mapped.push({
			url,
			title: typeof result.title === "string" ? result.title.trim() : url,
			content,
			error: null,
		});
	}
	return mapped;
}

export async function searchWithKetch(query: string, options: KetchSearchOptions = {}): Promise<SearchResponse> {
	const binary = getKetchBinary();
	if (!binary) {
		throw new Error(
			"ketch binary not found. Install it (https://github.com/1broseidon/ketch) " +
			"and ensure it is on PATH, in ~/.local/bin, or set KETCH_BIN.",
		);
	}

	const numResults = normalizeCount(options.numResults);
	const args = [
		"search",
		query,
		"--json",
		"--scrape",
		"--limit",
		String(numResults),
		"--max-chars",
		String(MAX_CONTENT_CHARS),
	];

	const activityId = activityMonitor.logStart({ type: "api", query });
	try {
		const { stdout } = await execFileAsync(binary, args, {
			timeout: SEARCH_TIMEOUT_MS,
			maxBuffer: MAX_STDOUT_BYTES,
			signal: options.signal,
		});

		let parsed: unknown;
		try {
			parsed = JSON.parse(stdout);
		} catch {
			throw new Error(`ketch returned unparseable JSON: ${stdout.slice(0, 200)}`);
		}
		if (!Array.isArray(parsed)) {
			throw new Error(`ketch returned unexpected JSON shape: ${stdout.slice(0, 200)}`);
		}

		const results = parsed as KetchResult[];
		const response: SearchResponse = {
			answer: "",
			results: mapResults(results, numResults),
		};
		const inlineContent = mapInlineContent(results, numResults);
		if (inlineContent.length > 0) response.inlineContent = inlineContent;

		activityMonitor.logComplete(activityId, 200);
		return response;
	} catch (err) {
		// execFile errors carry ketch's stderr (e.g. "[upstream] searxng
		// returned status 403"); fold it into the message.
		const stderr = (err as { stderr?: string }).stderr?.trim();
		const message = stderr ? `${errorMessage(err)}: ${stderr.slice(0, 300)}` : errorMessage(err);
		if (message.toLowerCase().includes("abort")) {
			activityMonitor.logComplete(activityId, 0);
			throw err;
		}
		activityMonitor.logError(activityId, message);
		throw stderr ? new Error(`ketch search failed: ${message}`) : err;
	}
}
