import { spawn } from "child_process";
import fs from "fs";
import http from "http";

// 清理旧构建
fs.rmSync("dist-main", { recursive: true, force: true });

// 先编译 preload 和主进程
const tscPreload = spawn("npx", ["tsc", "-p", "tsconfig.preload.json"], {
  stdio: "inherit",
  shell: true,
});

await new Promise((resolve, reject) => {
  tscPreload.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("tsc preload failed"))));
});

const tscNode = spawn("npx", ["tsc", "-p", "tsconfig.node.json"], {
  stdio: "inherit",
  shell: true,
});

await new Promise((resolve, reject) => {
  tscNode.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("tsc node failed"))));
});

// 轮询 Vite dev server 端口
async function waitForVite(maxAttempts = 60) {
  const ports = [5173, 5174, 5175, 5176, 5177];
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    for (const port of ports) {
      try {
        await probe(port);
        return port;
      } catch {
        // ignore
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Vite dev server not found on ports 5173-5177");
}

function probe(port) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://localhost:${port}/`, (res) => {
      if (res.statusCode === 200 || res.statusCode === 304) resolve();
      else reject(new Error(`status ${res.statusCode}`));
    });
    req.on("error", reject);
    req.setTimeout(1000, () => reject(new Error("timeout")));
  });
}

const port = await waitForVite();
const url = `http://localhost:${port}/`;
console.log(`[dev-main] Vite ready at ${url}, launching Electron...`);

// 启动 Electron，指向 Vite dev server
const electron = spawn("npx", ["electron", "dist-main/main/index.js"], {
  stdio: "inherit",
  shell: true,
  env: { ...process.env, VITE_DEV_SERVER_URL: url },
});

electron.on("exit", (code) => {
  process.exit(code ?? 0);
});
