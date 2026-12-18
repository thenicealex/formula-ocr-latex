import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, ".nsh", "out");
const distDir = join(root, "dist");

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
    writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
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
  console.log("Web build written to", distDir);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
