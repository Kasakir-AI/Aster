#!/usr/bin/env node
// Submit a Mac App Store version of Aster for review once Xcode Cloud has uploaded its build.
//
//   node scripts/app-store-submit.mjs [version] [--dry-run] [--wait-minutes N] [--new-build]
//
// Environment: ASC_KEY_ID, ASC_ISSUER_ID, and ASC_PRIVATE_KEY (the .p8 text) or ASC_PRIVATE_KEY_PATH.
// The version defaults to MARKETING_VERSION in Config/Version.xcconfig. What's New is written from the
// version's CHANGELOG.md bullets, leaving out bullets marked <!-- not for App Store --> and bullets with
// code in them. When nothing is left, the version is skipped. A "## X.Y.Z" section in
// AppStore/WhatsNew.md replaces the generated text.
// --new-build only accepts a build uploaded after this run started, so a tag push waits for its own
// Xcode Cloud build instead of picking an earlier build of the same version.

import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const API = "https://api.appstoreconnect.apple.com/v1";
const APP_ID = process.env.ASC_APP_ID || "6838112678";
const NOTES = "AppStore/WhatsNew.md";
const NOT_FOR_STORE = /<!--\s*not for app store\s*-->/i;
const EDITABLE = new Set(["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "REJECTED", "METADATA_REJECTED", "INVALID_BINARY"]);
const startedAt = Date.now();

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const newBuild = args.includes("--new-build");
const waitIndex = args.indexOf("--wait-minutes");
const waitMinutes = waitIndex >= 0 ? Number(args[waitIndex + 1]) : 0;
if (!Number.isFinite(waitMinutes) || waitMinutes < 0) fail("--wait-minutes needs a number of minutes");
const version = (args.find((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--wait-minutes")
  || readFileSync("Config/Version.xcconfig", "utf8").match(/MARKETING_VERSION\s*=\s*(\S+)/)[1]).replace(/^v/, "");
if (!/^\d+(\.\d+){0,2}$/.test(version)) fail(`"${version}" is not a version number`);

for (const name of ["ASC_KEY_ID", "ASC_ISSUER_ID"]) if (!process.env[name]) fail(`${name} is not set`);
const pem = process.env.ASC_PRIVATE_KEY || (process.env.ASC_PRIVATE_KEY_PATH && readFileSync(process.env.ASC_PRIVATE_KEY_PATH, "utf8"));
if (!pem) fail("set ASC_PRIVATE_KEY or ASC_PRIVATE_KEY_PATH");
const key = createPrivateKey(pem);

function token() {
  const b64 = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "ES256", kid: process.env.ASC_KEY_ID, typ: "JWT" })}.${b64({
    iss: process.env.ASC_ISSUER_ID, iat: now, exp: now + 15 * 60, aud: "appstoreconnect-v1",
  })}`;
  return `${body}.${sign("sha256", Buffer.from(body), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

async function api(method, path, body) {
  if (dryRun && method !== "GET") {
    console.log(`dry run: would ${method} ${path}`);
    return { data: { id: "dry-run" } };
  }
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (response.status === 204) return {};
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = (json.errors || []).map((e) => `${e.title}: ${e.detail}`).join("; ");
    throw new Error(`${method} ${path} returned ${response.status}${detail ? ` (${detail})` : ""}`);
  }
  return json;
}

// The body under "## <version>" in a Markdown file, or null when the file has no such heading.
function sectionOf(file) {
  const content = `\n${readFileSync(file, "utf8")}`;
  const start = content.indexOf(`\n## ${version}\n`);
  return start < 0 ? null : content.slice(start + 1).split(/\n## /)[0].split("\n").slice(1).join("\n");
}

function plain(markdown) {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*|__/g, "")
    .replace(/[ \t]*\n[ \t]+/g, " ")
    .trim();
}

function skip(reason) {
  const message = `${reason}, so ${version} is not submitted to the Mac App Store`;
  console.log(process.env.GITHUB_ACTIONS ? `::warning::${message}` : message);
  process.exit(0);
}

// What's New: the version's section in AppStore/WhatsNew.md when someone wrote one, otherwise the
// version's CHANGELOG.md bullets that are meant for App Store customers.
function whatsNew() {
  let text;
  const written = sectionOf(NOTES);
  if (written !== null) {
    text = plain(written.replace(/^\s*[-*]\s+/gm, "• ")).replace(/`/g, "");
  } else {
    const changes = sectionOf("CHANGELOG.md");
    if (changes === null) fail(`CHANGELOG.md has no "## ${version}" section`);
    // A bullet is its first line plus the indented lines that continue it.
    const bullets = changes.split(/\n(?=[-*] )/).filter((item) => /^[-*] /.test(item))
      .map((item) => {
        const [first, ...rest] = item.split("\n");
        const end = rest.findIndex((line) => !/^\s+\S/.test(line));
        return [first, ...(end < 0 ? rest : rest.slice(0, end))].join("\n").trim();
      });
    const forStore = bullets.filter((item) => !NOT_FOR_STORE.test(item) && !item.includes("`"));
    if (!forStore.length) skip("none of its changelog entries are for App Store customers");
    text = forStore.map((item) => `• ${plain(item.slice(2))}`).join("\n");
  }
  if (!text) fail(`the ${version} App Store notes are empty`);
  const offStore = text.match(/ko-fi|sponsor|homebrew|github|direct download/i);
  if (offStore) fail(`What's New mentions "${offStore[0]}"; App Store notes can't point to other ways to download or pay`);
  if (text.length > 4000) fail(`What's New is ${text.length} characters; the App Store allows 4000`);
  return text;
}

async function findBuild() {
  const query = `/builds?filter[app]=${APP_ID}&filter[preReleaseVersion.version]=${version}`
    + `&filter[preReleaseVersion.platform]=MAC_OS&filter[processingState]=VALID&filter[expired]=false`
    + `&sort=-uploadedDate&limit=1`;
  const deadline = startedAt + waitMinutes * 60_000;
  for (;;) {
    try {
      const build = (await api("GET", query)).data[0];
      if (build && (!newBuild || Date.parse(build.attributes.uploadedDate) >= startedAt)) return build;
    } catch (error) {
      console.log(`App Store Connect did not answer (${error.message}); trying again`);
    }
    if (Date.now() >= deadline) fail(`no ${newBuild ? "new " : ""}processed build of ${version} in App Store Connect`);
    console.log(`waiting for Xcode Cloud to upload and Apple to process ${version}...`);
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
}

async function storeVersionFor() {
  const versions = (await api("GET", `/apps/${APP_ID}/appStoreVersions?filter[platform]=MAC_OS&limit=20`)).data;
  const stateOf = (v) => v.attributes.appVersionState || v.attributes.appStoreState;
  const existing = versions.find((v) => v.attributes.versionString === version);
  if (existing) {
    if (!EDITABLE.has(stateOf(existing))) return { existing, done: stateOf(existing) };
    console.log(`using the existing ${version} version (${stateOf(existing)})`);
    return { existing };
  }
  // App Store Connect allows one editable version at a time, so rename an unsubmitted one.
  const editable = versions.find((v) => EDITABLE.has(stateOf(v)));
  if (editable) {
    console.log(`renaming the unsubmitted ${editable.attributes.versionString} version to ${version}`);
    await api("PATCH", `/appStoreVersions/${editable.id}`, { data: {
      type: "appStoreVersions", id: editable.id, attributes: { versionString: version },
    } });
    return { existing: editable };
  }
  const created = (await api("POST", "/appStoreVersions", { data: {
    type: "appStoreVersions",
    attributes: { platform: "MAC_OS", versionString: version, releaseType: "AFTER_APPROVAL" },
    relationships: { app: { data: { type: "apps", id: APP_ID } } },
  } })).data;
  console.log(`created version ${version}`);
  return { existing: created };
}

async function submit(storeVersion) {
  const open = await api("GET", `/reviewSubmissions?filter[app]=${APP_ID}&filter[platform]=MAC_OS`
    + `&filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES`);
  const submission = open.data[0] || (await api("POST", "/reviewSubmissions", { data: {
    type: "reviewSubmissions",
    attributes: { platform: "MAC_OS" },
    relationships: { app: { data: { type: "apps", id: APP_ID } } },
  } })).data;
  const items = submission.id === "dry-run" ? []
    : (await api("GET", `/reviewSubmissions/${submission.id}/items?include=appStoreVersion`)).data;
  const item = items.find((i) => i.relationships?.appStoreVersion?.data?.id === storeVersion.id);
  if (!item) {
    await api("POST", "/reviewSubmissionItems", { data: {
      type: "reviewSubmissionItems",
      relationships: {
        reviewSubmission: { data: { type: "reviewSubmissions", id: submission.id } },
        appStoreVersion: { data: { type: "appStoreVersions", id: storeVersion.id } },
      },
    } });
  }
  // After a rejection, the earlier items stay unresolved until they are marked fixed.
  for (const unresolved of items.filter((i) => i.attributes?.state === "REJECTED" && !i.attributes.resolved)) {
    await api("PATCH", `/reviewSubmissionItems/${unresolved.id}`, { data: {
      type: "reviewSubmissionItems", id: unresolved.id, attributes: { resolved: true },
    } });
  }
  await api("PATCH", `/reviewSubmissions/${submission.id}`, { data: {
    type: "reviewSubmissions", id: submission.id, attributes: { submitted: true },
  } });
}

async function main() {
  const notes = whatsNew();
  console.log(`Aster Markdown ${version}${dryRun ? " (dry run)" : ""}\nWhat's New:\n${notes}\n`);

  const build = await findBuild();
  console.log(`build ${build.attributes.version} is processed (${build.id})`);
  if (build.attributes.usesNonExemptEncryption == null) {
    await api("PATCH", `/builds/${build.id}`, { data: {
      type: "builds", id: build.id, attributes: { usesNonExemptEncryption: false },
    } });
  }

  const { existing: storeVersion, done } = await storeVersionFor();
  if (done) {
    console.log(`${version} is already ${done}; nothing to submit`);
    return;
  }

  await api("PATCH", `/appStoreVersions/${storeVersion.id}/relationships/build`, { data: { type: "builds", id: build.id } });
  const localizations = storeVersion.id === "dry-run" ? []
    : (await api("GET", `/appStoreVersions/${storeVersion.id}/appStoreVersionLocalizations`)).data;
  for (const localization of localizations) {
    await api("PATCH", `/appStoreVersionLocalizations/${localization.id}`, { data: {
      type: "appStoreVersionLocalizations", id: localization.id, attributes: { whatsNew: notes },
    } });
  }

  await submit(storeVersion);
  console.log(dryRun ? "dry run finished; nothing was changed"
    : `submitted Aster Markdown ${version} build ${build.attributes.version} for review`);
}

main().catch((error) => fail(error.message));
