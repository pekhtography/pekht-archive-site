import fs from "node:fs/promises";
import path from "node:path";

const POST_URL = process.argv[2];

if (!POST_URL) {
  console.error(
    'Usage: pnpm archive:add "https://x.com/PEKHTography/status/1234567890"',
  );
  process.exit(1);
}

const match = POST_URL.match(
  /(?:x\.com|twitter\.com)\/([^/]+)\/status\/(\d+)/i,
);

if (!match) {
  console.error("Invalid X post URL.");
  process.exit(1);
}

const username = match[1];
const postId = match[2];

console.log("");
console.log(`Importing X post: @${username}/${postId}`);
console.log("Fetching post data from FxTwitter API...");

const apiUrl = `https://api.fxtwitter.com/2/thread/${postId}`;

const apiResponse = await fetch(apiUrl, {
  headers: {
    "User-Agent": "Mozilla/5.0",
    Accept: "application/json",
  },
  signal: AbortSignal.timeout(30_000),
});

if (!apiResponse.ok) {
  const errorBody = (await apiResponse.text()).slice(0, 500);
  console.error(
    `FxTwitter returned HTTP ${apiResponse.status}: ${errorBody}`,
  );
  process.exit(1);
}

const payload = await apiResponse.json();
const post = payload?.status;

if (!post || String(post.id) !== postId) {
  console.error("FxTwitter response does not contain the requested post.");
  process.exit(1);
}

const tweetText =
  typeof post.text === "string" ? post.text.trim() : "";

if (!tweetText) {
  console.error("Text found: NO");
  process.exit(1);
}

console.log("Text found: YES");

const imageUrls = [
  ...new Set(
    (Array.isArray(post.media?.photos) ? post.media.photos : [])
      .map((photo: { url?: unknown }) =>
        typeof photo.url === "string" ? photo.url : "",
      )
      .filter(Boolean),
  ),
];

console.log(`Photos found: ${imageUrls.length}`);

if (imageUrls.length === 0) {
  console.error("No photo found in this post.");
  process.exit(1);
}

const downloadImage = async (imageUrl: string) => {
  const parsedUrl = new URL(imageUrl);

  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.hostname !== "pbs.twimg.com"
  ) {
    throw new Error(`Unexpected image host: ${parsedUrl.hostname}`);
  }

  const imageResponse = await fetch(imageUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0",
      Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    },
    signal: AbortSignal.timeout(30_000),
  });

  if (!imageResponse.ok) {
    throw new Error(`HTTP ${imageResponse.status}`);
  }

  const contentType = imageResponse.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();

  if (!contentType?.startsWith("image/")) {
    throw new Error(
      `Unexpected content type: ${contentType || "missing"}`,
    );
  }

  const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());

  if (imageBuffer.length === 0) {
    throw new Error("Downloaded image is empty.");
  }

  return imageBuffer;
};

const cleanText = tweetText
  .replace(/https?:\/\/t\.co\/[A-Za-z0-9]+/g, "")
  .split(/\r?\n/)
  .map((line: string) => line.replace(/[ \t]+/g, " ").trim())
  .join("\n")
  .replace(/\n{3,}/g, "\n\n")
  .trim();

const archiveBody = cleanText
  .split(/\r?\n/)
  .map((line: string) => line.replace(/[ \t]+/g, " ").trim())
  .filter(Boolean)
  .join("\n")
  .trim();

const hashtags = [
  ...new Set(
    (
      archiveBody.match(/(^|\s)#([A-Za-z0-9_]+)/g) ?? []
    ).map((tag: string) =>
      tag.trim().replace(/^#/, ""),
    ),
  ),
];

const firstSentence =
  archiveBody.match(/^(.+?[.!?])(?:\s|$)/)?.[1] ??
  archiveBody;

const title = firstSentence
  .replace(/[.!?]+$/, "")
  .trim();

const slug = archiveBody
  .replace(/[^\p{L}\p{N}\s-]/gu, "")
  .toLowerCase()
  .trim()
  .replace(/\s+/g, "-")
  .replace(/-+/g, "-")
  .slice(0, 60)
  .replace(/^-+|-+$/g, "");

let safeSlug = slug || `x-${postId}`;

const projectRoot = process.cwd();

const imageDir = path.join(
  projectRoot,
  "public",
  "images",
  "archive",
);

const contentDir = path.join(
  projectRoot,
  "src",
  "content",
  "archive",
);

await fs.mkdir(imageDir, { recursive: true });
await fs.mkdir(contentDir, { recursive: true });

let imagePath = path.join(
  imageDir,
  `${safeSlug}.jpg`,
);

let markdownPath = path.join(
  contentDir,
  `${safeSlug}.md`,
);

while (true) {
  try {
    const existing = await fs.readFile(markdownPath, "utf8");
    const existingId = existing.match(/^x_id:\s*"?([0-9]+)"?\s*$/m)?.[1];

    if (existingId === postId) {
      console.error("");
      console.error(`Archive entry already exists: ${safeSlug}.md`);
      console.error("");
      process.exit(1);
    }

    safeSlug = `${slug || "x"}-x-${postId}`;
    imagePath = path.join(imageDir, `${safeSlug}.jpg`);
    markdownPath = path.join(contentDir, `${safeSlug}.md`);
  } catch {
    break;
  }
}

console.log("Downloading primary image...");
console.log(`Trying: ${imageUrls[0]}`);

let primaryImage: Buffer;

try {
  primaryImage = await downloadImage(imageUrls[0]);
} catch (error) {
  console.error(
    `Unable to download primary image: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}

const galleryImages: Array<{ path: string; publicPath: string; buffer: Buffer }> = [];

for (let index = 1; index < imageUrls.length; index += 1) {
  const galleryPath = path.join(
    imageDir,
    `${safeSlug}-${index + 1}.jpg`,
  );

  try {
    console.log(`Downloading gallery image ${index + 1}/${imageUrls.length}...`);

    const buffer = await downloadImage(imageUrls[index]);

    galleryImages.push({
      path: galleryPath,
      publicPath: `/images/archive/${safeSlug}-${index + 1}.jpg`,
      buffer,
    });
  } catch (error) {
    console.warn(
      `Warning: gallery image ${index + 1} was skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

await fs.writeFile(imagePath, primaryImage);

for (const galleryImage of galleryImages) {
  await fs.writeFile(galleryImage.path, galleryImage.buffer);
}

console.log(`Primary image saved: ${imagePath}`);
console.log(`Gallery images saved: ${galleryImages.length}`);

const yamlString = (value: string) =>
  `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')}"`;

const hashtagYaml = hashtags.length
  ? hashtags
      .map((tag) => `  - ${yamlString(tag)}`)
      .join("\n")
  : "  []";

const galleryPaths = galleryImages.map(
  (galleryImage) => galleryImage.publicPath,
);

const galleryYaml = galleryPaths.length
  ? `gallery:\n${galleryPaths
      .map((image) => `  - ${yamlString(image)}`)
      .join("\n")}\n`
  : "";

const timestampMs =
  Number((BigInt(postId) >> 22n) + 1288834974657n);

const xCreatedAt = new Date(timestampMs)
  .toISOString()
  .replace(/\.\d{3}Z$/, "Z");

const markdown = `---
x_id: ${yamlString(postId)}
x_created_at: ${yamlString(xCreatedAt)}
title: ${yamlString(title)}
image: "/images/archive/${safeSlug}.jpg"
${galleryYaml}hashtags:
${hashtagYaml}
---

${archiveBody}
`;

await fs.writeFile(
  markdownPath,
  markdown,
  "utf8",
);

console.log("");
console.log("Archive import successful.");
console.log("");
console.log(`Post:    ${POST_URL}`);
console.log(`Title:   ${title}`);
console.log(`Image:   ${imagePath}`);
console.log(`Gallery: ${galleryPaths.length} additional image(s)`);
console.log(`Content: ${markdownPath}`);
console.log(
  `Tags:    ${hashtags.length ? hashtags.join(", ") : "none"}`,
);
console.log(`Source:  ${apiUrl}`);
console.log("");
