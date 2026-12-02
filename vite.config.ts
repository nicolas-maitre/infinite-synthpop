import { execSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, resolve, sep } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/**
 * Dev-only: `window.renderToDisk(seed)` (src/render.ts) renders a song offline and POSTs the WAV
 * here, so it can be measured with scripts/analyze_reference.py against the reference recordings.
 */
function saveRenders(): Plugin {
  return {
    name: "save-renders",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/__renders", (req, res) => {
        const name = (req.url ?? "").replace(/^\//, "");
        if (req.method !== "POST" || !/^[\w.-]+\.wav$/.test(name)) {
          res.statusCode = 400;
          res.end("POST /__renders/<name>.wav");
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", async () => {
          const dir = join(server.config.root, "renders");
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, name), Buffer.concat(chunks));
          res.end(`renders/${name}`);
        });
      });
    },
  };
}

/**
 * Where the gitignored reference material lives: `inspiration/` here, else the main checkout's (a
 * worktree has none of its own), else $WORKBENCH_INSPIRATION.
 */
function inspirationDir(root: string): string {
  if (process.env.WORKBENCH_INSPIRATION) return resolve(process.env.WORKBENCH_INSPIRATION);
  const here = join(root, "inspiration");
  if (existsSync(here)) return here;
  try {
    const common = execSync("git rev-parse --path-format=absolute --git-common-dir", {
      cwd: root,
      encoding: "utf8",
    }).trim();
    return join(dirname(common), "inspiration");
  } catch {
    return here;
  }
}

/** A PCM or float WAV cut to [from, to) seconds, header and all. */
function sliceWav(wav: Buffer, from: number, to: number): Buffer {
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a WAV file");
  }
  let fmt: Buffer | null = null;
  let data: { start: number; size: number } | null = null;
  for (let at = 12; at + 8 <= wav.length;) {
    const id = wav.toString("ascii", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    if (id === "fmt ") fmt = wav.subarray(at + 8, at + 8 + size);
    if (id === "data") data = { start: at + 8, size: Math.min(size, wav.length - at - 8) };
    at += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("WAV without fmt or data");
  const rate = fmt.readUInt32LE(4);
  const align = fmt.readUInt16LE(12);
  const frames = Math.floor(data.size / align);
  const a = Math.max(0, Math.min(frames, Math.round(from * rate)));
  const b = Math.max(a, Math.min(frames, Math.round(to * rate)));
  const pcm = wav.subarray(data.start + a * align, data.start + b * align);
  const head = Buffer.alloc(12 + 8 + fmt.length + 8);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(head.length - 8 + pcm.length, 4);
  head.write("WAVE", 8, "ascii");
  head.write("fmt ", 12, "ascii");
  head.writeUInt32LE(fmt.length, 16);
  fmt.copy(head, 20);
  head.write("data", 20 + fmt.length, "ascii");
  head.writeUInt32LE(pcm.length, 24 + fmt.length);
  return Buffer.concat([head, pcm]);
}

/**
 * Dev-only: the workbench (docs/workbench.md). Serves `/workbench.html` (src/workbench/), the
 * task list, tasks and their answers from `inspiration/workbench/<song>/`, slices of reference
 * WAVs, and saves answers and the transcription. Never part of the build.
 */
function workbench(): Plugin {
  return {
    name: "workbench",
    apply: "serve",
    configureServer(server) {
      const root = server.config.root;
      const ins = inspirationDir(root);
      const bench = join(ins, "workbench");
      const send = (res: ServerResponse, status: number, body: string | Buffer, type: string) => {
        res.statusCode = status;
        res.setHeader("Content-Type", type);
        res.setHeader("Cache-Control", "no-store");
        res.end(body);
      };
      const json = (res: ServerResponse, value: unknown) =>
        send(res, 200, JSON.stringify(value), "application/json");
      const songs = async () =>
        existsSync(bench)
          ? (await readdir(bench, { withFileTypes: true }))
              .filter((d) => d.isDirectory())
              .map((d) => d.name)
          : [];
      /** The song whose tasks/ holds `<id>.json`. */
      const songOf = async (id: string) => {
        for (const song of await songs()) {
          if (existsSync(join(bench, song, "tasks", `${id}.json`))) return song;
        }
        return null;
      };
      const readJson = async (path: string): Promise<unknown> =>
        existsSync(path) ? JSON.parse(await readFile(path, "utf8")) : null;
      const body = (req: IncomingMessage) =>
        new Promise<string>((ok, fail) => {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
          req.on("error", fail);
        });

      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname !== "/workbench.html") return next();
        try {
          const raw = await readFile(join(root, "src/workbench/workbench.html"), "utf8");
          send(res, 200, await server.transformIndexHtml(url.pathname, raw), "text/html");
        } catch (e) {
          next(e);
        }
      });

      server.middlewares.use("/__workbench", async (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        const path = decodeURIComponent(url.pathname);
        const name = /^[\w.-]+$/;
        try {
          if (req.method === "GET" && path === "/tasks") {
            const list: unknown[] = [];
            for (const song of await songs()) {
              const dir = join(bench, song, "tasks");
              if (!existsSync(dir)) continue;
              for (const file of (await readdir(dir)).filter((f) => f.endsWith(".json")).sort()) {
                const task = (await readJson(join(dir, file))) as Record<string, unknown>;
                const answer = (await readJson(join(bench, song, "answers", file))) as {
                  savedAt?: string;
                } | null;
                list.push({
                  song,
                  id: task.id,
                  title: task.title,
                  kind: task.kind,
                  firstBar: task.firstBar,
                  bars: task.bars,
                  savedAt: answer?.savedAt ?? null,
                });
              }
            }
            const order = (t: Record<string, unknown>) =>
              [String(t.song), String(t.kind), Number(t.firstBar)] as const;
            list.sort((a, b) => {
              const [sa, ka, fa] = order(a as Record<string, unknown>);
              const [sb, kb, fb] = order(b as Record<string, unknown>);
              return sa.localeCompare(sb) || ka.localeCompare(kb) || fa - fb;
            });
            return json(res, { inspiration: ins, tasks: list });
          }
          const task = /^\/task\/([\w.-]+)$/.exec(path);
          if (req.method === "GET" && task?.[1]) {
            const song = await songOf(task[1]);
            if (!song) return send(res, 404, "no such task", "text/plain");
            return json(res, {
              task: await readJson(join(bench, song, "tasks", `${task[1]}.json`)),
              answer: await readJson(join(bench, song, "answers", `${task[1]}.json`)),
            });
          }
          if (req.method === "GET" && path === "/audio") {
            const file = resolve(ins, url.searchParams.get("path") ?? "");
            if (!file.startsWith(ins + sep) || !file.endsWith(".wav") || !existsSync(file)) {
              return send(res, 404, "no such WAV under inspiration/", "text/plain");
            }
            const from = Number(url.searchParams.get("from") ?? 0);
            const to = Number(url.searchParams.get("to") ?? Infinity);
            return send(res, 200, sliceWav(await readFile(file), from, to), "audio/wav");
          }
          const transcription = /^\/transcription\/([\w.-]+)$/.exec(path);
          if (transcription?.[1]) {
            const file = join(bench, transcription[1], "transcription.json");
            if (req.method === "GET") return json(res, await readJson(file));
            if (req.method === "POST") {
              const text = await body(req);
              JSON.parse(text); // refuse anything that isn't JSON
              await mkdir(dirname(file), { recursive: true });
              await writeFile(file, text);
              return send(
                res,
                200,
                `inspiration/workbench/${transcription[1]}/transcription.json`,
                "text/plain",
              );
            }
          }
          const answer = /^\/([\w.-]+)\.json$/.exec(path);
          if (req.method === "POST" && answer?.[1] && name.test(answer[1])) {
            const song = await songOf(answer[1]);
            if (!song) return send(res, 404, "no such task", "text/plain");
            const text = await body(req);
            JSON.parse(text);
            const dir = join(bench, song, "answers");
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, `${answer[1]}.json`), text);
            return send(
              res,
              200,
              `inspiration/workbench/${song}/answers/${answer[1]}.json`,
              "text/plain",
            );
          }
          send(res, 400, "unknown workbench request", "text/plain");
        } catch (e) {
          send(res, 500, String(e), "text/plain");
        }
      });
    },
  };
}

/** Whether `pnpm fetch-samples` has run: if not, the app goes straight to GitHub for them. */
function hasLocalSamples(): boolean {
  const dir = "public/samples";
  return existsSync(dir) && readdirSync(dir).some((kit) => !kit.startsWith("."));
}

/** The commit being built: GitHub Actions sets GITHUB_SHA, a local build asks git. */
function commitHash(): string | null {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

export default defineConfig(({ command }) => ({
  // GitHub Pages serves the site from /infinite-synthpop/ (set by .github/workflows/pages.yml).
  base: process.env.BASE_PATH ?? "/",
  plugins: [saveRenders(), workbench()],
  define: {
    __LOCAL_SAMPLES__: JSON.stringify(hasLocalSamples()),
    // Shown in the footer (src/main.ts). The dev server has no build to date.
    __BUILD__: JSON.stringify({
      commit: commitHash(),
      time: command === "build" ? new Date().toISOString() : null,
    }),
  },
  build: { target: "es2022" },
  test: { include: ["src/**/*.test.ts"] },
}));
