import http from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, createReadStream, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const RTMP_PORT = Number(process.env.RTMP_PORT || 1935);
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");
const HLS_DIR = process.env.HLS_DIR || "/tmp/hls";
const PASSWORD = process.env.ADMIN_PASSWORD || "";
const DB = path.join(DATA_DIR, "channels.json");

mkdirSync(DATA_DIR, { recursive: true });
rmSync(HLS_DIR, { recursive: true, force: true });
mkdirSync(HLS_DIR, { recursive: true });

let channels = [];
try {
  channels = JSON.parse(readFileSync(DB, "utf8"));
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
const save = () => {
  writeFileSync(DB + ".tmp", JSON.stringify(channels, null, 2));
  renameSync(DB + ".tmp", DB);
};

// ---- RTMP ingest (OBS) via MediaMTX ----
const mtxConfig = path.join(HLS_DIR, "mediamtx.yml");
writeFileSync(mtxConfig, `
logLevel: warn
authMethod: http
authHTTPAddress: http://127.0.0.1:${PORT}/internal/auth
rtmp: yes
rtmpAddress: :${RTMP_PORT}
rtsp: no
hls: no
webrtc: no
moq: no
srt: no
paths:
  all_others:
`);
let shuttingDown = false;
function startIngest() {
  const p = spawn(process.env.MEDIAMTX_BIN || "mediamtx", [mtxConfig], { stdio: "inherit" });
  p.on("error", (e) => console.error("RTMP ingest unavailable:", e.message));
  p.on("exit", (code) => {
    if (!shuttingDown) {
      console.error("mediamtx exited with code", code);
      setTimeout(startIngest, 5000);
    }
  });
  mtx = p;
}
let mtx;

// ---- one ffmpeg per running channel ----
const workers = new Map(); // id -> { proc, timer, error }
const dirOf = (c) => path.join(HLS_DIR, c.id);

function ffmpegArgs(c) {
  const input = c.type === "obs" ? `rtmp://127.0.0.1:${RTMP_PORT}/live/${c.key}` : c.source;
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin",
    // never let a remote playlist read local files
    "-protocol_whitelist", "http,https,tcp,tls,crypto,rtmp,rtmps,rtsp,rtp,udp,srt,httpproxy"];
  if (c.type === "pull" && /^https?:/i.test(input)) {
    args.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5", "-rw_timeout", "15000000");
    // read files and VOD playlists at playback speed instead of as fast as possible
    args.push("-re");
    if (c.loop) args.push("-stream_loop", "-1");
  }
  args.push("-i", input, "-map", "0:v:0?", "-map", "0:a:0?");
  if (c.transcode) {
    args.push("-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-pix_fmt", "yuv420p",
      "-b:v", "2500k", "-maxrate", "2500k", "-bufsize", "5000k", "-force_key_frames", "expr:gte(t,n_forced*2)",
      "-c:a", "aac", "-b:a", "128k", "-ar", "48000");
  } else {
    args.push("-c", "copy");
  }
  args.push("-f", "hls", "-hls_time", "2", "-hls_list_size", "6",
    "-hls_flags", "delete_segments+omit_endlist+independent_segments",
    "-hls_segment_filename", path.join(dirOf(c), `${Date.now()}_%d.ts`),
    path.join(dirOf(c), "index.m3u8"));
  return args;
}

function start(c) {
  if (workers.has(c.id)) return;
  const w = { error: "" };
  workers.set(c.id, w);
  const run = () => {
    rmSync(dirOf(c), { recursive: true, force: true });
    mkdirSync(dirOf(c), { recursive: true });
    w.proc = spawn(process.env.FFMPEG_BIN || "ffmpeg", ffmpegArgs(c), { stdio: ["ignore", "ignore", "pipe"] });
    let tail = "";
    w.proc.stderr.on("data", (d) => (tail = (tail + d).slice(-600)));
    w.proc.on("error", (e) => (tail = e.message));
    w.proc.on("close", () => {
      if (workers.get(c.id) !== w) return; // stopped on purpose
      // hide the OBS stream key and source credentials from the status text
      w.error = tail.replaceAll(c.key || "\0", "***").replaceAll(c.source || "\0", "source").trim().split("\n").pop() || "";
      rmSync(dirOf(c), { recursive: true, force: true });
      w.timer = setTimeout(run, c.type === "obs" ? 2000 : 5000);
    });
  };
  run();
}

function stop(c) {
  const w = workers.get(c.id);
  if (!w) return;
  workers.delete(c.id);
  clearTimeout(w.timer);
  w.proc?.kill("SIGKILL");
  rmSync(dirOf(c), { recursive: true, force: true });
}

function status(c) {
  const w = workers.get(c.id);
  if (!w) return { state: "stopped" };
  try {
    if (Date.now() - statSync(path.join(dirOf(c), "index.m3u8")).mtimeMs < 20000) return { state: "live" };
  } catch {}
  if (c.type === "obs") return { state: "waiting" };
  return { state: "connecting", error: w.error };
}

// ---- HTTP ----
const send = (res, code, body, type = "application/json", extra = {}) => {
  const data = type === "application/json" ? JSON.stringify(body) : body;
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", ...extra });
  res.end(data);
};

const digest = (s) => createHash("sha256").update(s).digest();
const failures = new Map();
function checkAdmin(req, res) {
  if (!PASSWORD) return send(res, 503, { error: "Set the ADMIN_PASSWORD variable to enable the control panel." }), false;
  const ip = String(req.headers["x-real-ip"] || req.socket.remoteAddress);
  const f = failures.get(ip);
  if (f && f.count >= 10 && Date.now() - f.at < 60000) return send(res, 429, { error: "Too many attempts, wait a minute." }), false;
  const given = String(req.headers.authorization || "").replace(/^Bearer /, "");
  if (timingSafeEqual(digest(given), digest(PASSWORD))) return failures.delete(ip), true;
  failures.set(ip, { count: f && Date.now() - f.at < 60000 ? f.count + 1 : 1, at: Date.now() });
  send(res, 401, { error: "Wrong password." });
  return false;
}

async function readJson(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10000) throw new Error("Request too large");
  }
  return JSON.parse(body || "{}");
}

const isLoopback = (req) => /^(::1|(::ffff:)?127\.)/.test(req.socket.remoteAddress || "") && !req.headers["x-forwarded-for"];

function rtmpServer() {
  const host = process.env.RAILWAY_TCP_PROXY_DOMAIN;
  const port = process.env.RAILWAY_TCP_PROXY_PORT;
  return host && port ? `rtmp://${host}:${port}/live` : null;
}

async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;

  if (p === "/health") return send(res, 200, { ok: true });

  if (p === "/internal/auth" && req.method === "POST") {
    if (!isLoopback(req)) return send(res, 404, { error: "Not found" });
    const a = await readJson(req);
    const local = /^(::1|127\.)/.test(a.ip || "");
    const known = channels.some((c) => c.type === "obs" && workers.has(c.id) && a.path === `live/${c.key}`);
    const ok = (a.action === "publish" && known) || (a.action === "read" && local);
    return send(res, ok ? 200 : 401, {});
  }

  // public HLS output
  const hls = p.match(/^\/live\/([a-z0-9-]+)\/([\w]+\.(m3u8|ts))$/);
  if (hls) {
    const cors = { "Access-Control-Allow-Origin": "*" };
    const c = channels.find((x) => x.slug === hls[1]);
    const file = c && path.join(dirOf(c), hls[2]);
    let size;
    try { size = statSync(file).size; } catch { return send(res, 404, { error: "Stream is offline" }, "application/json", cors); }
    res.writeHead(200, {
      ...cors,
      "Content-Type": hls[3] === "m3u8" ? "application/vnd.apple.mpegurl" : "video/mp2t",
      "Content-Length": size,
      "Cache-Control": hls[3] === "m3u8" ? "no-cache" : "public, max-age=60",
    });
    return createReadStream(file).on("error", () => res.destroy()).pipe(res);
  }

  if (p.startsWith("/api/")) {
    if (!checkAdmin(req, res)) return;
    if (p === "/api/channels" && req.method === "GET") {
      return send(res, 200, { rtmp: rtmpServer(), channels: channels.map((c) => ({ ...c, ...status(c) })) });
    }
    if (p === "/api/channels" && req.method === "POST") {
      const b = await readJson(req);
      const name = String(b.name || "").trim().slice(0, 60);
      if (!name) return send(res, 400, { error: "Give the channel a name." });
      const type = b.type === "obs" ? "obs" : "pull";
      const source = String(b.source || "").trim();
      if (type === "pull" && !/^(https?|rtmps?|rtsp|srt):\/\/\S+$/i.test(source))
        return send(res, 400, { error: "Source must be an http, https, rtmp, rtsp or srt URL." });
      const id = randomBytes(6).toString("hex");
      let slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || id;
      if (channels.some((c) => c.slug === slug)) slug += "-" + id.slice(0, 4);
      const c = { id, name, slug, type, loop: !!b.loop, transcode: !!b.transcode, enabled: true,
        ...(type === "obs" ? { key: randomBytes(16).toString("hex") } : { source }) };
      channels.push(c);
      save();
      start(c);
      return send(res, 201, c);
    }
    const m = p.match(/^\/api\/channels\/([a-f0-9]+)(?:\/(start|stop))?$/);
    const c = m && channels.find((x) => x.id === m[1]);
    if (c && req.method === "POST" && m[2]) {
      c.enabled = m[2] === "start";
      save();
      c.enabled ? start(c) : stop(c);
      return send(res, 200, c);
    }
    if (c && req.method === "DELETE" && !m[2]) {
      stop(c);
      channels = channels.filter((x) => x !== c);
      save();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: "Not found" });
  }

  if (p === "/" || p === "/watch") {
    const file = p === "/" ? "index.html" : "watch.html";
    return send(res, 200, readFileSync(path.join(ROOT, "public", file)), "text/html; charset=utf-8");
  }
  send(res, 404, { error: "Not found" });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(e.message);
    if (!res.headersSent) send(res, 400, { error: "Bad request" });
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`listening on ${PORT}`);
  startIngest();
  channels.filter((c) => c.enabled).forEach(start);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    shuttingDown = true;
    channels.forEach(stop);
    mtx?.kill();
    process.exit(0);
  });
}
