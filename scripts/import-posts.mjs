/**
 * Import Markdown posts from migration/posts into the EmDash `posts` collection.
 *
 * Uses EmDashClient (emdash/client), the same HTTP client as `emdash content`.
 * The CLI create command cannot set a historical publishedAt, so this script
 * calls the content API directly:
 *   - POST /_emdash/api/content/posts          (markdown in `content` is converted
 *                                               to Portable Text by the client)
 *   - POST /_emdash/api/content/posts/:id/publish  with publishedAt
 *   - POST /_emdash/api/media                  for images stored next to the posts
 *
 * Remote image URLs are left in the Markdown. Local images are uploaded and
 * the Markdown URL is replaced with the media library URL. Code fences are
 * not rewritten.
 *
 * Usage:
 *   node scripts/import-posts.mjs --dry-run
 *   node scripts/import-posts.mjs
 *   EMDASH_URL=http://localhost:4321 EMDASH_TOKEN=... node scripts/import-posts.mjs
 */

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { EmDashApiError, EmDashClient, markdownToPortableText, portableTextToMarkdown } from "emdash/client";

const COLLECTION = "posts";
const DATE_ONLY = /^(\d{4}-\d{2}-\d{2})$/;
const IMAGE =
	/!\[([^\]]*)\]\(\s*<?([^>\s)]+)>?(\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const MIME_BY_EXT = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".avif": "image/avif",
};

function printHelp() {
	console.log(`Usage: node scripts/import-posts.mjs [options]

Import migration/posts/*.md into EmDash. Existing slugs are skipped.

Options:
  --dry-run       Parse, check duplicates, and validate local images. Write nothing.
  --url <url>     EmDash origin (default: $EMDASH_URL or http://localhost:4321)
  --dir <dir>     Markdown directory (default: migration/posts)
  --only <slug>   Import one filename slug. Repeatable.
  -h, --help      Show this help

Authentication:
  $EMDASH_TOKEN   Bearer token. Required when --url is not localhost.
  localhost without a token uses the development bypass.
`);
}

function parseArgs(argv) {
	const options = {
		dryRun: false,
		selfTest: false,
		url: process.env.EMDASH_URL || "http://localhost:4321",
		dir: "migration/posts",
		only: new Set(),
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--dry-run") options.dryRun = true;
		else if (arg === "--self-test") options.selfTest = true;
		else if (arg === "--url") options.url = requireValue(argv, ++index, arg);
		else if (arg === "--dir") options.dir = requireValue(argv, ++index, arg);
		else if (arg === "--only") options.only.add(requireValue(argv, ++index, arg));
		else if (arg === "--help" || arg === "-h") {
			printHelp();
			process.exit(0);
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}
	return options;
}

function requireValue(argv, index, flag) {
	const value = argv[index];
	if (!value || value.startsWith("--")) {
		throw new Error(`${flag} requires a value`);
	}
	return value;
}

function unquote(value) {
	if (value.length >= 2) {
		const quote = value[0];
		if ((quote === '"' || quote === "'") && value.at(-1) === quote) {
			return value.slice(1, -1);
		}
	}
	return value;
}

export function parseFrontMatter(source) {
	const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
	if (!match) {
		throw new Error("Front matter block is missing");
	}
	const fields = {};
	for (const line of match[1].split(/\r?\n/)) {
		if (!line.trim()) continue;
		const separator = line.indexOf(":");
		if (separator === -1) continue;
		const key = line.slice(0, separator).trim();
		fields[key] = unquote(line.slice(separator + 1).trim());
	}
	return { fields, body: match[2] };
}

export function publishedAtFromFrontMatter(value) {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error("date is missing");
	}
	const date = value.trim();
	if (DATE_ONLY.test(date)) return `${date}T00:00:00.000Z`;
	const parsed = new Date(date);
	if (Number.isNaN(parsed.getTime())) {
		throw new Error(`date is not an ISO 8601 date: ${value}`);
	}
	return parsed.toISOString();
}

export function slugFromFilename(filename) {
	const base = path.basename(filename);
	if (!base.endsWith(".md") || base === ".md") {
		throw new Error(`Not a Markdown file: ${filename}`);
	}
	const slug = base.slice(0, -3);
	if (!slug || slug === "." || slug === ".." || slug.includes("/") || slug.includes("\\")) {
		throw new Error(`Cannot derive a slug from ${filename}`);
	}
	return slug;
}

function isDraft(value) {
	return value === true || value === "true";
}

function isRemoteImage(url) {
	return /^(https?:|data:|\/\/)/i.test(url);
}

const STANDALONE_IMAGE = /^!\[[^\]]*\]\(\s*<?[^>\s)]+>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)$/;

function isStandaloneImage(line) {
	return STANDALONE_IMAGE.test(line.trim());
}

/**
 * EmDash's Markdown converter keeps an image inside the preceding list item
 * unless a blank line separates them, and then stores the image syntax as
 * text. Standalone image lines are given their own block so they stay images.
 */
export function separateStandaloneImages(markdown) {
	const lines = markdown.split("\n");
	let inFence = null;
	const out = [];
	for (const line of lines) {
		const marker = fenceMarker(line);
		if (marker && !inFence) {
			inFence = marker;
			out.push(line);
			continue;
		}
		if (
			marker &&
			inFence &&
			marker.char === inFence.char &&
			marker.length >= inFence.length &&
			marker.info === ""
		) {
			inFence = null;
			out.push(line);
			continue;
		}
		if (!inFence && isStandaloneImage(line)) {
			if (out.length && out.at(-1).trim() !== "") out.push("");
			out.push(line);
			continue;
		}
		if (!inFence && line.trim() !== "" && out.length && isStandaloneImage(out.at(-1))) {
			out.push("");
		}
		out.push(line);
	}
	return out.join("\n");
}

function fenceMarker(line) {
	const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
	if (!match) return null;
	const marker = match[2];
	const rest = match[3];
	if (marker[0] === "`" && rest.includes("`")) return null;
	return { char: marker[0], length: marker.length, info: rest.trim() };
}

/**
 * Rewrite Markdown image destinations that sit outside fenced code blocks.
 * `replacer` receives the raw destination and returns the replacement, or
 * null to leave the image unchanged.
 */
export function rewriteImagesOutsideFences(markdown, replacer) {
	const lines = markdown.split("\n");
	let inFence = null;
	const prose = [];
	const chunks = [];

	function flushProse() {
		if (!prose.length) return;
		IMAGE.lastIndex = 0;
		chunks.push(prose.join("\n").replace(IMAGE, (full, alt, destination, title = "") => {
			const replacement = replacer(destination, alt);
			if (replacement == null) return full;
			return `![${alt}](${replacement}${title})`;
		}));
		prose.length = 0;
	}

	for (const line of lines) {
		const marker = fenceMarker(line);
		if (marker && !inFence) {
			flushProse();
			inFence = marker;
			chunks.push(line);
			continue;
		}
		if (marker && inFence && marker.char === inFence.char && marker.length >= inFence.length && marker.info === "") {
			inFence = null;
			chunks.push(line);
			continue;
		}
		if (inFence) chunks.push(line);
		else prose.push(line);
	}
	flushProse();
	return chunks.join("\n");
}

function resolveLocalImage(destination, fileDir, postsRoot) {
	let decoded;
	try {
		decoded = decodeURIComponent(destination);
	} catch {
		throw new Error(`Image path is not valid percent-encoding: ${destination}`);
	}
	if (path.isAbsolute(decoded)) {
		throw new Error(`Image path must be relative: ${destination}`);
	}
	const absolute = path.resolve(fileDir, decoded);
	const root = path.resolve(postsRoot);
	if (absolute !== root && !absolute.startsWith(root + path.sep)) {
		throw new Error(`Image path escapes the posts directory: ${destination}`);
	}
	return absolute;
}

export function preparePost(filename, source, postsRoot) {
	const slug = slugFromFilename(filename);
	const { fields, body: rawBody } = parseFrontMatter(source);
	const title = fields.title?.trim();
	if (!title) throw new Error("title is missing");
	const publishedAt = publishedAtFromFrontMatter(fields.date);
	const body = separateStandaloneImages(rawBody);
	const fileDir = path.dirname(path.resolve(postsRoot, filename));
	const localImages = [];
	rewriteImagesOutsideFences(body, (destination) => {
		if (isRemoteImage(destination)) return null;
		localImages.push(resolveLocalImage(destination, fileDir, postsRoot));
		return null;
	});
	return {
		slug,
		title,
		publishedAt,
		draft: isDraft(fields.draft),
		body,
		filename,
		localImages,
	};
}

function isLoopback(url) {
	const { hostname } = new URL(url);
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function createClient(url) {
	const token = process.env.EMDASH_TOKEN;
	if (token) return new EmDashClient({ baseUrl: url, token });
	if (!isLoopback(url)) {
		throw new Error("EMDASH_TOKEN is required when importing to a non-local EmDash");
	}
	return new EmDashClient({ baseUrl: url, devBypass: true });
}

async function existingSlugs(client) {
	const slugs = new Map();
	for await (const item of client.listAll(COLLECTION, { status: "all", limit: 100 })) {
		if (item.slug) slugs.set(item.slug, item.status);
	}
	return slugs;
}

async function uploadImage(client, absolute) {
	const bytes = await readFile(absolute);
	const filename = path.basename(absolute);
	const contentType = MIME_BY_EXT[path.extname(filename).toLowerCase()];
	const uploaded = await client.mediaUpload(bytes, filename, {
		...(contentType ? { contentType } : {}),
		alt: filename,
	});
	if (!uploaded?.url) {
		throw new Error(`Media upload did not return a URL for ${filename}`);
	}
	return uploaded.url;
}

async function contentForImport(client, post, postsRoot, dryRun) {
	if (post.localImages.length === 0) return post.body;
	if (dryRun) {
		await Promise.all(post.localImages.map((absolute) => readFile(absolute)));
		return post.body;
	}

	const urls = new Map();
	for (const absolute of new Set(post.localImages)) {
		urls.set(absolute, await uploadImage(client, absolute));
	}
	const fileDir = path.dirname(path.resolve(postsRoot, post.filename));
	return rewriteImagesOutsideFences(post.body, (destination) => {
		if (isRemoteImage(destination)) return null;
		const absolute = resolveLocalImage(destination, fileDir, postsRoot);
		const url = urls.get(absolute);
		if (!url) throw new Error(`No uploaded URL for ${destination}`);
		return url;
	});
}

async function importPost(client, post, postsRoot, dryRun) {
	const content = await contentForImport(client, post, postsRoot, dryRun);
	if (dryRun) return;

	const created = await client.create(COLLECTION, {
		slug: post.slug,
		data: { title: post.title, content },
		createdAt: post.publishedAt,
		...(post.draft ? {} : { publishedAt: post.publishedAt }),
	});
	if (!post.draft) {
		await client.publish(COLLECTION, created.id, { publishedAt: post.publishedAt });
	}
}

function formatError(error) {
	if (error instanceof EmDashApiError) {
		return `${error.code}: ${error.message}`;
	}
	return error instanceof Error ? error.message : String(error);
}

async function loadPosts(dir, only) {
	const entries = await readdir(dir, { withFileTypes: true });
	const files = entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => entry.name)
		.sort((left, right) => left.localeCompare(right));
	const posts = [];
	for (const filename of files) {
		const source = await readFile(path.join(dir, filename), "utf8");
		const post = preparePost(filename, source, dir);
		if (only.size > 0 && !only.has(post.slug)) continue;
		posts.push(post);
	}
	return posts;
}

export async function runSelfTest() {
	const start = await readFile("migration/posts/start.md", "utf8");
	const parsed = preparePost("start.md", start, "migration/posts");
	assert(parsed.slug === "start", "start slug");
	assert(parsed.title === "pwnable.tw start writeup", "start title");
	assert(parsed.publishedAt === "2019-10-12T00:00:00.000Z", "start date");
	assert(parsed.body.includes("```bash"), "start keeps a code fence");
	assert(!parsed.body.startsWith("---"), "front matter is removed");

	const nibbles = preparePost(
		"nibbles.md",
		await readFile("migration/posts/nibbles.md", "utf8"),
		"migration/posts",
	);
	assert(nibbles.localImages.length === 6, `nibbles images: ${nibbles.localImages.length}`);

	const devel = preparePost(
		"devel.md",
		await readFile("migration/posts/devel.md", "utf8"),
		"migration/posts",
	);
	assert(devel.localImages.length === 0, "code-fence HTML image is not uploaded");

	const rewritten = rewriteImagesOutsideFences(
		"before\n```\n![x](inside.png)\n```\n![y](outside.png)\n```pip3 install twint```\n",
		(destination) => (destination === "outside.png" ? "/media/outside.png" : null),
	);
	assert(rewritten.includes("![x](inside.png)"), "fenced image stays");
	assert(rewritten.includes("![y](/media/outside.png)"), "prose image is rewritten");
	assert(rewritten.includes("```pip3 install twint```"), "inline fence is not a block");

	const goad = slugFromFilename("GOAD_writeupch3.5.md");
	assert(goad === "GOAD_writeupch3.5", "dotted filename slug");

	for (const filename of ["hacknote.md", "winkerneldebug.md"]) {
		const post = preparePost(filename, await readFile(`migration/posts/${filename}`, "utf8"), "migration/posts");
		const roundTrip = portableTextToMarkdown(markdownToPortableText(post.body));
		const sourceImages = [...post.body.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((match) => match[1]);
		for (const destination of sourceImages) {
			assert(
				roundTrip.includes(`](${destination})`) && !roundTrip.includes(`\\](${destination})`),
				`${filename} image ${destination}`,
			);
		}
	}
	console.log("self-test ok");
}

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.selfTest) {
		await runSelfTest();
		return;
	}

	const postsRoot = path.resolve(options.dir);
	const posts = await loadPosts(postsRoot, options.only);
	const client = createClient(options.url);
	const existing = await existingSlugs(client);
	const seen = new Set();
	const summary = { created: 0, skipped: 0, failed: 0 };

	for (const post of posts) {
		const label = `${post.slug}  ${post.publishedAt.slice(0, 10)}  ${post.title}`;
		if (seen.has(post.slug) || existing.has(post.slug)) {
			summary.skipped += 1;
			const status = existing.get(post.slug) ?? "batch";
			console.log(`skip    ${label}  (${status})`);
			continue;
		}
		seen.add(post.slug);
		try {
			await importPost(client, post, postsRoot, options.dryRun);
			summary.created += 1;
			const images = post.localImages.length ? `  images=${post.localImages.length}` : "";
			console.log(`${options.dryRun ? "plan" : "create"}   ${label}${images}`);
		} catch (error) {
			summary.failed += 1;
			console.error(`fail    ${label}  ${formatError(error)}`);
		}
	}

	console.log(
		`${options.dryRun ? "dry-run" : "import"}  created=${summary.created} skipped=${summary.skipped} failed=${summary.failed} total=${posts.length}`,
	);
	if (summary.failed > 0) process.exitCode = 1;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isDirectRun) {
	main().catch((error) => {
		console.error(formatError(error));
		process.exit(1);
	});
}
