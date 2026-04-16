const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function copySidecar() {
  const projectRoot = path.resolve(__dirname, "..");
  const backendRoot = path.resolve(projectRoot, "..", "backend");
  const preferredBackendExe = path.resolve(
    projectRoot,
    "..",
    "backend",
    "gears_desktop_backend.exe",
  );
  const legacyBackendExe = path.resolve(projectRoot, "..", "backend", "server.exe");
  const sidecarDir = path.resolve(projectRoot, "src-tauri", "binaries");
  const sidecarExe = path.resolve(sidecarDir, "backend-x86_64-pc-windows-msvc.exe");

  console.log("Building backend sidecar...");
  const result = spawnSync("go", ["build", "-o", "gears_desktop_backend.exe", "./cmd/server"], {
    cwd: backendRoot,
    stdio: "inherit",
    shell: true,
  });

  if (result.status !== 0 && !fs.existsSync(preferredBackendExe) && !fs.existsSync(legacyBackendExe)) {
    console.error(`Failed to build backend binary: ${preferredBackendExe}`);
    process.exit(1);
  }

  const backendExe = fs.existsSync(preferredBackendExe)
    ? preferredBackendExe
    : legacyBackendExe;

  if (!fs.existsSync(backendExe)) {
    console.error(`No backend executable found at ${preferredBackendExe} or ${legacyBackendExe}`);
    process.exit(1);
  }

  ensureDir(sidecarDir);
  fs.copyFileSync(backendExe, sidecarExe);
  console.log(`Sidecar prepared: ${sidecarExe}`);
}

copySidecar();
