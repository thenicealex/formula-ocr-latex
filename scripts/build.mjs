import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { postprocessDist } from "./postprocess-dist.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, ".nsh", "out");
const distDir = join(root, "dist");

// Release assets are pinned so a compromised or replaced download cannot run in CI.
// To upgrade NSH, update this map and the version in README/CI together.
const NSH_SHA256 = {
  "v0.10.1": {
    "macos-arm64": "cc5d47a2b914517ccf87d1077562daf8c4f1849ae2bd5a885290642f1aa50678",
    "macos-x86_64": "c30785be36c32b79ab788fd0aa60a2b316a4bb188a43daf3311490b36f7835e3",
    "linux-x86_64": "2db39dbf996459f477d34d7ab95e730ec4af1902965fd0b6cb9ea34bc1a18ed6",
    "linux-arm64": "5930aa77a4ad1d809f06dabf4dafd65f474e6ac0e751d51923c14e68a4e3acbf",
  },
};

function verifyArchive(buffer, version, platform) {
  const expected = process.env.NSH_SHA256 || NSH_SHA256[version]?.[platform];
  if (!expected) {
    if (process.env.NSH_ALLOW_UNVERIFIED === "1") return;
    throw new Error(
      `No pinned SHA-256 for nsh ${version} on ${platform}. ` +
        "Set NSH_SHA256 or NSH_ALLOW_UNVERIFIED=1 after reviewing the download.",
    );
  }
  const actual = createHash("sha256").update(buffer).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `nsh ${version} (${platform}) checksum mismatch: expected ${expected}, got ${actual}.`,
    );
  }
}

function works(binary) {
  if (!binary) return false;
  const result = spawnSync(binary, ["--version"], { stdio: "ignore" });
  return result.status === 0;
}

function findNsh() {
  const candidates = [
    process.env.NSH_BIN,
    "nsh",
    join(process.env.HOME || "", ".local", "bin", "nsh"),
    join(process.env.HOME || "", ".nsh", "bin", "nsh"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (works(candidate)) return candidate;
  }
  return null;
}

function platformName() {
  const os = process.platform;
  const arch = process.arch;
  if (os === "darwin" && arch === "arm64") return "macos-arm64";
  if (os === "darwin" && arch === "x64") return "macos-x86_64";
  if (os === "linux" && arch === "x64") return "linux-x86_64";
  if (os === "linux" && arch === "arm64") return "linux-arm64";
  throw new Error(`Unsupported platform for nsh: ${os} ${arch}`);
}

async function installNsh() {
  const installDir = process.env.NSH_INSTALL_DIR || join(root, ".nsh", "runtime");
  const binary = join(installDir, "bin", "nsh");
  if (works(binary)) return binary;

  const version = process.env.NSH_VERSION || "v0.10.1";
  const platform = platformName();
  const url = `https://github.com/longbridge/nsh/releases/download/${version}/nsh-${platform}.tar.gz`;
  console.log("nsh not found; downloading", url);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not download nsh (HTTP ${response.status}).`);
  }
  const work = mkdtempSync(join(tmpdir(), "nsh-download-"));
  try {
    const archive = join(work, `nsh-${platform}.tar.gz`);
    const bytes = Buffer.from(await response.arrayBuffer());
    verifyArchive(bytes, version, platform);
    writeFileSync(archive, bytes);
    const extractDir = join(work, "extract");
    mkdirSync(extractDir);
    const tar = spawnSync("tar", ["-xzf", archive, "-C", extractDir], { stdio: "inherit" });
    if (tar.status !== 0) throw new Error("Could not extract the nsh archive.");
    const extracted = join(extractDir, "nsh");
    if (!existsSync(join(extracted, "bin", "nsh"))) {
      throw new Error("The nsh archive does not contain nsh/bin/nsh.");
    }
    rmSync(installDir, { recursive: true, force: true });
    mkdirSync(dirname(installDir), { recursive: true });
    cpSync(extracted, installDir, { recursive: true });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (!works(binary)) throw new Error("The downloaded nsh binary could not be executed.");
  return binary;
}

function copyDirectory(source, target) {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source)) {
    const from = join(source, entry);
    const to = join(target, entry);
    if (statSync(from).isDirectory()) {
      copyDirectory(from, to);
    } else {
      cpSync(from, to);
    }
  }
}

async function main() {
  if (process.env.VERCEL && existsSync(join(distDir, "index.html"))) {
    console.log("Using committed dist/ for Vercel build.");
    postprocessDist(distDir);
    return;
  }
  const nsh = findNsh() || (await installNsh());
  rmSync(outDir, { recursive: true, force: true });
  const packageResult = spawnSync(
    nsh,
    ["package", "App.tsx", "--target", "web", "--out", outDir],
    { cwd: root, stdio: "inherit" },
  );
  if (packageResult.status !== 0) process.exit(packageResult.status ?? 1);

  const packagedDir = join(outDir, "Latex OCR");
  if (!existsSync(join(packagedDir, "index.html"))) {
    throw new Error("nsh package did not produce index.html.");
  }
  rmSync(distDir, { recursive: true, force: true });
  copyDirectory(packagedDir, distDir);
  postprocessDist(distDir);
  console.log("Web build written to", distDir);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
